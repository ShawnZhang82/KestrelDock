import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { LoadedConfig } from './config.js';

export type InstallTarget =
  | 'antigravity'
  | 'gemini'
  | 'claude'
  | 'cursor'
  | 'kimi'
  | 'kimi-code'
  | 'mcp';

export const SUPPORTED_INSTALL_TARGETS: readonly InstallTarget[] = [
  'antigravity',
  'gemini',
  'claude',
  'cursor',
  'kimi',
  'kimi-code',
  'mcp',
] as const;

export interface McpServerEntry {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface InstallOptions {
  target: InstallTarget;
  config: LoadedConfig;
  homeDir?: string;
  dryRun?: boolean;
  nodeExecPath?: string;
}

export interface InstallResult {
  target: InstallTarget;
  dryRun: boolean;
  filesWritten: string[];
  mcpEntry: McpServerEntry;
  summary: string;
}

export interface UninstallResult {
  target: InstallTarget;
  removed: boolean;
  pathsAffected: string[];
  summary: string;
}

function buildEnrichedPath(homeDir: string, nodeExecPath: string): string {
  const dirs = new Set<string>([
    path.dirname(nodeExecPath),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    path.join(homeDir, '.local', 'bin'),
    path.join(homeDir, '.kimi-code', 'bin'),
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ]);
  for (const seg of (process.env['PATH'] ?? '').split(path.delimiter)) {
    if (seg.trim()) dirs.add(seg.trim());
  }
  return Array.from(dirs).join(path.delimiter);
}

export function buildMcpServerEntry(
  config: LoadedConfig,
  options: { homeDir?: string; nodeExecPath?: string } = {},
): McpServerEntry {
  const homeDir = options.homeDir ?? os.homedir();
  const nodeExecPath = options.nodeExecPath ?? process.execPath;
  const entryJs = path.join(config.projectRoot, 'dist', 'dispatcher', 'cli', 'index.js');

  return {
    command: nodeExecPath,
    args: [entryJs, 'mcp', '--profile', config.profileName],
    env: {
      KESTRELDOCK_HOME: config.projectRoot,
      PATH: buildEnrichedPath(homeDir, nodeExecPath),
    },
  };
}

function resolveJsonTargetPath(target: Exclude<InstallTarget, 'antigravity'>, homeDir: string): string {
  switch (target) {
    case 'gemini':
      return path.join(homeDir, '.gemini', 'settings.json');
    case 'claude':
      return path.join(homeDir, '.claude.json');
    case 'cursor':
      return path.join(homeDir, '.cursor', 'mcp.json');
    case 'kimi':
      return path.join(homeDir, '.kimi', 'mcp.json');
    case 'kimi-code':
      return path.join(homeDir, '.kimi-code', 'mcp.json');
    case 'mcp':
      return path.join(homeDir, '.gemini', 'config', 'mcp_config.json');
  }
}

function resolveAntigravityPluginDir(homeDir: string): string {
  return path.join(homeDir, '.gemini', 'config', 'plugins', 'kestreldock');
}

async function readJsonObjectOrEmpty(filePath: string): Promise<Record<string, unknown>> {
  if (!fs.existsSync(filePath)) return {};
  const raw = await fsp.readFile(filePath, 'utf8');
  if (!raw.trim()) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

const PLUGIN_RULES_MD = `# KestrelDock Local Multi-Agent Control Plane

When the \`kestreldock\` MCP tools are available, prefer offloading bounded, repeatable, or privacy-sensitive subtasks to local workers instead of burning cloud context or sending local-only data off-machine:

- Use \`tool_runner\` for zero-model \`repo_snapshot\`, \`rg_search\`, \`git_diff_bundle\`, and \`local_rag_retrieve\`.
- Use \`scout\` and \`reviewer\` for read-only codebase exploration and diff auditing under OS sandbox isolation.
- Use \`tester\` for two-stage test execution (zero model calls when green; read-only local root-cause triage on failure).
- Use \`ui_inspector\` for sensitive local screenshot inspection (strictly \`local_only\`).
- Use \`writer\` only for scoped edits in isolated git worktrees; never claim changes are merged until the user approves via \`kdk approve <run_id>\` (or \`kestreldock approve <run_id>\`) or the local Web dashboard (\`http://127.0.0.1:8787\`).
- Always use \`wait_seconds\` on \`dispatch_task\` or \`dispatch_batch\` + \`wait_for_tasks\` instead of polling \`get_task\` in a tight loop.
`;

function readPackageVersion(projectRoot: string): string {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'),
    ) as { version?: string };
    return pkg.version ?? '0.1.0';
  } catch {
    return '0.1.0';
  }
}

export async function installClientIntegration(
  options: InstallOptions,
): Promise<InstallResult> {
  const homeDir = options.homeDir ?? os.homedir();
  const mcpEntry = buildMcpServerEntry(options.config, {
    homeDir,
    nodeExecPath: options.nodeExecPath,
  });

  if (options.target === 'antigravity') {
    const pluginDir = resolveAntigravityPluginDir(homeDir);
    const pluginJsonPath = path.join(pluginDir, 'plugin.json');
    const mcpConfigPath = path.join(pluginDir, 'mcp_config.json');
    const skillPath = path.join(pluginDir, 'skills', 'kestreldock', 'SKILL.md');
    const rulesPath = path.join(pluginDir, 'rules', 'AGENTS.md');

    const skillCandidates = [
      path.join(options.config.projectRoot, 'docs', 'integrations', 'AGENT_SKILL.md'),
      path.join(options.config.projectRoot, 'docs', 'AGENT_SKILL.md'),
    ];
    const sourceSkillPath = skillCandidates.find((candidate) => fs.existsSync(candidate));
    const skillContent = sourceSkillPath
      ? await fsp.readFile(sourceSkillPath, 'utf8')
      : '# KestrelDock Skill\nUse kestreldock MCP tools to dispatch local sub-agents.\n';

    const pluginManifest = {
      name: 'kestreldock',
      displayName: 'KestrelDock',
      description:
        'Cloud-steered, local-docked multi-agent MCP control plane for sandboxed local scouting, code review, two-stage testing, isolated worktree edits, local RAG research, and privacy-preserving UI inspection.',
      version: readPackageVersion(options.config.projectRoot),
      repository: 'https://github.com/ShawnZhang82/KestrelDock',
      suggestedPrompts: [
        'Use KestrelDock scout to map the architecture and key entry points of this repository',
        'Run KestrelDock tester on the current workspace and diagnose any failures locally',
        'Review my uncommitted git changes with KestrelDock reviewer',
      ],
    };

    const mcpConfig = {
      mcpServers: {
        kestreldock: mcpEntry,
      },
    };

    const filesWritten = [pluginJsonPath, mcpConfigPath, skillPath, rulesPath];

    if (!options.dryRun) {
      await fsp.mkdir(path.dirname(skillPath), { recursive: true });
      await fsp.mkdir(path.dirname(rulesPath), { recursive: true });
      await fsp.writeFile(pluginJsonPath, JSON.stringify(pluginManifest, null, 2) + '\n', 'utf8');
      await fsp.writeFile(mcpConfigPath, JSON.stringify(mcpConfig, null, 2) + '\n', 'utf8');
      await fsp.writeFile(skillPath, skillContent, 'utf8');
      await fsp.writeFile(rulesPath, PLUGIN_RULES_MD, 'utf8');
    }

    return {
      target: 'antigravity',
      dryRun: Boolean(options.dryRun),
      filesWritten,
      mcpEntry,
      summary: options.dryRun
        ? `[dry-run] Would install Antigravity plugin bundle to ${pluginDir}`
        : `Installed Antigravity plugin bundle (MCP + Skill + Rule) at ${pluginDir}`,
    };
  }

  // Standard JSON merge for Gemini CLI, Claude Code, Cursor, Kimi CLI, or global mcp_config.json
  const jsonPath = resolveJsonTargetPath(options.target, homeDir);
  const existing = await readJsonObjectOrEmpty(jsonPath);
  const existingServers =
    existing['mcpServers'] &&
    typeof existing['mcpServers'] === 'object' &&
    !Array.isArray(existing['mcpServers'])
      ? (existing['mcpServers'] as Record<string, unknown>)
      : {};

  const merged = {
    ...existing,
    mcpServers: {
      ...existingServers,
      kestreldock: mcpEntry,
    },
  };

  if (!options.dryRun) {
    await fsp.mkdir(path.dirname(jsonPath), { recursive: true });
    await fsp.writeFile(jsonPath, JSON.stringify(merged, null, 2) + '\n', 'utf8');
  }

  return {
    target: options.target,
    dryRun: Boolean(options.dryRun),
    filesWritten: [jsonPath],
    mcpEntry,
    summary: options.dryRun
      ? `[dry-run] Would merge mcpServers.kestreldock into ${jsonPath}`
      : `Merged mcpServers.kestreldock into ${jsonPath}`,
  };
}

export async function uninstallClientIntegration(options: {
  target: InstallTarget;
  homeDir?: string;
}): Promise<UninstallResult> {
  const homeDir = options.homeDir ?? os.homedir();

  if (options.target === 'antigravity') {
    const pluginDir = resolveAntigravityPluginDir(homeDir);
    if (!fs.existsSync(pluginDir)) {
      return {
        target: 'antigravity',
        removed: false,
        pathsAffected: [],
        summary: `Antigravity plugin not found at ${pluginDir}`,
      };
    }
    await fsp.rm(pluginDir, { recursive: true, force: true });
    return {
      target: 'antigravity',
      removed: true,
      pathsAffected: [pluginDir],
      summary: `Removed Antigravity plugin directory ${pluginDir}`,
    };
  }

  const jsonPath = resolveJsonTargetPath(options.target, homeDir);
  if (!fs.existsSync(jsonPath)) {
    return {
      target: options.target,
      removed: false,
      pathsAffected: [],
      summary: `Config file not found at ${jsonPath}`,
    };
  }

  const existing = await readJsonObjectOrEmpty(jsonPath);
  const servers =
    existing['mcpServers'] &&
    typeof existing['mcpServers'] === 'object' &&
    !Array.isArray(existing['mcpServers'])
      ? { ...(existing['mcpServers'] as Record<string, unknown>) }
      : null;

  if (!servers || !('kestreldock' in servers)) {
    return {
      target: options.target,
      removed: false,
      pathsAffected: [],
      summary: `No kestreldock entry found in ${jsonPath}`,
    };
  }

  delete servers['kestreldock'];
  const updated = {
    ...existing,
    mcpServers: servers,
  };
  await fsp.writeFile(jsonPath, JSON.stringify(updated, null, 2) + '\n', 'utf8');

  return {
    target: options.target,
    removed: true,
    pathsAffected: [jsonPath],
    summary: `Removed mcpServers.kestreldock from ${jsonPath} (other entries preserved)`,
  };
}
