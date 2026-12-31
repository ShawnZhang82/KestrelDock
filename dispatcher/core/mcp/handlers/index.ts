import {
  errorResult,
  type McpDomainToolHandler,
  type McpHandlerContext,
  type McpToolCallResult,
} from '../context.js';
import { handleAgentScheduleTool } from './agents-schedules.js';
import { handleCoreTaskTool } from './core-tasks.js';
import { handleOpsTelemetryTool } from './ops-telemetry.js';
import { handleWorkflowTool } from './workflows.js';

const DOMAIN_HANDLERS: readonly McpDomainToolHandler[] = [
  handleCoreTaskTool,
  handleAgentScheduleTool,
  handleWorkflowTool,
  handleOpsTelemetryTool,
];

export async function dispatchMcpToolCall(
  toolName: string,
  args: Record<string, unknown>,
  ctx: McpHandlerContext,
): Promise<McpToolCallResult> {
  for (const handler of DOMAIN_HANDLERS) {
    const result = await handler(toolName, args, ctx);
    if (result !== null) return result;
  }
  return errorResult('unknown_tool', `Unknown MCP tool: ${toolName}`);
}
