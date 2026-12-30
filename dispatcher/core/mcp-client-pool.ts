import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import { PolicyViolationError } from './policy.js';
import { isSensitiveEnvKey, registerSecretForRedaction } from './secret-hygiene.js';
import { KESTRELDOCK_VERSION } from './version.js';
import type {
  McpDiscoveredTool,
  McpNetworkPolicy,
  McpServerConfig,
  McpToolCallResult,
  McpToolExecutor,
  McpTransportType,
  ResolvedMcpTool,
  RoleDefinition,
} from './types.js';

const SERVER_ID_RE = /^[a-z][a-z0-9_-]{0,47}$/;
const ENV_REF_RE = /\$\{([A-Z0-9_]+)\}/g;
const MAX_TOOL_OUTPUT_CHARS = 32_768;

const McpDiscoveredToolSchema = z.object({
  name: z.string().min(1),
  description: z.string().default(''),
  inputSchema: z.record(z.string(), z.unknown()).default({ type: 'object', properties: {} }),
});

export const McpServerConfigSchema = z
  .object({
    id: z.string().regex(SERVER_ID_RE).optional(),
    enabled: z.boolean().default(true),
    transport: z.enum(['stdio', 'streamable_http']).default('stdio'),
    description: z.string().default(''),
    command: z.string().min(1).optional(),
    args: z.array(z.string()).default([]),
    cwd: z.string().min(1).optional(),
    env: z.record(z.string(), z.string()).optional(),
    url: z.string().min(1).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    network_policy: z.enum(['local_only', 'allow_egress']).default('local_only'),
    max_concurrency: z.number().int().min(1).max(32).default(2),
    tool_timeout_seconds: z.number().int().min(5).max(3600).default(180),
    idle_ttl_seconds: z.number().int().min(10).max(86400).default(600),
    cached_tools: z.array(McpDiscoveredToolSchema).optional(),
    last_tested_at: z.string().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.transport === 'stdio' && !val.command) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'stdio MCP server requires a non-empty "command"',
        path: ['command'],
      });
    }
    if (val.transport === 'streamable_http' && !val.url) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'streamable_http MCP server requires a non-empty "url"',
        path: ['url'],
      });
    }
  });

const McpServersFileSchema = z.object({
  version: z.literal(1).default(1),
  servers: z.record(z.string(), McpServerConfigSchema).default({}),
});

export interface McpServerPreset {
  id: string;
  title: string;
  category: '3d' | 'video' | 'coding' | 'office' | 'general';
  description: string;
  config: Omit<McpServerConfig, 'id' | 'cached_tools' | 'last_tested_at'>;
  envHints?: string[];
}

export const MCP_SERVER_PRESETS: McpServerPreset[] = [
  {
    id: 'context7',
    title: 'Context7 Docs MCP',
    category: 'coding',
    description:
      'Up-to-date, version-specific official library documentation and code examples via Upstash Context7 (Streamable HTTP, requires cloud_allowed role).',
    config: {
      enabled: true,
      transport: 'streamable_http',
      description: 'Upstash Context7 real-time library documentation MCP (https://mcp.context7.com/mcp)',
      url: 'https://mcp.context7.com/mcp',
      network_policy: 'allow_egress',
      max_concurrency: 4,
      tool_timeout_seconds: 60,
      idle_ttl_seconds: 600,
    },
    envHints: ['CONTEXT7_API_KEY (optional header: CONTEXT7_API_KEY / Authorization)'],
  },
  {
    id: 'duckduckgo',
    title: 'DuckDuckGo Web Search（免 Key 搜索）',
    category: 'general',
    description:
      '免 API Key 网页搜索与网页正文抓取（duckduckgo-mcp-server，提供 search / fetch_content / expand_link；外网 egress，适合通用助手联网检索）。首次运行 uvx 拉取包需要一些时间，超时已放宽到 120 秒。',
    config: {
      enabled: true,
      transport: 'stdio',
      description: 'DuckDuckGo web search MCP (uvx duckduckgo-mcp-server)',
      command: 'uvx',
      args: ['duckduckgo-mcp-server'],
      network_policy: 'allow_egress',
      max_concurrency: 2,
      tool_timeout_seconds: 120,
      idle_ttl_seconds: 600,
    },
  },
  {
    id: 'tavily_search',
    title: 'Tavily Web Search（API Key）',
    category: 'general',
    description:
      '高质量网页搜索与正文提取（Tavily 官方 MCP tavily-mcp）。需在 env 中配置 TAVILY_API_KEY；外网 egress 服务，要求助手 data_policy=cloud_allowed。',
    config: {
      enabled: true,
      transport: 'stdio',
      description: 'Tavily search MCP (npx -y tavily-mcp@latest)',
      command: 'npx',
      args: ['-y', 'tavily-mcp@latest'],
      network_policy: 'allow_egress',
      max_concurrency: 4,
      tool_timeout_seconds: 120,
      idle_ttl_seconds: 600,
    },
    envHints: ['TAVILY_API_KEY（在 env 中添加 TAVILY_API_KEY=你的密钥，或使用 ${TAVILY_API_KEY} 引用宿主环境变量）'],
  },
  {
    id: 'brave_search',
    title: 'Brave Search（API Key）',
    category: 'general',
    description:
      'Brave 搜索引擎 MCP（@brave/brave-search-mcp-server）。需在 env 中配置 BRAVE_API_KEY；外网 egress 服务，要求助手 data_policy=cloud_allowed。',
    config: {
      enabled: true,
      transport: 'stdio',
      description: 'Brave Search MCP (npx -y @brave/brave-search-mcp-server@latest)',
      command: 'npx',
      args: ['-y', '@brave/brave-search-mcp-server@latest'],
      network_policy: 'allow_egress',
      max_concurrency: 4,
      tool_timeout_seconds: 120,
      idle_ttl_seconds: 600,
    },
    envHints: ['BRAVE_API_KEY（在 env 中添加 BRAVE_API_KEY=你的密钥）'],
  },
  {
    id: 'blender',
    title: 'Blender MCP',
    category: '3d',
    description:
      'Local 3D scene modeling, materials, scripting, and viewport screenshots via Blender addon (127.0.0.1, serialized concurrency=1).',
    config: {
      enabled: true,
      transport: 'stdio',
      description: 'Local Blender MCP bridge (requires Blender MCP addon enabled on localhost)',
      command: 'uvx',
      args: ['blender-mcp'],
      network_policy: 'local_only',
      max_concurrency: 1,
      tool_timeout_seconds: 300,
      idle_ttl_seconds: 600,
    },
  },
  {
    id: 'remotion',
    title: 'Remotion MCP',
    category: 'video',
    description:
      'Remotion documentation, composition helpers, and local video/still rendering workflows.',
    config: {
      enabled: true,
      transport: 'stdio',
      description: 'Remotion MCP server for programmatic React video workflows',
      command: 'npx',
      args: ['-y', '@remotion/mcp@latest'],
      network_policy: 'local_only',
      max_concurrency: 4,
      tool_timeout_seconds: 180,
      idle_ttl_seconds: 600,
    },
  },
  {
    id: 'google_flow',
    title: 'Google Flow MCP',
    category: 'video',
    description:
      'Cloud video generation MCP endpoint (Streamable HTTP). Requires roles with data_policy=cloud_allowed.',
    config: {
      enabled: true,
      transport: 'streamable_http',
      description: 'Google Flow cloud video generation MCP service (requires cloud_allowed role)',
      url: 'https://your-google-flow-mcp-endpoint/mcp',
      headers: {
        Authorization: 'Bearer ${GOOGLE_FLOW_API_KEY}',
      },
      network_policy: 'allow_egress',
      max_concurrency: 2,
      tool_timeout_seconds: 600,
      idle_ttl_seconds: 600,
    },
    envHints: ['GOOGLE_FLOW_API_KEY'],
  },
  {
    id: 'google_workspace',
    title: 'Google Workspace MCP',
    category: 'office',
    description:
      'Live Google Docs, Google Slides, Google Sheets, Google Drive, Gmail & Calendar MCP server (requires cloud_allowed role such as office/gworkspace_assistant).',
    config: {
      enabled: true,
      transport: 'stdio',
      description: 'Google Workspace MCP for live Google Docs, Slides, Sheets & Drive operations',
      command: 'uvx',
      args: ['workspace-mcp'],
      env: {
        GOOGLE_OAUTH_CLIENT_ID: '${GOOGLE_OAUTH_CLIENT_ID}',
        GOOGLE_OAUTH_CLIENT_SECRET: '${GOOGLE_OAUTH_CLIENT_SECRET}',
      },
      network_policy: 'allow_egress',
      max_concurrency: 2,
      tool_timeout_seconds: 120,
      idle_ttl_seconds: 600,
    },
    envHints: ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET'],
  },
  {
    id: 'google_drive',
    title: 'Google Drive & Docs MCP',
    category: 'office',
    description:
      'Search, read, create, and update Google Drive files, Google Docs, Google Sheets, and Google Slides (requires cloud_allowed role).',
    config: {
      enabled: true,
      transport: 'stdio',
      description: 'Google Drive / Docs / Sheets / Slides MCP server via OAuth credentials',
      command: 'npx',
      args: ['-y', '@piotr-agier/google-drive-mcp'],
      env: {
        GOOGLE_DRIVE_OAUTH_CREDENTIALS: '${GOOGLE_DRIVE_OAUTH_CREDENTIALS}',
      },
      network_policy: 'allow_egress',
      max_concurrency: 2,
      tool_timeout_seconds: 120,
      idle_ttl_seconds: 600,
    },
    envHints: ['GOOGLE_DRIVE_OAUTH_CREDENTIALS (path to OAuth credentials JSON)'],
  },
  {
    id: 'office_word',
    title: 'Word (.docx) MCP',
    category: 'office',
    description:
      'Advanced local Microsoft Word (.docx) editing, styling, comments, and formatting MCP server (local_only).',
    config: {
      enabled: true,
      transport: 'stdio',
      description: 'Local Office Word (.docx) MCP server for rich document manipulation',
      command: 'uvx',
      args: ['--from', 'office-word-mcp-server', 'word_mcp_server'],
      network_policy: 'local_only',
      max_concurrency: 2,
      tool_timeout_seconds: 120,
      idle_ttl_seconds: 600,
    },
  },
  {
    id: 'office_excel',
    title: 'Excel (.xlsx) MCP',
    category: 'office',
    description:
      'Advanced local Excel (.xlsx) spreadsheet manipulation, charts, pivots, and formatting MCP server (local_only).',
    config: {
      enabled: true,
      transport: 'stdio',
      description: 'Local Excel (.xlsx) MCP server for workbook manipulation',
      command: 'uvx',
      args: ['excel-mcp-server', 'stdio'],
      network_policy: 'local_only',
      max_concurrency: 2,
      tool_timeout_seconds: 120,
      idle_ttl_seconds: 600,
    },
  },
  {
    id: 'office_ppt',
    title: 'PowerPoint (.pptx) MCP',
    category: 'office',
    description:
      'Advanced local PowerPoint (.pptx) deck building, slide templates, shapes, and charts MCP server (local_only).',
    config: {
      enabled: true,
      transport: 'stdio',
      description: 'Local Office PowerPoint (.pptx) MCP server for presentation editing',
      command: 'uvx',
      args: ['--from', 'office-powerpoint-mcp-server', 'ppt_mcp_server'],
      network_policy: 'local_only',
      max_concurrency: 2,
      tool_timeout_seconds: 120,
      idle_ttl_seconds: 600,
    },
  },
  {
    id: 'filesystem',
    title: 'Filesystem MCP',
    category: 'general',
    description: 'Scoped local filesystem MCP server (local_only).',
    config: {
      enabled: true,
      transport: 'stdio',
      description: 'Official MCP Filesystem server (update args with your target directory)',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
      network_policy: 'local_only',
      max_concurrency: 4,
      tool_timeout_seconds: 60,
      idle_ttl_seconds: 300,
    },
  },
  {
    id: 'fetch',
    title: 'Web Fetch MCP',
    category: 'general',
    description: 'Fetch web pages and convert to Markdown (requires cloud_allowed role).',
    config: {
      enabled: true,
      transport: 'stdio',
      description: 'MCP Web Fetch server (network_policy=allow_egress)',
      command: 'uvx',
      args: ['mcp-server-fetch'],
      network_policy: 'allow_egress',
      max_concurrency: 4,
      tool_timeout_seconds: 60,
      idle_ttl_seconds: 300,
    },
  },
];

export function assertValidMcpServerId(id: string): void {
  if (!SERVER_ID_RE.test(id)) {
    throw new Error(
      `Invalid MCP server id '${id}': must start with a lowercase letter and contain only [a-z0-9_-] (max 48 chars)`,
    );
  }
}

/**
 * Expands `${ENV_VAR}` placeholders strictly at runtime without writing secrets to disk.
 */
export function interpolateEnvString(
  raw: string,
  envSource: NodeJS.ProcessEnv = process.env,
): string {
  return raw.replace(ENV_REF_RE, (_match, varName: string) => {
    const val = envSource[varName];
    if (val === undefined) {
      throw new Error(
        `Missing required environment variable '${varName}' referenced by MCP server configuration`,
      );
    }
    if (isSensitiveEnvKey(varName)) registerSecretForRedaction(val);
    return val;
  });
}

function interpolateRecord(
  rec: Record<string, string> | undefined,
  envSource: NodeJS.ProcessEnv = process.env,
): Record<string, string> | undefined {
  if (!rec) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    const resolved = interpolateEnvString(v, envSource);
    if (isSensitiveEnvKey(k)) registerSecretForRedaction(resolved);
    out[k] = resolved;
  }
  return out;
}

export function buildQualifiedMcpToolName(serverId: string, toolName: string): string {
  const safeTool = toolName.replace(/[^a-zA-Z0-9_-]/g, '_');
  return `mcp__${serverId}__${safeTool}`;
}

interface SemaphoreWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

class AsyncSemaphore {
  private active = 0;
  private readonly queue: SemaphoreWaiter[] = [];
  private max: number;

  constructor(max: number) {
    this.max = Math.max(1, max);
  }

  public setLimit(max: number): void {
    this.max = Math.max(1, max);
    this.drain();
  }

  public get inFlight(): number {
    return this.active;
  }

  public async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      throw new Error('MCP tool call aborted before acquiring concurrency slot');
    }
    if (this.active < this.max) {
      this.active += 1;
      return () => this.release();
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter: SemaphoreWaiter = {
        resolve: () => resolve(() => this.release()),
        reject,
        cleanup: () => {
          if (signal) signal.removeEventListener('abort', onAbort);
        },
      };
      const onAbort = () => {
        const idx = this.queue.indexOf(waiter);
        if (idx >= 0) this.queue.splice(idx, 1);
        waiter.cleanup();
        reject(new Error('MCP tool call aborted while waiting for concurrency slot'));
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.queue.push(waiter);
    });
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    this.drain();
  }

  private drain(): void {
    while (this.active < this.max && this.queue.length > 0) {
      const waiter = this.queue.shift()!;
      waiter.cleanup();
      this.active += 1;
      waiter.resolve();
    }
  }
}

interface PoolEntry {
  configHash: string;
  client: Client;
  transport: StdioClientTransport | StreamableHTTPClientTransport;
  tools: McpDiscoveredTool[];
  idleTimer: NodeJS.Timeout | null;
  connectedAt: string;
}

export interface McpServerStatusView extends McpServerConfig {
  connected: boolean;
  in_flight: number;
  discovered_tool_count: number;
}

export interface McpServerTestResult {
  ok: boolean;
  serverId: string;
  latencyMs: number;
  tools: McpDiscoveredTool[];
  error?: string;
}

export interface SaveMcpServerInput {
  id: string;
  enabled?: boolean;
  transport: McpTransportType;
  description?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  network_policy?: McpNetworkPolicy;
  max_concurrency?: number;
  tool_timeout_seconds?: number;
  idle_ttl_seconds?: number;
}

/**
 * Global MCP Server Registry & Long-lived Client Pool.
 * - Configured once in `~/.kestreldock/mcp_servers.yaml` (or custom path)
 * - Lazy-connects, pools long-lived connections, enforces per-server `max_concurrency`
 *   (e.g. 1 for Blender), applies per-server `tool_timeout_seconds`, and auto-reaps
 *   idle connections after `idle_ttl_seconds`.
 * - Hard-enforces `role.data_policy === 'local_only'` against `server.network_policy`.
 */
export class McpClientPool implements McpToolExecutor {
  public readonly configPath: string;
  private readonly connections = new Map<string, PoolEntry>();
  private readonly serverOps = new Map<string, Promise<unknown>>();
  private readonly semaphores = new Map<string, AsyncSemaphore>();

  constructor(configPath: string) {
    this.configPath = path.resolve(configPath);
  }

  private loadFileSync(): Map<string, McpServerConfig> {
    const result = new Map<string, McpServerConfig>();
    if (!fs.existsSync(this.configPath)) {
      return result;
    }
    const raw = fs.readFileSync(this.configPath, 'utf8');
    const parsedRaw = parseYaml(raw) ?? {};
    const parsed = McpServersFileSchema.parse(parsedRaw);

    for (const [id, entry] of Object.entries(parsed.servers)) {
      assertValidMcpServerId(id);
      result.set(id, {
        id,
        enabled: entry.enabled,
        transport: entry.transport,
        description: entry.description,
        command: entry.command,
        args: entry.args,
        cwd: entry.cwd,
        env: entry.env,
        url: entry.url,
        headers: entry.headers,
        network_policy: entry.network_policy,
        max_concurrency: entry.max_concurrency,
        tool_timeout_seconds: entry.tool_timeout_seconds,
        idle_ttl_seconds: entry.idle_ttl_seconds,
        cached_tools: entry.cached_tools,
        last_tested_at: entry.last_tested_at,
      });
    }
    return result;
  }

  private async saveFile(servers: Map<string, McpServerConfig>): Promise<void> {
    await fsp.mkdir(path.dirname(this.configPath), { recursive: true });
    const serialized: Record<string, Record<string, unknown>> = {};
    const sortedIds = Array.from(servers.keys()).sort((a, b) => a.localeCompare(b));
    for (const id of sortedIds) {
      const s = servers.get(id)!;
      const item: Record<string, unknown> = {
        enabled: s.enabled,
        transport: s.transport,
        description: s.description ?? '',
        network_policy: s.network_policy,
        max_concurrency: s.max_concurrency,
        tool_timeout_seconds: s.tool_timeout_seconds,
        idle_ttl_seconds: s.idle_ttl_seconds,
      };
      if (s.transport === 'stdio') {
        item['command'] = s.command;
        item['args'] = s.args ?? [];
        if (s.cwd) item['cwd'] = s.cwd;
        if (s.env && Object.keys(s.env).length > 0) item['env'] = s.env;
      } else {
        item['url'] = s.url;
        if (s.headers && Object.keys(s.headers).length > 0) item['headers'] = s.headers;
      }
      if (s.cached_tools && s.cached_tools.length > 0) {
        item['cached_tools'] = s.cached_tools;
      }
      if (s.last_tested_at) {
        item['last_tested_at'] = s.last_tested_at;
      }
      serialized[id] = item;
    }

    const doc = {
      version: 1,
      servers: serialized,
    };
    await fsp.writeFile(this.configPath, stringifyYaml(doc), 'utf8');
  }

  public listPresets(): McpServerPreset[] {
    return MCP_SERVER_PRESETS;
  }

  public listServers(): McpServerStatusView[] {
    const map = this.loadFileSync();
    return Array.from(map.values())
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((s) => {
        const conn = this.connections.get(s.id);
        const sem = this.semaphores.get(s.id);
        const toolCount = conn ? conn.tools.length : (s.cached_tools?.length ?? 0);
        return {
          ...s,
          connected: Boolean(conn),
          in_flight: sem?.inFlight ?? 0,
          discovered_tool_count: toolCount,
        };
      });
  }

  public getServer(id: string): McpServerConfig | undefined {
    return this.loadFileSync().get(id);
  }

  public async saveServer(input: SaveMcpServerInput): Promise<McpServerConfig> {
    assertValidMcpServerId(input.id);
    const servers = this.loadFileSync();
    const existing = servers.get(input.id);

    const validated = McpServerConfigSchema.parse({
      id: input.id,
      enabled: input.enabled ?? existing?.enabled ?? true,
      transport: input.transport,
      description: (input.description ?? existing?.description ?? '').trim(),
      command: input.transport === 'stdio' ? input.command?.trim() : undefined,
      args: input.transport === 'stdio' ? (input.args ?? []) : [],
      cwd: input.transport === 'stdio' && input.cwd?.trim() ? input.cwd.trim() : undefined,
      env: input.transport === 'stdio' && input.env && Object.keys(input.env).length > 0 ? input.env : undefined,
      url: input.transport === 'streamable_http' ? input.url?.trim() : undefined,
      headers:
        input.transport === 'streamable_http' &&
        input.headers &&
        Object.keys(input.headers).length > 0
          ? input.headers
          : undefined,
      network_policy: input.network_policy ?? existing?.network_policy ?? 'local_only',
      max_concurrency: input.max_concurrency ?? existing?.max_concurrency ?? 2,
      tool_timeout_seconds: input.tool_timeout_seconds ?? existing?.tool_timeout_seconds ?? 180,
      idle_ttl_seconds: input.idle_ttl_seconds ?? existing?.idle_ttl_seconds ?? 600,
      cached_tools: existing?.cached_tools,
      last_tested_at: existing?.last_tested_at,
    });

    const saved: McpServerConfig = {
      id: input.id,
      enabled: validated.enabled,
      transport: validated.transport,
      description: validated.description,
      command: validated.command,
      args: validated.args,
      cwd: validated.cwd,
      env: validated.env,
      url: validated.url,
      headers: validated.headers,
      network_policy: validated.network_policy,
      max_concurrency: validated.max_concurrency,
      tool_timeout_seconds: validated.tool_timeout_seconds,
      idle_ttl_seconds: validated.idle_ttl_seconds,
      cached_tools: validated.cached_tools,
      last_tested_at: validated.last_tested_at,
    };

    servers.set(input.id, saved);
    await this.saveFile(servers);

    // Close existing live connection if config changed so next call uses fresh config
    await this.closeServer(input.id);
    this.semaphores.get(input.id)?.setLimit(saved.max_concurrency);
    return saved;
  }

  public async setServerEnabled(id: string, enabled: boolean): Promise<McpServerConfig> {
    assertValidMcpServerId(id);
    const servers = this.loadFileSync();
    const existing = servers.get(id);
    if (!existing) {
      throw new Error(`Unknown MCP server '${id}'`);
    }
    existing.enabled = enabled;
    servers.set(id, existing);
    await this.saveFile(servers);
    if (!enabled) {
      await this.closeServer(id);
    }
    return existing;
  }

  public async deleteServer(id: string): Promise<{ removed: boolean }> {
    assertValidMcpServerId(id);
    const servers = this.loadFileSync();
    if (!servers.has(id)) {
      return { removed: false };
    }
    servers.delete(id);
    await this.saveFile(servers);
    await this.closeServer(id);
    this.semaphores.delete(id);
    return { removed: true };
  }

  public assertRoleBindingsAllowed(role: RoleDefinition): void {
    if (!role.mcp_tools || role.mcp_tools.length === 0) return;
    const servers = this.loadFileSync();

    for (const binding of role.mcp_tools) {
      const server = servers.get(binding.server);
      if (!server) {
        throw new PolicyViolationError(
          'mcp_server_not_found',
          `Role '${role.id}' binds unknown MCP server '${binding.server}'. Configure it first in ~/.kestreldock/mcp_servers.yaml or via \`kdk mcp-server add\`.`,
        );
      }
      if (!server.enabled) {
        throw new PolicyViolationError(
          'mcp_server_disabled',
          `Role '${role.id}' binds disabled MCP server '${binding.server}'. Enable it first via \`kdk mcp-server enable ${binding.server}\`.`,
        );
      }
      if (role.data_policy === 'local_only' && server.network_policy !== 'local_only') {
        throw new PolicyViolationError(
          'data_policy_violation',
          `Role '${role.id}' enforces data_policy='local_only' and cannot bind MCP server '${binding.server}' (network_policy='${server.network_policy}'). Switch the role to data_policy='cloud_allowed' or use a local_only MCP server.`,
        );
      }
    }
  }

  private getSemaphore(server: McpServerConfig): AsyncSemaphore {
    let sem = this.semaphores.get(server.id);
    if (!sem) {
      sem = new AsyncSemaphore(server.max_concurrency);
      this.semaphores.set(server.id, sem);
    } else {
      sem.setLimit(server.max_concurrency);
    }
    return sem;
  }

  private computeConfigHash(server: McpServerConfig): string {
    return JSON.stringify({
      transport: server.transport,
      command: server.command,
      args: server.args,
      cwd: server.cwd,
      env: server.env,
      url: server.url,
      headers: server.headers,
      network_policy: server.network_policy,
    });
  }

  private scheduleIdleTimer(serverId: string, ttlSeconds: number): void {
    const entry = this.connections.get(serverId);
    if (!entry) return;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
    }
    const timer = setTimeout(() => {
      const sem = this.semaphores.get(serverId);
      if (sem && sem.inFlight > 0) {
        this.scheduleIdleTimer(serverId, ttlSeconds);
        return;
      }
      void this.closeServer(serverId).catch(() => {});
    }, ttlSeconds * 1000);
    // Do not keep short-lived CLI processes alive waiting for idle pool cleanup
    timer.unref();
    entry.idleTimer = timer;
  }

  private runExclusive<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.serverOps.get(id) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.serverOps.set(id, next);
    return next.finally(() => {
      if (this.serverOps.get(id) === next) this.serverOps.delete(id);
    });
  }

  private async ensureConnected(server: McpServerConfig): Promise<PoolEntry> {
    return this.runExclusive(server.id, () => this.ensureConnectedExclusive(server));
  }

  private async ensureConnectedExclusive(server: McpServerConfig): Promise<PoolEntry> {
    const hash = this.computeConfigHash(server);
    const existing = this.connections.get(server.id);
    if (existing && existing.configHash === hash) {
      this.scheduleIdleTimer(server.id, server.idle_ttl_seconds);
      return existing;
    }
    if (existing) {
      await this.closeServerInternal(server.id);
    }

    const connectPromise = (async (): Promise<PoolEntry> => {
      const client = new Client(
        { name: 'kestreldock-pool', version: KESTRELDOCK_VERSION },
        { capabilities: {} },
      );

      let transport: StdioClientTransport | StreamableHTTPClientTransport;
      if (server.transport === 'stdio') {
        const command = interpolateEnvString(server.command!);
        const args = (server.args ?? []).map((a) => interpolateEnvString(a));
        const cwd = server.cwd ? interpolateEnvString(server.cwd) : undefined;
        const customEnv = interpolateRecord(server.env);
        const mergedEnv: Record<string, string> = { ...getDefaultEnvironment() };
        for (const k of ['TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'USERPROFILE', 'SYSTEMROOT', 'APPDATA', 'LOCALAPPDATA', 'COMSPEC', 'PATHEXT']) {
          const val = process.env[k];
          if (typeof val === 'string') mergedEnv[k] = val;
        }
        if (customEnv) {
          Object.assign(mergedEnv, customEnv);
        }
        transport = new StdioClientTransport({
          command,
          args,
          cwd,
          env: mergedEnv,
          stderr: 'pipe',
        });
      } else {
        const resolvedUrl = interpolateEnvString(server.url!);
        const resolvedHeaders = interpolateRecord(server.headers);
        transport = new StreamableHTTPClientTransport(new URL(resolvedUrl), {
          requestInit: resolvedHeaders ? { headers: resolvedHeaders } : undefined,
        });
      }

      try {
        await client.connect(transport);
        const listRes = await client.listTools();
        const tools: McpDiscoveredTool[] = (listRes.tools ?? [])
          .map((t) => {
            const annotations = (t as { annotations?: { readOnlyHint?: unknown } }).annotations;
            return {
              name: t.name,
              description: t.description ?? '',
              inputSchema: (t.inputSchema as Record<string, unknown>) ?? {
                type: 'object',
                properties: {},
              },
              ...(annotations?.readOnlyHint === true ? { readOnlyHint: true } : {}),
            };
          })
          .sort((a, b) => a.name.localeCompare(b.name));

        const entry: PoolEntry = {
          configHash: hash,
          client,
          transport,
          tools,
          idleTimer: null,
          connectedAt: new Date().toISOString(),
        };

        transport.onclose = () => {
          const cur = this.connections.get(server.id);
          if (cur === entry) {
            if (cur.idleTimer) clearTimeout(cur.idleTimer);
            this.connections.delete(server.id);
          }
        };

        this.connections.set(server.id, entry);
        this.scheduleIdleTimer(server.id, server.idle_ttl_seconds);
        return entry;
      } catch (err) {
        try {
          await client.close();
        } catch {
          // ignore close errors during failed connect
        }
        throw err;
      }
    })();

    return await connectPromise;
  }

  public async testAndDiscover(id: string): Promise<McpServerTestResult> {
    assertValidMcpServerId(id);
    const servers = this.loadFileSync();
    const server = servers.get(id);
    if (!server) {
      throw new Error(`Unknown MCP server '${id}'`);
    }

    const start = Date.now();
    try {
      await this.closeServer(id);
      const entry = await this.ensureConnected(server);
      const latencyMs = Date.now() - start;

      // Persist discovered tool schemas so Web UI & CLI can pick allowlists offline
      server.cached_tools = entry.tools;
      server.last_tested_at = new Date().toISOString();
      servers.set(id, server);
      await this.saveFile(servers);

      return {
        ok: true,
        serverId: id,
        latencyMs,
        tools: entry.tools,
      };
    } catch (err) {
      return {
        ok: false,
        serverId: id,
        latencyMs: Date.now() - start,
        tools: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  public async resolveToolsForRole(
    role: RoleDefinition,
    signal?: AbortSignal,
  ): Promise<ResolvedMcpTool[]> {
    if (!role.mcp_tools || role.mcp_tools.length === 0) return [];
    this.assertRoleBindingsAllowed(role);

    const servers = this.loadFileSync();
    const resolved: ResolvedMcpTool[] = [];
    const seen = new Set<string>();

    // Sort bindings deterministically by server name to preserve Prefix Cache stability
    const sortedBindings = [...role.mcp_tools].sort((a, b) => a.server.localeCompare(b.server));
    for (const binding of sortedBindings) {
      if (signal?.aborted) {
        throw new Error('Aborted while resolving MCP tools for role');
      }
      const server = servers.get(binding.server)!;
      const entry = await this.ensureConnected(server);
      const allowAll = binding.allow.includes('*');
      const allowSet = new Set(binding.allow);

      for (const tool of entry.tools) {
        if (!allowAll && !allowSet.has(tool.name)) continue;
        const qualifiedName = buildQualifiedMcpToolName(server.id, tool.name);
        if (seen.has(qualifiedName)) continue;
        seen.add(qualifiedName);
        resolved.push({
          qualifiedName,
          serverId: server.id,
          toolName: tool.name,
          description: `[MCP:${server.id}] ${tool.description || tool.name}`,
          inputSchema: tool.inputSchema,
          ...(tool.readOnlyHint === true ? { readOnlyHint: true } : {}),
        });
      }
    }

    return resolved.sort((a, b) => a.qualifiedName.localeCompare(b.qualifiedName));
  }

  public async callTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<McpToolCallResult> {
    const server = this.getServer(serverId);
    if (!server) {
      throw new PolicyViolationError(
        'mcp_server_not_found',
        `Unknown MCP server '${serverId}'`,
      );
    }
    if (!server.enabled) {
      throw new PolicyViolationError(
        'mcp_server_disabled',
        `MCP server '${serverId}' is disabled`,
      );
    }

    const sem = this.getSemaphore(server);
    const release = await sem.acquire(options.signal);
    const start = Date.now();

    try {
      const entry = await this.ensureConnected(server);
      const serverTimeoutMs = server.tool_timeout_seconds * 1000;
      const effectiveTimeoutMs = options.timeoutMs
        ? Math.min(serverTimeoutMs, options.timeoutMs)
        : serverTimeoutMs;

      const rawResult = await entry.client.callTool(
        {
          name: toolName,
          arguments: args,
        },
        undefined,
        {
          timeout: effectiveTimeoutMs,
          signal: options.signal,
        },
      );

      this.scheduleIdleTimer(server.id, server.idle_ttl_seconds);

      const contentBlocks = Array.isArray(rawResult.content) ? rawResult.content : [];
      const textParts: string[] = [];
      const images: Array<{ mimeType: string; dataBase64: string }> = [];

      for (const block of contentBlocks) {
        if (!block || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b['type'] === 'text' && typeof b['text'] === 'string') {
          textParts.push(b['text']);
        } else if (
          b['type'] === 'image' &&
          typeof b['data'] === 'string' &&
          typeof b['mimeType'] === 'string'
        ) {
          images.push({
            mimeType: b['mimeType'],
            dataBase64: b['data'],
          });
          textParts.push(`[image returned: ${b['mimeType']}]`);
        } else if (b['type'] === 'resource' && b['resource'] && typeof b['resource'] === 'object') {
          const r = b['resource'] as Record<string, unknown>;
          if (typeof r['text'] === 'string') {
            textParts.push(r['text']);
          } else {
            textParts.push(JSON.stringify(r));
          }
        } else {
          textParts.push(JSON.stringify(b));
        }
      }

      if (textParts.length === 0 && rawResult.structuredContent) {
        textParts.push(JSON.stringify(rawResult.structuredContent, null, 2));
      }

      let combinedText = textParts.join('\n').trim() || '(empty tool result)';
      if (combinedText.length > MAX_TOOL_OUTPUT_CHARS) {
        combinedText =
          combinedText.slice(0, MAX_TOOL_OUTPUT_CHARS) +
          `\n...[truncated ${combinedText.length - MAX_TOOL_OUTPUT_CHARS} chars]`;
      }

      const isError = Boolean(rawResult.isError);
      return {
        ok: !isError,
        isError,
        text: combinedText,
        images: images.length > 0 ? images : undefined,
        durationMs: Date.now() - start,
      };
    } catch (err) {
      return {
        ok: false,
        isError: true,
        text: `MCP tool '${serverId}/${toolName}' failed: ${err instanceof Error ? err.message : String(err)}`,
        durationMs: Date.now() - start,
      };
    } finally {
      release();
    }
  }

  private async closeServerInternal(id: string): Promise<void> {
    const entry = this.connections.get(id);
    if (!entry) return;
    this.connections.delete(id);
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    try {
      await entry.client.close();
    } catch {
      // ignore cleanup error
    }
  }

  public async closeServer(id: string): Promise<void> {
    return this.runExclusive(id, () => this.closeServerInternal(id));
  }

  public async closeAll(): Promise<void> {
    const ids = Array.from(new Set([...this.connections.keys(), ...this.serverOps.keys()]));
    await Promise.allSettled(ids.map((id) => this.closeServer(id)));
  }
}
