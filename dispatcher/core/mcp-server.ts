import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { KestrelDockDispatcher } from './dispatcher.js';
import { getRuntimeEditionProfile } from './edition-profile.js';
import { filterMcpToolDefinitions } from './mcp-tool-groups.js';
import {
  compactListNodesResult,
  compactTaskView,
  errorResult,
  getMcpTenantFilter,
  PLATFORM_AGENT_REGISTRY_ONLY_TOOLS,
  PLATFORM_OPERATIONS_ONLY_TOOLS,
  type McpServerOptions,
} from './mcp/context.js';
import { buildMcpToolDefinitions } from './mcp/definitions/index.js';
import { dispatchMcpToolCall } from './mcp/handlers/index.js';
import { buildMcpServerInstructions } from './mcp/instructions.js';
import { PolicyViolationError } from './policy.js';
import { QueueBackpressureError } from './scheduler.js';
import { KESTRELDOCK_VERSION } from './version.js';

export {
  buildMcpServerInstructions,
  buildMcpToolDefinitions,
  compactListNodesResult,
  compactTaskView,
  type McpServerOptions,
};

export function createKestrelDockMcpServer(
  dispatcher: KestrelDockDispatcher,
  options: McpServerOptions = {},
): Server {
  const editionProfile = options.editionProfile ?? getRuntimeEditionProfile();
  const configuredGroups =
    (options as { toolGroups?: readonly string[] | 'all' }).toolGroups ??
    dispatcher.config?.security?.mcpToolGroups;
  const instructions = buildMcpServerInstructions({
    enabledGroups: configuredGroups,
    readOnly: options.readOnly,
    trustMode: dispatcher.config?.security?.trustMode,
    localNodeId: dispatcher.nodeFederation?.localNodeId,
  });
  const server = new Server(
    {
      name: 'kestreldock',
      version: KESTRELDOCK_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
      instructions,
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const allTools = buildMcpToolDefinitions(dispatcher, options);
    return {
      tools: filterMcpToolDefinitions(allTools, configuredGroups),
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params.name;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;

    try {
      if (getMcpTenantFilter(options.auditContext) !== undefined) {
        if (PLATFORM_OPERATIONS_ONLY_TOOLS.has(toolName)) {
          return errorResult(
            'platform_operator_required',
            'This Operations resource is platform-scoped and requires a platform operator principal.',
          );
        }
        if (PLATFORM_AGENT_REGISTRY_ONLY_TOOLS.has(toolName)) {
          return errorResult(
            'platform_operator_required',
            'Agent Registry resources are platform-scoped and require a platform operator principal.',
          );
        }
      }
      return await dispatchMcpToolCall(toolName, args, {
        dispatcher,
        options,
        editionProfile,
      });
    } catch (err) {
      if (err instanceof PolicyViolationError) {
        return errorResult(err.code, err.message, { violations: err.violations });
      }
      if (err instanceof QueueBackpressureError) {
        return errorResult(err.code, err.message);
      }
      return errorResult(
        'internal_error',
        err instanceof Error ? err.message : String(err),
      );
    }
  });

  return server;
}

export async function runMcpStdioServer(dispatcher: KestrelDockDispatcher): Promise<void> {
  const { recoveredRunIds } = await dispatcher.init();
  if (recoveredRunIds.length > 0) {
    process.stderr.write(
      `[kestreldock] Recovered ${recoveredRunIds.length} orphaned task(s): ${recoveredRunIds.join(', ')}\n`,
    );
  }

  const server = createKestrelDockMcpServer(dispatcher);
  const transport = new StdioServerTransport();

  const cleanup = () => {
    dispatcher.shutdown();
  };
  process.once('SIGINT', () => {
    cleanup();
    process.exit(0);
  });
  process.once('SIGTERM', () => {
    cleanup();
    process.exit(0);
  });

  await server.connect(transport);
  process.stderr.write(
    `[kestreldock] MCP stdio server ready (profile=${dispatcher.config.profileName}, sandbox=${dispatcher.platform.sandbox.name})\n`,
  );
}
