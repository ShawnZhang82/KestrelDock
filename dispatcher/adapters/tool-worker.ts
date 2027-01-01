import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  assertSafeShellCommand,
  computeCustomToolSha256,
  CustomToolRegistry,
  runBoundedSubprocess,
  sanitizeUserEnv,
  type CustomToolRuntime,
} from '../core/custom-tools.js';
import { detectDeviceInfo } from '../core/device-identity.js';
import { assertShellCommandPermission, assertToolPermission, PolicyViolationError, type ShellPolicyOptions } from '../core/policy.js';
import { runOpsFleetDeterministicTool } from './ops-fleet-tools.js';
import { redactSensitiveJson, redactSensitiveText } from '../core/secret-hygiene.js';
import type { StateStore } from '../core/state-store.js';
import { runOpsDeployPreflight, runOpsDeployRelease, runOpsNodeHealth, runOpsNodeInventory, runOpsNodeMigration, type OpsDeploymentAuthorization } from './ops-deployment-tools.js';
import type {
  ArtifactEntry,
  PermissionTier,
  WorkerAdapter,
  WorkerExecutionContext,
  WorkerExecutionOutput,
} from '../core/types.js';
import type { OpsToolRuntime } from '../core/ops-types.js';
import {
  buildDocxBuffer,
  buildPptxBuffer,
  buildXlsxBuffer,
  extractOfficeFile,
  isOfficeFilePath,
  type DocxSectionSpec,
  type PptxSlideSpec,
  type XlsxSheetSpec,
} from './office-ooxml.js';

const execFileAsync = promisify(execFile);

export interface DeterministicToolRunResult {
  tool: string;
  ok: boolean;
  summary: string;
  contextMarkdown: string;
  stats: Record<string, unknown>;
  artifacts: ArtifactEntry[];
}

async function execSafe(
  command: string,
  args: string[],
  cwd: string,
  signal?: AbortSignal,
  timeoutMs = 30000,
): Promise<{ ok: boolean; stdout: string; stderr: string; exitCode: number }> {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      signal,
    });
    return { ok: true, stdout, stderr, exitCode: 0 };
  } catch (err) {
    const e = err as {
      stdout?: string;
      stderr?: string;
      code?: number | string;
      message?: string;
    };
    return {
      ok: false,
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? e.message ?? '',
      exitCode: typeof e.code === 'number' ? e.code : 1,
    };
  }
}

async function runGitDiffBundle(
  workdir: string,
  runId: string,
  stateStore: StateStore,
  options: { baseRevision?: string; paths?: string[]; maxDiffChars?: number },
  signal?: AbortSignal,
): Promise<DeterministicToolRunResult> {
  const maxChars = options.maxDiffChars ?? 24000;
  const pathArgs = options.paths && options.paths.length > 0 ? ['--', ...options.paths] : [];

  const statusRes = await execSafe('git', ['status', '--short', ...pathArgs], workdir, signal);
  const diffTarget = options.baseRevision ? [options.baseRevision] : ['HEAD'];
  const statRes = await execSafe(
    'git',
    ['diff', '--stat', ...diffTarget, ...pathArgs],
    workdir,
    signal,
  );
  const diffRes = await execSafe(
    'git',
    ['diff', ...diffTarget, ...pathArgs],
    workdir,
    signal,
  );

  let rawDiff = diffRes.stdout;
  let truncated = false;
  if (rawDiff.length > maxChars) {
    rawDiff = `${rawDiff.slice(0, maxChars)}\n\n... [diff truncated at ${maxChars} chars] ...`;
    truncated = true;
  }

  const changedFileLines = statusRes.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const bundle = [
    '# Git Diff Bundle',
    '',
    '## Status',
    '```',
    statusRes.stdout.trim() || '(clean working tree)',
    '```',
    '',
    '## Diff Stat',
    '```',
    statRes.stdout.trim() || '(no diff against base)',
    '```',
    '',
    '## Patch',
    '```diff',
    rawDiff.trim() || '(empty diff)',
    '```',
  ].join('\n');

  const artifact = await stateStore.writeArtifact(
    runId,
    'git-diff-bundle.md',
    bundle,
    'text/markdown; charset=utf-8',
  );

  return {
    tool: 'git_diff_bundle',
    ok: statusRes.ok || diffRes.ok,
    summary: `Collected git diff bundle (${changedFileLines.length} status entries, ${diffRes.stdout.length} diff bytes${truncated ? ', truncated' : ''}).`,
    contextMarkdown: bundle,
    stats: {
      changed_entries: changedFileLines.length,
      diff_bytes: diffRes.stdout.length,
      truncated,
    },
    artifacts: [artifact],
  };
}

async function runRgSearch(
  workdir: string,
  runId: string,
  stateStore: StateStore,
  options: { pattern: string; paths?: string[]; glob?: string; maxMatches?: number },
  signal?: AbortSignal,
): Promise<DeterministicToolRunResult> {
  const maxMatches = Math.min(Math.max(options.maxMatches ?? 100, 1), 500);
  const args = ['--line-number', '--no-heading', '--color=never', '-m', String(maxMatches)];
  if (options.glob) {
    args.push('--glob', options.glob);
  }
  args.push('--', options.pattern);
  if (options.paths && options.paths.length > 0) {
    args.push(...options.paths);
  }

  const res = await execSafe('rg', args, workdir, signal);
  // rg exits 1 when there are simply 0 matches (not an execution error)
  const ok = res.exitCode === 0 || res.exitCode === 1;
  const lines = res.stdout
    .split('\n')
    .map((l) => l.trimEnd())
    .filter(Boolean);

  const content =
    lines.length > 0
      ? lines.join('\n')
      : ok
        ? '(no matches)'
        : `rg error (exit ${res.exitCode}): ${res.stderr}`;

  const artifact = await stateStore.writeArtifact(
    runId,
    'rg-matches.txt',
    content,
    'text/plain; charset=utf-8',
  );

  return {
    tool: 'rg_search',
    ok,
    summary: ok
      ? `ripgrep matched ${lines.length} line(s) for pattern "${options.pattern}".`
      : `ripgrep failed (exit ${res.exitCode}): ${res.stderr.slice(0, 200)}`,
    contextMarkdown: `### rg_search ("${options.pattern}")\n\`\`\`\n${content.slice(0, 12000)}\n\`\`\``,
    stats: {
      pattern: options.pattern,
      match_lines: lines.length,
      exit_code: res.exitCode,
    },
    artifacts: [artifact],
  };
}

async function runRepoSnapshot(
  workdir: string,
  runId: string,
  stateStore: StateStore,
  options: { paths?: string[]; maxFiles?: number },
  signal?: AbortSignal,
): Promise<DeterministicToolRunResult> {
  const maxFiles = Math.min(Math.max(options.maxFiles ?? 300, 10), 2000);
  const pathArgs = options.paths && options.paths.length > 0 ? ['--', ...options.paths] : [];

  const lsRes = await execSafe('git', ['ls-files', ...pathArgs], workdir, signal);
  let files: string[] = [];
  if (lsRes.ok && lsRes.stdout.trim().length > 0) {
    files = lsRes.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  } else {
    // Fallback for non-git workspace: single-level listing
    const entries = await fsp.readdir(workdir, { withFileTypes: true });
    files = entries
      .filter((e) => !e.name.startsWith('.git'))
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
  }

  const headRes = await execSafe('git', ['log', '-n', '5', '--oneline'], workdir, signal);
  const clipped = files.slice(0, maxFiles);
  const truncated = files.length > maxFiles;

  const md = [
    '# Repository Snapshot',
    '',
    '## Recent Commits',
    '```',
    headRes.ok ? headRes.stdout.trim() : '(non-git directory)',
    '```',
    '',
    `## Files (${clipped.length} of ${files.length})`,
    '```',
    clipped.join('\n') || '(empty)',
    '```',
  ].join('\n');

  const artifact = await stateStore.writeArtifact(
    runId,
    'repo-snapshot.md',
    md,
    'text/markdown; charset=utf-8',
  );

  return {
    tool: 'repo_snapshot',
    ok: true,
    summary: `Captured repository snapshot (${files.length} tracked files${truncated ? `, showing first ${maxFiles}` : ''}).`,
    contextMarkdown: md,
    stats: {
      total_files: files.length,
      listed_files: clipped.length,
      truncated,
    },
    artifacts: [artifact],
  };
}

export const DEFAULT_SHELL_EXEC_TIMEOUT_SECONDS = 30;
export const DEFAULT_MAX_SHELL_EXEC_TIMEOUT_SECONDS = 600;

export function resolveShellExecTimeoutSeconds(
  requested?: unknown,
  maxTimeoutSeconds?: number,
): number {
  const cap =
    typeof maxTimeoutSeconds === 'number' && Number.isFinite(maxTimeoutSeconds) && maxTimeoutSeconds > 0
      ? Math.max(1, Math.round(maxTimeoutSeconds))
      : DEFAULT_MAX_SHELL_EXEC_TIMEOUT_SECONDS;
  const raw =
    typeof requested === 'number' && Number.isFinite(requested)
      ? Math.round(requested)
      : DEFAULT_SHELL_EXEC_TIMEOUT_SECONDS;
  return Math.min(Math.max(raw, 1), cap);
}

export async function runDeterministicTool(
  toolName: string,
  options: {
    workdir: string;
    runId: string;
    stateStore: StateStore;
    task?: string;
    permissionTier: PermissionTier;
    baseRevision?: string;
    paths?: string[];
    toolArgs?: Record<string, unknown>;
    customToolsDir?: string;
    deploymentAuthorization?: OpsDeploymentAuthorization;
    shellPolicy?: ShellPolicyOptions;
    maxTimeoutSeconds?: number;
    signal?: AbortSignal;
    opsRuntime?: OpsToolRuntime;
  },
): Promise<DeterministicToolRunResult> {
  assertToolPermission(toolName, options.permissionTier, 'execution');
  if (toolName === 'shell_exec' && typeof options.toolArgs?.['command'] === 'string') {
    assertShellCommandPermission(
      options.toolArgs['command'] as string,
      options.permissionTier,
      'execution',
      options.shellPolicy,
    );
  }
  switch (toolName) {
    case 'git_diff_bundle':
      return runGitDiffBundle(
        options.workdir,
        options.runId,
        options.stateStore,
        {
          baseRevision:
            typeof options.toolArgs?.['base_revision'] === 'string'
              ? options.toolArgs['base_revision']
              : options.baseRevision,
          paths: options.paths,
          maxDiffChars:
            typeof options.toolArgs?.['max_diff_chars'] === 'number'
              ? options.toolArgs['max_diff_chars']
              : undefined,
        },
        options.signal,
      );

    case 'rg_search': {
      const pattern =
        typeof options.toolArgs?.['pattern'] === 'string'
          ? options.toolArgs['pattern']
          : '';
      if (!pattern) {
        throw new Error('rg_search requires inputs.tool_args.pattern');
      }
      return runRgSearch(
        options.workdir,
        options.runId,
        options.stateStore,
        {
          pattern,
          paths: options.paths,
          glob:
            typeof options.toolArgs?.['glob'] === 'string'
              ? options.toolArgs['glob']
              : undefined,
          maxMatches:
            typeof options.toolArgs?.['max_matches'] === 'number'
              ? options.toolArgs['max_matches']
              : undefined,
        },
        options.signal,
      );
    }

    case 'repo_snapshot':
      return runRepoSnapshot(
        options.workdir,
        options.runId,
        options.stateStore,
        {
          paths: options.paths,
          maxFiles:
            typeof options.toolArgs?.['max_files'] === 'number'
              ? options.toolArgs['max_files']
              : undefined,
        },
        options.signal,
      );

    case 'local_rag_retrieve':
      return runLocalRagRetrieve(
        options.workdir,
        options.runId,
        options.stateStore,
        {
          query:
            typeof options.toolArgs?.['query'] === 'string'
              ? options.toolArgs['query']
              : options.task ?? '',
          paths: options.paths,
          topK:
            typeof options.toolArgs?.['top_k'] === 'number'
              ? options.toolArgs['top_k']
              : 6,
        },
      );

    case 'office_extract':
      return runOfficeExtract(
        options.workdir,
        options.runId,
        options.stateStore,
        {
          paths: options.paths,
          maxFiles:
            typeof options.toolArgs?.['max_files'] === 'number'
              ? options.toolArgs['max_files']
              : 12,
          maxRowsPerSheet:
            typeof options.toolArgs?.['max_rows_per_sheet'] === 'number'
              ? options.toolArgs['max_rows_per_sheet']
              : 200,
          maxCharsPerFile:
            typeof options.toolArgs?.['max_chars_per_file'] === 'number'
              ? options.toolArgs['max_chars_per_file']
              : 16000,
        },
      );

    case 'office_create_docx': {
      const args = options.toolArgs ?? {};
      const rawName = typeof args['filename'] === 'string' ? args['filename'].trim() : 'document.docx';
      const cleanName = path.basename(rawName).replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]+/g, '-');
      const filename = cleanName.toLowerCase().endsWith('.docx') ? cleanName : `${cleanName || 'document'}.docx`;
      const title =
        typeof args['title'] === 'string' && args['title'].trim()
          ? args['title'].trim()
          : (options.task?.trim().slice(0, 80) || 'Document');
      const sections = Array.isArray(args['sections']) ? (args['sections'] as DocxSectionSpec[]) : [];
      const buf = buildDocxBuffer({
        title,
        subtitle: typeof args['subtitle'] === 'string' ? args['subtitle'] : undefined,
        author: typeof args['author'] === 'string' ? args['author'] : 'KestrelDock',
        sections,
      });
      const artifact = await options.stateStore.writeArtifact(
        options.runId,
        filename,
        buf,
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      );
      return {
        tool: 'office_create_docx',
        ok: true,
        summary: `Created Word artifact '${artifact.name}' (${sections.length} section(s), ${artifact.sizeBytes} bytes).`,
        contextMarkdown: `# Word Artifact Created\n\n- File: ${artifact.name}\n- Title: ${title}\n- Sections: ${sections.length}\n- Size: ${artifact.sizeBytes} bytes`,
        stats: { filename: artifact.name, sections: sections.length, size_bytes: artifact.sizeBytes },
        artifacts: [artifact],
      };
    }

    case 'office_create_xlsx': {
      const args = options.toolArgs ?? {};
      const rawName = typeof args['filename'] === 'string' ? args['filename'].trim() : 'workbook.xlsx';
      const cleanName = path.basename(rawName).replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]+/g, '-');
      const filename = cleanName.toLowerCase().endsWith('.xlsx') ? cleanName : `${cleanName || 'workbook'}.xlsx`;
      const sheets = Array.isArray(args['sheets']) ? (args['sheets'] as XlsxSheetSpec[]) : [];
      if (sheets.length === 0) {
        throw new Error('office_create_xlsx requires at least one sheet in tool_args.sheets');
      }
      const buf = buildXlsxBuffer({ sheets });
      const artifact = await options.stateStore.writeArtifact(
        options.runId,
        filename,
        buf,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      return {
        tool: 'office_create_xlsx',
        ok: true,
        summary: `Created Excel artifact '${artifact.name}' (${sheets.length} sheet(s), ${artifact.sizeBytes} bytes).`,
        contextMarkdown: `# Excel Artifact Created\n\n- File: ${artifact.name}\n- Sheets: ${sheets.map((s) => s.name).join(', ')}\n- Size: ${artifact.sizeBytes} bytes`,
        stats: { filename: artifact.name, sheets: sheets.length, size_bytes: artifact.sizeBytes },
        artifacts: [artifact],
      };
    }

    case 'office_create_pptx': {
      const args = options.toolArgs ?? {};
      const rawName = typeof args['filename'] === 'string' ? args['filename'].trim() : 'presentation.pptx';
      const cleanName = path.basename(rawName).replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]+/g, '-');
      const filename = cleanName.toLowerCase().endsWith('.pptx') ? cleanName : `${cleanName || 'presentation'}.pptx`;
      const title =
        typeof args['title'] === 'string' && args['title'].trim()
          ? args['title'].trim()
          : (options.task?.trim().slice(0, 80) || 'Presentation');
      const slides = Array.isArray(args['slides']) ? (args['slides'] as PptxSlideSpec[]) : [];
      if (slides.length === 0) {
        throw new Error('office_create_pptx requires at least one slide in tool_args.slides');
      }
      const buf = buildPptxBuffer({ title, slides });
      const artifact = await options.stateStore.writeArtifact(
        options.runId,
        filename,
        buf,
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      );
      return {
        tool: 'office_create_pptx',
        ok: true,
        summary: `Created PowerPoint artifact '${artifact.name}' (${slides.length} slide(s), ${artifact.sizeBytes} bytes).`,
        contextMarkdown: `# PowerPoint Artifact Created\n\n- File: ${artifact.name}\n- Title: ${title}\n- Slides: ${slides.length}\n- Size: ${artifact.sizeBytes} bytes`,
        stats: { filename: artifact.name, slides: slides.length, size_bytes: artifact.sizeBytes },
        artifacts: [artifact],
      };
    }

    case 'fs_list':
      return runFsList(options.workdir, options.runId, options.stateStore, options.toolArgs ?? {});

    case 'fs_read':
      return runFsRead(options.workdir, options.runId, options.stateStore, options.toolArgs ?? {});

    case 'fs_find':
      return runFsFind(options.workdir, options.runId, options.stateStore, options.toolArgs ?? {});

    case 'fs_write':
      return runFsWrite(options.workdir, options.runId, options.stateStore, options.toolArgs ?? {});

    case 'fs_edit':
      return runFsEdit(options.workdir, options.runId, options.stateStore, options.toolArgs ?? {});

    case 'fs_mkdir':
      return runFsMkdir(options.workdir, options.runId, options.stateStore, options.toolArgs ?? {});

    case 'shell_exec':
      return runShellExec(
        options.workdir,
        options.runId,
        options.stateStore,
        options.toolArgs ?? {},
        options.signal,
        options.maxTimeoutSeconds,
      );

    case 'sys_info':
      return runSysInfo(
        options.workdir,
        options.runId,
        options.stateStore,
        options.customToolsDir,
      );

    case 'ops_node_health':
      return runOpsNodeHealth(options.workdir, options.runId, options.stateStore, options.toolArgs ?? {}, options.signal, options.deploymentAuthorization);

    case 'ops_node_inventory':
      return runOpsNodeInventory(options.workdir, options.runId, options.stateStore, options.toolArgs ?? {}, options.signal, options.deploymentAuthorization);

    case 'ops_deploy_preflight':
      return runOpsDeployPreflight(options.workdir, options.runId, options.stateStore, options.toolArgs ?? {}, options.signal, options.deploymentAuthorization);

    case 'ops_node_migrate_layout':
      return runOpsNodeMigration(options.workdir, options.runId, options.stateStore, options.toolArgs ?? {}, options.signal, options.deploymentAuthorization);

    case 'ops_deploy_release':
      return runOpsDeployRelease(options.workdir, options.runId, options.stateStore, options.toolArgs ?? {}, options.signal, options.deploymentAuthorization);

    case 'ops_fleet_snapshot':
    case 'ops_fleet_preflight':
    case 'ops_node_diagnostics':
    case 'ops_hub_cache_audit':
    case 'ops_hygiene_preflight':
    case 'ops_hygiene_plan':
    case 'ops_release_dry_run':
    case 'ops_suggest_action':
    case 'ops_policy_evaluate':
    case 'ops_remediate':
    case 'ops_host_shell':
      return runOpsFleetDeterministicTool(toolName, options.toolArgs ?? {}, {
        opsRuntime: options.opsRuntime,
      });

    case 'custom_tool_list':
      return runCustomToolList(options.runId, options.stateStore, options.customToolsDir);

    case 'custom_tool_get':
      return runCustomToolGet(
        options.runId,
        options.stateStore,
        options.toolArgs ?? {},
        options.customToolsDir,
      );

    case 'custom_tool_create':
      return runCustomToolCreate(
        options.runId,
        options.stateStore,
        options.toolArgs ?? {},
        options.customToolsDir,
        options.maxTimeoutSeconds,
      );

    case 'custom_tool_run':
      return runCustomToolRun(
        options.workdir,
        options.runId,
        options.stateStore,
        options.toolArgs ?? {},
        options.customToolsDir,
        options.signal,
        options.maxTimeoutSeconds,
      );

    case 'custom_tool_delete':
      return runCustomToolDelete(
        options.runId,
        options.stateStore,
        options.toolArgs ?? {},
        options.customToolsDir,
      );

    default:
      throw new Error(`Unsupported deterministic tool: '${toolName}'`);
  }
}

const RAG_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'runs',
  'workspaces',
  '.venv',
  'venv',
]);

const RAG_TEXT_EXTS = new Set([
  '.md',
  '.txt',
  '.csv',
  '.tsv',
  '.yaml',
  '.yml',
  '.json',
  '.ts',
  '.js',
  '.mjs',
  '.py',
  '.go',
  '.rs',
]);

function tokenizeForRag(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens = lower.match(/[a-z0-9_]{2,}|[\u4e00-\u9fff]{1,2}/g) ?? [];
  return Array.from(new Set(tokens));
}

async function collectRagFiles(
  workdir: string,
  focusPaths?: string[],
  maxFiles = 200,
): Promise<string[]> {
  const base = path.resolve(workdir);
  const collected: string[] = [];

  const walk = async (dirOrFile: string) => {
    if (collected.length >= maxFiles) return;
    let stat;
    try {
      stat = await fsp.stat(dirOrFile);
    } catch {
      return;
    }
    if (stat.isFile()) {
      const ext = path.extname(dirOrFile).toLowerCase();
      if (RAG_TEXT_EXTS.has(ext) && stat.size <= 512 * 1024) {
        collected.push(dirOrFile);
      }
      return;
    }
    if (!stat.isDirectory()) return;
    const entries = await fsp.readdir(dirOrFile, { withFileTypes: true });
    for (const e of entries) {
      if (collected.length >= maxFiles) break;
      if (RAG_SKIP_DIRS.has(e.name)) continue;
      await walk(path.join(dirOrFile, e.name));
    }
  };

  if (focusPaths && focusPaths.length > 0) {
    for (const rel of focusPaths) {
      const full = path.resolve(base, rel);
      if (full === base || full.startsWith(base + path.sep)) {
        await walk(full);
      }
    }
  } else {
    await walk(base);
  }
  return collected;
}

async function runLocalRagRetrieve(
  workdir: string,
  runId: string,
  stateStore: StateStore,
  options: { query: string; paths?: string[]; topK?: number },
): Promise<DeterministicToolRunResult> {
  const topK = Math.min(Math.max(options.topK ?? 6, 1), 20);
  const queryTerms = tokenizeForRag(options.query);
  const files = await collectRagFiles(workdir, options.paths);

  interface ScoredChunk {
    relPath: string;
    lineStart: number;
    lineEnd: number;
    score: number;
    text: string;
  }

  const chunks: ScoredChunk[] = [];
  const base = path.resolve(workdir);
  const chunkSize = 40;
  const step = 30;

  for (const fullPath of files) {
    let raw: string;
    try {
      raw = await fsp.readFile(fullPath, 'utf8');
    } catch {
      continue;
    }
    const relPath = path.relative(base, fullPath).replace(/\\/g, '/');
    const lines = raw.split('\n');

    for (let i = 0; i < lines.length; i += step) {
      const slice = lines.slice(i, i + chunkSize);
      const text = slice.join('\n').trim();
      if (!text) continue;
      const lower = text.toLowerCase();
      let score = 0;
      for (const term of queryTerms) {
        if (lower.includes(term)) {
          score += term.length >= 4 ? 3 : 1;
        }
        if (relPath.toLowerCase().includes(term)) {
          score += 2;
        }
      }
      if (score > 0 || queryTerms.length === 0) {
        chunks.push({
          relPath,
          lineStart: i + 1,
          lineEnd: Math.min(lines.length, i + chunkSize),
          score,
          text,
        });
      }
    }
  }

  chunks.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath));
  const selected = chunks.slice(0, topK);

  const md = [
    '# Local RAG Retrieved Excerpts',
    '',
    `- Query: ${options.query || '(broad scan)'}`,
    `- Files scanned: ${files.length} · Chunks selected: ${selected.length}`,
    '',
    ...selected.map(
      (c, idx) =>
        `## [${idx + 1}] ${c.relPath}:${c.lineStart}-${c.lineEnd} (score=${c.score})\n\`\`\`\n${c.text.slice(0, 2400)}\n\`\`\``,
    ),
  ].join('\n\n');

  const artifact = await stateStore.writeArtifact(
    runId,
    'rag-context.md',
    md,
    'text/markdown; charset=utf-8',
  );

  return {
    tool: 'local_rag_retrieve',
    ok: true,
    summary: `Retrieved ${selected.length} relevant excerpt(s) across ${files.length} local file(s).`,
    contextMarkdown: md,
    stats: {
      files_scanned: files.length,
      chunks_scored: chunks.length,
      chunks_selected: selected.length,
    },
    artifacts: [artifact],
  };
}

const OFFICE_BINARY_EXTS = new Set(['.docx', '.xlsx', '.pptx', '.csv', '.tsv']);

async function collectOfficeFiles(
  workdir: string,
  focusPaths?: string[],
  maxFiles = 12,
): Promise<string[]> {
  const base = path.resolve(workdir);
  const collected: string[] = [];
  const seen = new Set<string>();
  const explicitMode = Boolean(focusPaths && focusPaths.length > 0);

  const walk = async (dirOrFile: string): Promise<void> => {
    if (collected.length >= maxFiles) return;
    let stat;
    try {
      stat = await fsp.stat(dirOrFile);
    } catch {
      return;
    }
    if (stat.isFile()) {
      const ext = path.extname(dirOrFile).toLowerCase();
      const allowed = explicitMode ? isOfficeFilePath(dirOrFile) : OFFICE_BINARY_EXTS.has(ext);
      if (allowed && stat.size <= 25 * 1024 * 1024 && !seen.has(dirOrFile)) {
        seen.add(dirOrFile);
        collected.push(dirOrFile);
      }
      return;
    }
    if (!stat.isDirectory()) return;
    const entries = await fsp.readdir(dirOrFile, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (collected.length >= maxFiles) break;
      if (RAG_SKIP_DIRS.has(e.name)) continue;
      await walk(path.join(dirOrFile, e.name));
    }
  };

  if (focusPaths && focusPaths.length > 0) {
    for (const rel of focusPaths) {
      const full = path.resolve(base, rel);
      if (full === base || full.startsWith(base + path.sep)) {
        await walk(full);
      }
    }
  } else {
    await walk(base);
  }
  return collected;
}

async function runOfficeExtract(
  workdir: string,
  runId: string,
  stateStore: StateStore,
  options: {
    paths?: string[];
    maxFiles?: number;
    maxRowsPerSheet?: number;
    maxCharsPerFile?: number;
  },
): Promise<DeterministicToolRunResult> {
  const maxFiles = Math.min(Math.max(options.maxFiles ?? 12, 1), 50);
  const maxCharsPerFile = Math.min(Math.max(options.maxCharsPerFile ?? 16000, 1000), 64000);
  const base = path.resolve(workdir);
  const files = await collectOfficeFiles(workdir, options.paths, maxFiles);

  const sections: string[] = [];
  const byType: Record<string, number> = {};
  const failedFiles: string[] = [];

  for (const fullPath of files) {
    const relPath = path.relative(base, fullPath).replace(/\\/g, '/');
    try {
      const extracted = await extractOfficeFile(fullPath, {
        maxRowsPerSheet: options.maxRowsPerSheet,
      });
      byType[extracted.format] = (byType[extracted.format] ?? 0) + 1;
      const body =
        extracted.markdown.length > maxCharsPerFile
          ? `${extracted.markdown.slice(0, maxCharsPerFile)}\n\n...[truncated at ${maxCharsPerFile} chars]`
          : extracted.markdown;
      const statsStr = Object.entries(extracted.stats)
        .map(([k, v]) => `${k}=${v}`)
        .join(', ');
      sections.push(`# File: ${relPath} (${extracted.format}; ${statsStr})\n\n${body}`);
    } catch (err) {
      failedFiles.push(`${relPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const md =
    sections.length > 0
      ? [
          '# Office Document Extract',
          '',
          `- Extracted files: ${sections.length} (types: ${JSON.stringify(byType)})`,
          ...(failedFiles.length > 0 ? [`- Failed files: ${failedFiles.join('; ')}`] : []),
          '',
          ...sections,
        ].join('\n\n')
      : [
          '# Office Document Extract',
          '',
          'No local office files (.docx, .xlsx, .pptx, .csv, .tsv) matched the provided paths.',
          ...(failedFiles.length > 0 ? [`Errors: ${failedFiles.join('; ')}`] : []),
        ].join('\n');

  const artifact = await stateStore.writeArtifact(
    runId,
    'office-extract.md',
    md,
    'text/markdown; charset=utf-8',
  );

  return {
    tool: 'office_extract',
    ok: failedFiles.length === 0 || sections.length > 0,
    summary:
      sections.length > 0
        ? `Extracted ${sections.length} office document(s) (${Object.entries(byType)
            .map(([k, v]) => `${v} ${k}`)
            .join(', ')}).`
        : 'No local office files found to extract.',
    contextMarkdown: md,
    stats: {
      files_extracted: sections.length,
      failed_files: failedFiles.length,
      by_type: byType,
    },
    artifacts: [artifact],
  };
}

// ============================================================================
// Universal Zero-Model Local Tools: Filesystem, Terminal Shell, System Info,
// and Cloud-Guided Reusable Custom Local Tools
// ============================================================================

function resolveConfinedPath(workdir: string, relOrAbs: string, allowNonExistent = false): string {
  if (typeof relOrAbs !== 'string' || relOrAbs.includes('\0')) {
    throw new PolicyViolationError('path_traversal_blocked', 'Invalid path argument');
  }
  const rootReal = fs.existsSync(workdir) ? fs.realpathSync(workdir) : path.resolve(workdir);
  const candidate = path.isAbsolute(relOrAbs)
    ? path.resolve(relOrAbs)
    : path.resolve(rootReal, relOrAbs || '.');

  const checkWithin = (resolved: string) => {
    const prefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
    if (resolved !== rootReal && !resolved.startsWith(prefix)) {
      throw new PolicyViolationError(
        'path_traversal_blocked',
        `Path '${relOrAbs}' escapes allowed workspace '${rootReal}'`,
      );
    }
  };

  let lstat: fs.Stats | null = null;
  try {
    lstat = fs.lstatSync(candidate);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  if (lstat !== null) {
    let real: string;
    try {
      real = fs.realpathSync(candidate);
    } catch {
      // Dangling symlink (target does not exist yet): refuse to follow so writes cannot escape workspace.
      throw new PolicyViolationError(
        'path_traversal_blocked',
        `Dangling symlink '${relOrAbs}' is blocked for workspace confinement`,
      );
    }
    checkWithin(real);
    return real;
  }

  if (!allowNonExistent) {
    checkWithin(candidate);
    return candidate;
  }
  // Walk up to nearest existing ancestor (via lstatSync to catch dangling directory symlinks)
  let ancestor = path.dirname(candidate);
  while (ancestor !== path.dirname(ancestor)) {
    let aStat: fs.Stats | null = null;
    try {
      aStat = fs.lstatSync(ancestor);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (aStat !== null) {
      let realAncestor: string;
      try {
        realAncestor = fs.realpathSync(ancestor);
      } catch {
        throw new PolicyViolationError(
          'path_traversal_blocked',
          `Dangling parent symlink for '${relOrAbs}' is blocked for workspace confinement`,
        );
      }
      checkWithin(realAncestor);
      break;
    }
    ancestor = path.dirname(ancestor);
  }
  checkWithin(candidate);
  return candidate;
}

function guessMimeFromExt(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  const map: Record<string, string> = {
    '.md': 'text/markdown; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.log': 'text/plain; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.pdf': 'application/pdf',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  };
  return map[ext] ?? 'application/octet-stream';
}

async function runFsList(
  workdir: string,
  runId: string,
  stateStore: StateStore,
  args: Record<string, unknown>,
): Promise<DeterministicToolRunResult> {
  const relPath = typeof args['path'] === 'string' ? args['path'] : '.';
  const recursive = Boolean(args['recursive']);
  const maxEntries = Math.min(
    Math.max(typeof args['max_entries'] === 'number' ? Math.round(args['max_entries']) : 200, 1),
    1000,
  );
  const targetDir = resolveConfinedPath(workdir, relPath);
  const workdirReal = fs.existsSync(workdir) ? fs.realpathSync(workdir) : path.resolve(workdir);
  const rows: Array<{ path: string; type: 'dir' | 'file' | 'other'; size: number }> = [];

  const walk = async (dir: string) => {
    if (rows.length >= maxEntries) return;
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (rows.length >= maxEntries) break;
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const full = path.join(dir, ent.name);
      const rel = path.relative(workdirReal, full) || '.';
      if (ent.isDirectory()) {
        rows.push({ path: `${rel}/`, type: 'dir', size: 0 });
        if (recursive) await walk(full);
      } else if (ent.isFile()) {
        const st = await fsp.stat(full).catch(() => null);
        rows.push({ path: rel, type: 'file', size: st?.size ?? 0 });
      } else {
        rows.push({ path: rel, type: 'other', size: 0 });
      }
    }
  };
  await walk(targetDir);

  const md = [
    `# Directory Listing (${relPath})`,
    '',
    ...rows.map((r) => `- \`${r.path}\` (${r.type}${r.type === 'file' ? `, ${r.size} bytes` : ''})`),
  ].join('\n');
  const artifact = await stateStore.writeArtifact(runId, 'fs-list.md', md, 'text/markdown; charset=utf-8');
  return {
    tool: 'fs_list',
    ok: true,
    summary: `Listed ${rows.length} entries in '${relPath}'.`,
    contextMarkdown: md,
    stats: { path: relPath, count: rows.length, entries: rows.slice(0, 60) },
    artifacts: [artifact],
  };
}

async function runFsRead(
  workdir: string,
  runId: string,
  stateStore: StateStore,
  args: Record<string, unknown>,
): Promise<DeterministicToolRunResult> {
  const relPath = typeof args['path'] === 'string' ? args['path'].trim() : '';
  if (!relPath) throw new PolicyViolationError('invalid_request', 'fs_read requires tool_args.path');
  const fullPath = resolveConfinedPath(workdir, relPath);
  const raw = await fsp.readFile(fullPath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const startLine = Math.max(
    typeof args['start_line'] === 'number' ? Math.round(args['start_line']) : 1,
    1,
  );
  const endLine = Math.min(
    typeof args['end_line'] === 'number' ? Math.round(args['end_line']) : lines.length,
    lines.length,
  );
  const maxChars = Math.min(
    Math.max(typeof args['max_chars'] === 'number' ? Math.round(args['max_chars']) : 32000, 256),
    128000,
  );
  const sliced = lines.slice(startLine - 1, endLine).join('\n');
  const truncated = sliced.length > maxChars;
  const content = truncated ? `${sliced.slice(0, maxChars)}\n... [truncated]` : sliced;
  const artifact = await stateStore.writeArtifact(
    runId,
    'fs-read.txt',
    content,
    'text/plain; charset=utf-8',
  );
  return {
    tool: 'fs_read',
    ok: true,
    summary: `Read '${relPath}' (lines ${startLine}-${endLine} of ${lines.length}, ${content.length} chars).`,
    contextMarkdown: content,
    stats: {
      path: relPath,
      total_lines: lines.length,
      start_line: startLine,
      end_line: endLine,
      truncated,
      preview: content.slice(0, 4000),
    },
    artifacts: [artifact],
  };
}

async function runFsFind(
  workdir: string,
  runId: string,
  stateStore: StateStore,
  args: Record<string, unknown>,
): Promise<DeterministicToolRunResult> {
  const relPath = typeof args['path'] === 'string' ? args['path'] : '.';
  const pattern = typeof args['pattern'] === 'string' ? args['pattern'].trim().toLowerCase() : '';
  const ext = typeof args['ext'] === 'string' ? args['ext'].trim().toLowerCase() : '';
  const maxResults = Math.min(
    Math.max(typeof args['max_results'] === 'number' ? Math.round(args['max_results']) : 200, 1),
    1000,
  );
  const rootDir = resolveConfinedPath(workdir, relPath);
  const workdirReal = fs.existsSync(workdir) ? fs.realpathSync(workdir) : path.resolve(workdir);
  const matches: string[] = [];

  const walk = async (dir: string) => {
    if (matches.length >= maxResults) return;
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (matches.length >= maxResults) break;
      if (RAG_SKIP_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(full);
      } else if (ent.isFile()) {
        const rel = path.relative(workdirReal, full);
        const lower = rel.toLowerCase();
        const extMatch = !ext || lower.endsWith(ext.startsWith('.') ? ext : `.${ext}`);
        const patMatch = !pattern || lower.includes(pattern);
        if (extMatch && patMatch) matches.push(rel);
      }
    }
  };
  await walk(rootDir);
  matches.sort();

  const md = [`# File Search Results (${matches.length})`, '', ...matches.map((m) => `- \`${m}\``)].join('\n');
  const artifact = await stateStore.writeArtifact(runId, 'fs-find.md', md, 'text/markdown; charset=utf-8');
  return {
    tool: 'fs_find',
    ok: true,
    summary: `Found ${matches.length} matching file(s).`,
    contextMarkdown: md,
    stats: { count: matches.length, matches: matches.slice(0, 100) },
    artifacts: [artifact],
  };
}

async function runFsWrite(
  workdir: string,
  runId: string,
  stateStore: StateStore,
  args: Record<string, unknown>,
): Promise<DeterministicToolRunResult> {
  const relPath = typeof args['path'] === 'string' ? args['path'].trim() : '';
  if (!relPath) throw new PolicyViolationError('invalid_request', 'fs_write requires tool_args.path');
  if (typeof args['content'] !== 'string') throw new PolicyViolationError('invalid_request', 'fs_write requires string tool_args.content');
  const append = Boolean(args['append']);
  const fullPath = resolveConfinedPath(workdir, relPath, true);
  await fsp.mkdir(path.dirname(fullPath), { recursive: true });
  if (append) {
    await fsp.appendFile(fullPath, args['content'], 'utf8');
  } else {
    await fsp.writeFile(fullPath, args['content'], 'utf8');
  }
  const bytes = Buffer.byteLength(args['content'], 'utf8');
  const sha = createHash('sha256').update(args['content'], 'utf8').digest('hex').slice(0, 12);
  const md = `# File Written\n\n- Path: \`${relPath}\`\n- Mode: ${append ? 'append' : 'write'}\n- Bytes: ${bytes}\n- SHA-256: ${sha}`;
  const artifact = await stateStore.writeArtifact(runId, 'fs-write.md', md, 'text/markdown; charset=utf-8');
  return {
    tool: 'fs_write',
    ok: true,
    summary: `${append ? 'Appended to' : 'Wrote'} '${relPath}' (${bytes} bytes).`,
    contextMarkdown: md,
    stats: { path: relPath, bytes, append, sha256: sha },
    artifacts: [artifact],
  };
}

async function runFsEdit(
  workdir: string,
  runId: string,
  stateStore: StateStore,
  args: Record<string, unknown>,
): Promise<DeterministicToolRunResult> {
  const relPath = typeof args['path'] === 'string' ? args['path'].trim() : '';
  const target = typeof args['target'] === 'string' ? args['target'] : '';
  const replacement = typeof args['replacement'] === 'string' ? args['replacement'] : '';
  const replaceAll = Boolean(args['replace_all']);
  if (!relPath || !target) throw new PolicyViolationError('invalid_request', 'fs_edit requires tool_args.path and non-empty tool_args.target');

  const fullPath = resolveConfinedPath(workdir, relPath);
  const original = await fsp.readFile(fullPath, 'utf8');
  if (!original.includes(target)) {
    throw new Error(`Target text not found in '${relPath}'`);
  }
  const occurrences = original.split(target).length - 1;
  const updated = replaceAll ? original.split(target).join(replacement) : original.replace(target, replacement);
  await fsp.writeFile(fullPath, updated, 'utf8');
  const count = replaceAll ? occurrences : 1;
  const md = `# File Edited\n\n- Path: \`${relPath}\`\n- Replacements: ${count}`;
  const artifact = await stateStore.writeArtifact(runId, 'fs-edit.md', md, 'text/markdown; charset=utf-8');
  return {
    tool: 'fs_edit',
    ok: true,
    summary: `Edited '${relPath}' (${count} replacement(s)).`,
    contextMarkdown: md,
    stats: { path: relPath, replacements: count },
    artifacts: [artifact],
  };
}

async function runFsMkdir(
  workdir: string,
  runId: string,
  stateStore: StateStore,
  args: Record<string, unknown>,
): Promise<DeterministicToolRunResult> {
  const relPath = typeof args['path'] === 'string' ? args['path'].trim() : '';
  if (!relPath) throw new PolicyViolationError('invalid_request', 'fs_mkdir requires tool_args.path');
  const fullPath = resolveConfinedPath(workdir, relPath, true);
  await fsp.mkdir(fullPath, { recursive: true });
  const md = `# Directory Created\n\n- Path: \`${relPath}\``;
  const artifact = await stateStore.writeArtifact(runId, 'fs-mkdir.md', md, 'text/markdown; charset=utf-8');
  return {
    tool: 'fs_mkdir',
    ok: true,
    summary: `Created directory '${relPath}'.`,
    contextMarkdown: md,
    stats: { path: relPath },
    artifacts: [artifact],
  };
}

export interface ShellExecInvocation {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

/**
 * Builds the platform-safe shell command invocation for `shell_exec`.
 *
 * On Windows, Node's default argument escaping inserts `\"` escapes that
 * `cmd.exe /c` does not unescape, corrupting quoted commands such as
 * `node -e "console.log('hi')"`. Passing `/d /s /c` with
 * `windowsVerbatimArguments: true` makes `cmd.exe` strip only the single
 * outermost quote pair while `chcp 65001>nul 2>nul &` forces UTF-8 console
 * output on non-UTF-8 locales (e.g. CP936/GBK Chinese Windows).
 */
export function buildShellExecInvocation(
  userCommand: string,
  platform: NodeJS.Platform = process.platform,
  comspec?: string,
): ShellExecInvocation {
  if (platform === 'win32') {
    const shellBin = comspec?.trim() || process.env['ComSpec']?.trim() || 'cmd.exe';
    const singleLine = userCommand.replace(/\r?\n/g, ' & ').trim();
    return {
      command: shellBin,
      args: ['/d', '/s', '/c', `"chcp 65001>nul 2>nul & ${singleLine}"`],
      windowsVerbatimArguments: true,
    };
  }
  return {
    command: 'bash',
    args: ['--noprofile', '--norc', '-c', userCommand],
  };
}

async function runShellExec(
  workdir: string,
  runId: string,
  stateStore: StateStore,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  maxTimeoutSeconds?: number,
): Promise<DeterministicToolRunResult> {
  const command = typeof args['command'] === 'string' ? args['command'].trim() : '';
  assertSafeShellCommand(command);

  const subdir = typeof args['subdir'] === 'string' && args['subdir'].trim() ? args['subdir'].trim() : '.';
  const cwd = resolveConfinedPath(workdir, subdir);
  const timeoutSec = resolveShellExecTimeoutSeconds(args['timeout_seconds'], maxTimeoutSeconds);
  const stdin = typeof args['stdin'] === 'string' ? args['stdin'] : undefined;
  const extraEnv = sanitizeUserEnv(args['env'] as Record<string, unknown> | undefined);

  const invocation = buildShellExecInvocation(command);

  const res = await runBoundedSubprocess({
    command: invocation.command,
    args: invocation.args,
    cwd,
    env: {
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      KDK_WORKSPACE: workdir,
      KDK_ARTIFACTS_DIR: stateStore.getArtifactsDir(runId),
      ...extraEnv,
    },
    stdin,
    timeoutMs: timeoutSec * 1000,
    signal,
    ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });

  const combinedLog = [
    `$ ${command}`,
    `# cwd: ${cwd}`,
    `# exit_code: ${res.exitCode} | timed_out: ${res.timedOut} | duration_ms: ${res.durationMs}`,
    '',
    '--- STDOUT ---',
    res.stdout || '(empty)',
    ...(res.stderr ? ['', '--- STDERR ---', res.stderr] : []),
  ].join('\n');

  const safeCommand = redactSensitiveText(command);
  const safeCombinedLog = redactSensitiveText(combinedLog);
  const artifact = await stateStore.writeArtifact(
    runId,
    'shell-output.log',
    safeCombinedLog,
    'text/plain; charset=utf-8',
  );

  return {
    tool: 'shell_exec',
    ok: res.ok,
    summary: res.timedOut
      ? `Command timed out after ${timeoutSec}s: ${safeCommand.slice(0, 80)}`
      : `Command exited with code ${res.exitCode} in ${res.durationMs}ms.`,
    contextMarkdown: safeCombinedLog,
    stats: {
      command: safeCommand,
      cwd,
      exit_code: res.exitCode,
      timed_out: res.timedOut,
      duration_ms: res.durationMs,
      truncated: res.truncated,
      stdout_preview: redactSensitiveText(res.stdout.slice(0, 4000)),
      stderr_preview: redactSensitiveText(res.stderr.slice(0, 2000)),
    },
    artifacts: [artifact],
  };
}

async function runSysInfo(
  workdir: string,
  runId: string,
  stateStore: StateStore,
  customToolsDir?: string,
): Promise<DeterministicToolRunResult> {
  const device = detectDeviceInfo();
  const candidates = [
    'node',
    'npm',
    ...(process.platform === 'win32' ? ['python'] : []),
    'python3',
    'pip3',
    'git',
    'bash',
    'curl',
    'rg',
    'jq',
    'docker',
    'ffmpeg',
    'libreoffice',
    'pandoc',
    'tailscale',
    'cloudflared',
  ];
  const runtimes: Record<string, string | null> = {};
  await Promise.all(
    candidates.map(async (bin) => {
      const check = await execSafe(process.platform === 'win32' ? 'where' : 'which', [bin], workdir, undefined, 3000);
      if (!check.ok) {
        runtimes[bin] = null;
        return;
      }
      const lines = check.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const validLine = lines.find((line) => {
        if (process.platform !== 'win32') return true;
        if (!line.toLowerCase().includes('\\microsoft\\windowsapps\\')) return true;
        try {
          const st = fs.lstatSync(line);
          return st.size > 0 && !st.isSymbolicLink();
        } catch {
          return false;
        }
      });
      runtimes[bin] = validLine ?? null;
    }),
  );
  const availableBins = Object.entries(runtimes)
    .filter(([, p]) => Boolean(p))
    .map(([b]) => b)
    .sort();
  const dfRes = process.platform !== 'win32'
    ? await execSafe('df', ['-h', workdir], workdir, undefined, 3000)
    : { ok: false, stdout: '' };
  const customTools = new CustomToolRegistry(customToolsDir).listTools();

  const md = [
    '# Local Node System Info',
    '',
    `- Hostname: \`${device.hostname}\` (fingerprint=\`${device.device_fingerprint}\`)`,
    `- OS / Arch: \`${device.platform}/${device.arch}\` (${device.os_release})`,
    `- CPU / RAM: ${device.cpu_model} · ${device.cpu_cores} cores · ${device.memory_total_gb} GB RAM`,
    `- GPU / Profile: ${device.gpu_hint} · \`${device.detected_profile}\``,
    `- Workspace: \`${workdir}\``,
    `- Available Runtimes (${availableBins.length}): ${availableBins.join(', ') || '(none)'}`,
    `- Registered Custom Local Tools (${customTools.length}): ${customTools.map((t) => `${t.name}(${t.runtime})`).join(', ') || '(none)'}`,
    ...(dfRes.ok ? ['', '## Disk Space', '```', dfRes.stdout.trim(), '```'] : []),
  ].join('\n');

  const artifact = await stateStore.writeArtifact(runId, 'sys-info.md', md, 'text/markdown; charset=utf-8');
  return {
    tool: 'sys_info',
    ok: true,
    summary: `${device.hostname} (${device.platform}/${device.arch}, ${device.cpu_cores}c/${device.memory_total_gb}GB): ${availableBins.length} runtimes available, ${customTools.length} custom local tool(s).`,
    contextMarkdown: md,
    stats: {
      device,
      available_runtimes: availableBins,
      runtimes,
      custom_tools: customTools.map((t) => ({ name: t.name, runtime: t.runtime, description: t.description })),
    },
    artifacts: [artifact],
  };
}

async function runCustomToolList(
  runId: string,
  stateStore: StateStore,
  customToolsDir?: string,
): Promise<DeterministicToolRunResult> {
  const reg = new CustomToolRegistry(customToolsDir);
  const tools = reg.listTools().map((t) => {
    let sha256: string | undefined;
    try {
      if (t.script_path && fs.existsSync(t.script_path)) {
        sha256 = computeCustomToolSha256(fs.readFileSync(t.script_path));
      }
    } catch {
      // ignore unreadable script
    }
    return { ...t, ...(sha256 ? { sha256 } : {}) };
  });
  const md = [
    `# Custom Local Tools (${tools.length})`,
    '',
    `Directory: \`${reg.toolsDir}\``,
    '',
    ...(tools.length === 0
      ? ['No custom local tools registered yet. Use `custom_tool_create` to author and register a reusable Node.js, Python, or Bash tool.']
      : tools.map(
          (t) =>
            `- **\`${t.name}\`** [${t.runtime}, timeout=${t.timeout_seconds}s${t.sha256 ? `, sha256=${t.sha256.slice(0, 12)}` : ''}]: ${t.description}`,
        )),
  ].join('\n');
  const artifact = await stateStore.writeArtifact(runId, 'custom-tools.md', md, 'text/markdown; charset=utf-8');
  return {
    tool: 'custom_tool_list',
    ok: true,
    summary: `Found ${tools.length} registered custom local tool(s).`,
    contextMarkdown: md,
    stats: { tools_dir: reg.toolsDir, count: tools.length, tools },
    artifacts: [artifact],
  };
}

async function runCustomToolGet(
  runId: string,
  stateStore: StateStore,
  args: Record<string, unknown>,
  customToolsDir?: string,
): Promise<DeterministicToolRunResult> {
  const name = typeof args['name'] === 'string' ? args['name'].trim() : '';
  if (!name) throw new PolicyViolationError('invalid_request', 'custom_tool_get requires tool_args.name');
  const reg = new CustomToolRegistry(customToolsDir);
  const found = reg.getTool(name);
  if (!found) {
    const md = `# Custom Local Tool Not Found: \`${name}\`\n\nNo registered custom tool named \`${name}\`.`;
    const artifact = await stateStore.writeArtifact(runId, 'custom-tool-get.md', md, 'text/markdown; charset=utf-8');
    return {
      tool: 'custom_tool_get',
      ok: false,
      summary: `Custom local tool '${name}' not found.`,
      contextMarkdown: md,
      stats: { name, found: false },
      artifacts: [artifact],
    };
  }

  if (redactSensitiveText(found.code) !== found.code) {
    throw new PolicyViolationError(
      'secret_detected_in_custom_tool',
      `Refusing to export custom tool '${found.name}': potential secret material detected in tool source`,
    );
  }
  const sha256 = computeCustomToolSha256(Buffer.from(found.code, 'utf8'));
  const toolPayload = {
    name: found.name,
    description: found.description,
    runtime: found.runtime,
    timeout_seconds: found.timeout_seconds,
    ...(found.input_schema ? { input_schema: found.input_schema } : {}),
    created_at: found.created_at,
    updated_at: found.updated_at,
    sha256,
    code: found.code,
  };
  const md = [
    `# Custom Local Tool: \`${found.name}\``,
    '',
    `- Runtime: \`${found.runtime}\``,
    `- SHA-256: \`${sha256}\``,
    `- Timeout: ${found.timeout_seconds}s`,
    `- Description: ${found.description}`,
  ].join('\n');
  const artifact = await stateStore.writeArtifact(runId, `custom-tool-${found.name}.md`, md, 'text/markdown; charset=utf-8');
  return {
    tool: 'custom_tool_get',
    ok: true,
    summary: `Loaded custom ${found.runtime} tool '${found.name}' (sha256=${sha256.slice(0, 12)}).`,
    contextMarkdown: md,
    stats: { found: true, tool: toolPayload },
    artifacts: [artifact],
  };
}

async function runCustomToolCreate(
  runId: string,
  stateStore: StateStore,
  args: Record<string, unknown>,
  customToolsDir?: string,
  maxTimeoutSeconds?: number,
): Promise<DeterministicToolRunResult> {
  const name = typeof args['name'] === 'string' ? args['name'] : '';
  const description = typeof args['description'] === 'string' ? args['description'] : '';
  const runtime = (typeof args['runtime'] === 'string' ? args['runtime'].trim().toLowerCase() : 'node') as CustomToolRuntime;
  const code = typeof args['code'] === 'string' ? args['code'] : '';
  const inputSchema =
    args['input_schema'] && typeof args['input_schema'] === 'object' && !Array.isArray(args['input_schema'])
      ? (args['input_schema'] as Record<string, unknown>)
      : undefined;
  const timeoutSeconds = typeof args['timeout_seconds'] === 'number' ? args['timeout_seconds'] : 60;
  const overwrite = args['overwrite'] !== false;

  const reg = new CustomToolRegistry(customToolsDir);
  const created = await reg.createTool({
    name,
    description,
    runtime,
    code,
    input_schema: inputSchema,
    timeout_seconds: timeoutSeconds,
    max_timeout_seconds: maxTimeoutSeconds,
    overwrite,
  });

  const md = [
    `# Custom Local Tool Registered: \`${created.name}\``,
    '',
    `- Runtime: \`${created.runtime}\``,
    `- Script: \`${created.script_path}\``,
    `- Description: ${created.description}`,
    `- Timeout: ${created.timeout_seconds}s`,
    '',
    `Run anytime via \`dispatch_task(role="tool_runner", inputs={ tool: "custom_tool_run", tool_args: { name: "${created.name}", args: { ... } } })\`.`,
  ].join('\n');
  const artifact = await stateStore.writeArtifact(runId, 'custom-tool-created.md', md, 'text/markdown; charset=utf-8');
  return {
    tool: 'custom_tool_create',
    ok: true,
    summary: `Registered and syntax-verified custom ${created.runtime} tool '${created.name}'.`,
    contextMarkdown: md,
    stats: { tool: created },
    artifacts: [artifact],
  };
}

async function runCustomToolRun(
  workdir: string,
  runId: string,
  stateStore: StateStore,
  args: Record<string, unknown>,
  customToolsDir?: string,
  signal?: AbortSignal,
  maxTimeoutSeconds?: number,
): Promise<DeterministicToolRunResult> {
  const name = typeof args['name'] === 'string' ? args['name'].trim() : '';
  if (!name) throw new Error('custom_tool_run requires tool_args.name');
  const toolInput =
    args['args'] && typeof args['args'] === 'object' && !Array.isArray(args['args'])
      ? (args['args'] as Record<string, unknown>)
      : {};
  const timeoutSeconds = typeof args['timeout_seconds'] === 'number' ? args['timeout_seconds'] : undefined;

  const reg = new CustomToolRegistry(customToolsDir);
  const artifactsDir = stateStore.getArtifactsDir(runId);
  const { tool, exec, createdArtifactFiles } = await reg.runTool(name, {
    workdir,
    artifactsDir,
    args: toolInput,
    timeoutSeconds,
    maxTimeoutSeconds,
    signal,
  });

  const artifacts: ArtifactEntry[] = [];
  for (const fileName of createdArtifactFiles) {
    const full = path.join(artifactsDir, fileName);
    const rawBuf = await fsp.readFile(full).catch(() => null);
    if (!rawBuf) continue;
    const mimeType = guessMimeFromExt(fileName);
    const normalizedMime = mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
    const extension = path.extname(fileName).toLowerCase();
    const textExtensions = new Set([
      '.txt', '.md', '.log', '.json', '.jsonl', '.yaml', '.yml', '.xml', '.csv', '.tsv',
      '.env', '.pem', '.key', '.conf', '.ini', '.properties', '.toml', '.cfg', '.sh',
      '.bash', '.py', '.js', '.ts',
    ]);
    const isTextArtifact = normalizedMime.startsWith('text/') ||
      normalizedMime === 'application/json' || normalizedMime.endsWith('+json') ||
      normalizedMime.endsWith('+xml') ||
      ['application/xml', 'application/javascript', 'application/x-yaml', 'application/yaml', 'application/x-www-form-urlencoded'].includes(normalizedMime) ||
      textExtensions.has(extension);
    const textValue = rawBuf.toString('utf8');
    const isJsonArtifact = normalizedMime === 'application/json' || normalizedMime.endsWith('+json') || extension === '.json' || extension === '.jsonl';
    const safeText = isJsonArtifact ? redactSensitiveJson(textValue) : redactSensitiveText(textValue);
    const safeBuf = isTextArtifact ? Buffer.from(safeText, 'utf8') : rawBuf;
    if (safeBuf !== rawBuf) await fsp.writeFile(full, safeBuf);
    artifacts.push({
      name: fileName,
      relativePath: path.posix.join('artifacts', fileName),
      mimeType,
      sizeBytes: safeBuf.byteLength,
      sha256: createHash('sha256').update(safeBuf).digest('hex'),
    });
  }

  const safeStdout = redactSensitiveText(exec.stdout);
  const safeStderr = redactSensitiveText(exec.stderr);
  const logText = [
    `# Custom Tool Execution: ${tool.name} (${tool.runtime})`,
    `# exit_code: ${exec.exitCode} | timed_out: ${exec.timedOut} | duration_ms: ${exec.durationMs}`,
    ...(createdArtifactFiles.length > 0 ? [`# artifacts_created: ${createdArtifactFiles.join(', ')}`] : []),
    '',
    '--- STDOUT ---',
    exec.stdout || '(empty)',
    ...(exec.stderr ? ['', '--- STDERR ---', exec.stderr] : []),
  ].join('\n');

  const logArt = await stateStore.writeArtifact(
    runId,
    `custom-tool-${tool.name}.log`,
    logText,
    'text/plain; charset=utf-8',
  );
  artifacts.push(logArt);

  return {
    tool: 'custom_tool_run',
    ok: exec.ok,
    summary: exec.ok
      ? `Custom tool '${tool.name}' succeeded in ${exec.durationMs}ms${createdArtifactFiles.length > 0 ? ` (produced ${createdArtifactFiles.join(', ')})` : ''}.`
      : `Custom tool '${tool.name}' exited with code ${exec.exitCode}${exec.timedOut ? ' (timed out)' : ''}.`,
    contextMarkdown: redactSensitiveText(logText),
    stats: {
      name: tool.name,
      runtime: tool.runtime,
      exit_code: exec.exitCode,
      timed_out: exec.timedOut,
      duration_ms: exec.durationMs,
      created_artifacts: createdArtifactFiles,
      stdout_preview: safeStdout.slice(0, 4000),
      stderr_preview: safeStderr.slice(0, 2000),
    },
    artifacts,
  };
}

async function runCustomToolDelete(
  runId: string,
  stateStore: StateStore,
  args: Record<string, unknown>,
  customToolsDir?: string,
): Promise<DeterministicToolRunResult> {
  const name = typeof args['name'] === 'string' ? args['name'].trim() : '';
  if (!name) throw new Error('custom_tool_delete requires tool_args.name');
  const reg = new CustomToolRegistry(customToolsDir);
  const deleted = await reg.deleteTool(name);
  const md = deleted
    ? `# Custom Tool Deleted\n\n- Deleted \`${name}\`.`
    : `# Custom Tool Not Found\n\n- Tool \`${name}\` does not exist.`;
  const artifact = await stateStore.writeArtifact(runId, 'custom-tool-deleted.md', md, 'text/markdown; charset=utf-8');
  return {
    tool: 'custom_tool_delete',
    ok: deleted,
    summary: deleted ? `Deleted custom local tool '${name}'.` : `Custom local tool '${name}' not found.`,
    contextMarkdown: md,
    stats: { name, deleted },
    artifacts: [artifact],
  };
}

export class ToolWorkerAdapter implements WorkerAdapter {
  public readonly name = 'tool_worker' as const;
  public readonly kind = 'tool' as const;
  private readonly stateStore: StateStore;
  private readonly customToolsDir?: string;
  private readonly shellPolicy?: ShellPolicyOptions;

  constructor(stateStore: StateStore, options: { customToolsDir?: string; shellPolicy?: ShellPolicyOptions } = {}) {
    this.stateStore = stateStore;
    this.customToolsDir = options.customToolsDir;
    this.shellPolicy = options.shellPolicy;
  }

  public async execute(ctx: WorkerExecutionContext): Promise<WorkerExecutionOutput> {
    const start = Date.now();
    const requestedTool =
      ctx.request.inputs?.tool ??
      (ctx.request.inputs?.tool_args?.['pattern'] ? 'rg_search' : 'repo_snapshot');

    const permissionTier = ctx.role.permission_tier ?? 'read';
    const actionStartedAt = Date.now();
    ctx.onEvent({ type: 'tool_action_started', tool: requestedTool, permissionTier });
    if (!ctx.role.tools.includes(requestedTool)) {
      ctx.onEvent({
        type: 'tool_action_denied',
        tool: requestedTool,
        permissionTier,
        reasonCode: 'tool_not_in_role_allowlist',
        durationMs: Date.now() - actionStartedAt,
      });
      throw new Error(
        `Tool '${requestedTool}' is not permitted for role '${ctx.role.name}'`,
      );
    }

    ctx.onEvent({ type: 'tool_worker_start', tool: requestedTool });

    let res: DeterministicToolRunResult;
    try {
      res = await runDeterministicTool(requestedTool, {
        workdir: ctx.workspace.workdir,
        runId: ctx.runId,
        stateStore: this.stateStore,
        baseRevision: ctx.request.inputs?.base_revision,
        paths: ctx.request.inputs?.paths,
        toolArgs: ctx.request.inputs?.tool_args,
        task: ctx.request.task,
        permissionTier,
        customToolsDir: this.customToolsDir,
        shellPolicy: this.shellPolicy,
        deploymentAuthorization: ctx.deploymentAuthorization,
        maxTimeoutSeconds: ctx.role.timeout_seconds,
        signal: ctx.signal,
        opsRuntime: ctx.opsRuntime,
      });
    } catch (error) {
      const denied = error instanceof PolicyViolationError;
      ctx.onEvent({
        type: denied ? 'tool_action_denied' : 'tool_action_failed',
        tool: requestedTool,
        permissionTier,
        ...(denied && error instanceof PolicyViolationError ? { reasonCode: error.code } : {}),
        errorClass: error instanceof Error ? error.name : 'UnknownError',
        durationMs: Date.now() - actionStartedAt,
      });
      throw error;
    }
    if (ctx.signal.aborted) {
      ctx.onEvent({
        type: 'tool_action_failed',
        tool: requestedTool,
        permissionTier,
        errorClass: 'AbortError',
        durationMs: Date.now() - actionStartedAt,
      });
      throw new Error('Tool execution aborted');
    }
    ctx.onEvent({
      type: 'tool_action_completed',
      tool: res.tool,
      ok: res.ok,
      permissionTier,
      durationMs: Date.now() - actionStartedAt,
    });

    const structuredResult: Record<string, unknown> = {
      tool: res.tool,
      ok: res.ok,
      summary: res.summary,
      stats: res.stats,
      artifacts: res.artifacts.map((a) => a.name),
    };

    ctx.onEvent({
      type: 'tool_worker_end',
      tool: res.tool,
      ok: res.ok,
      artifacts: res.artifacts.map((a) => a.name),
    });

    return {
      rawText: res.contextMarkdown,
      structuredResult,
      artifacts: res.artifacts,
      metrics: {
        runtimeMs: Date.now() - start,
        turns: 1,
        toolCalls: 1,
        modelCalls: 0,
      },
      sandboxed: false,
      sandboxType: 'deterministic_in_process',
    };
  }
}
