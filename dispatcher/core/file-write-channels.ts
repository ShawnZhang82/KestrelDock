import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { RoleRegistry } from './registry.js';
import type {
  SubagentProposalItem,
} from './store/subagent-proposal-repository.js';
import type { ExternalWorkerConfig } from './types.js';
import { workerSupportsFileWrite } from './worker-registry.js';

export const PROPOSAL_STAGING_DEFAULT_DIR = path.join(os.homedir(), '.kestreldock', 'proposal-staging');

export function validateProposeFileWriteInput(raw: {
  path?: unknown;
  content?: unknown;
  brief?: unknown;
}): { ok: true; value: { path: string; content: string; brief: string } } | { ok: false; error: string } {
  const p = typeof raw.path === 'string' ? raw.path.trim() : '';
  if (!p) return { ok: false, error: 'path 不能为空（请提供工作区内的相对文件路径）' };
  if (p.length > 240) return { ok: false, error: 'path 长度不能超过 240 个字符' };
  if (p.includes('\0')) return { ok: false, error: 'path 不能包含 NUL 字符' };
  if (p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)) {
    return { ok: false, error: `path 必须是工作区内的相对路径，不能是绝对路径：${p}` };
  }
  const segments = p.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0 || segments.some((s) => s === '..')) {
    return { ok: false, error: `path 不能包含 ".." 上级目录跳转：${p}` };
  }
  if (typeof raw.content !== 'string' || raw.content.trim().length === 0) {
    return { ok: false, error: 'content 必须是非空字符串（完整的文件源码内容，不能为空或只含空白）' };
  }
  if (Buffer.byteLength(raw.content, 'utf8') > 512 * 1024) {
    return { ok: false, error: 'content 字节数超过 512 KB 上限，请拆分文件或精简内容' };
  }
  const brief = typeof raw.brief === 'string' ? raw.brief.trim().slice(0, 500) : '';
  if (!brief) return { ok: false, error: 'brief 不能为空（请用一句话说明该文件的用途）' };
  return { ok: true, value: { path: segments.join('/'), content: raw.content, brief } };
}

export function defaultIsGitWorkTree(workdir: string): boolean {
  let cur = path.resolve(workdir);
  for (let i = 0; i < 50; i += 1) {
    if (fs.existsSync(path.join(cur, '.git'))) return true;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

export function buildFileWriteChannelItems(args: {
  input: { path: string; content: string; brief: string };
  originalRequest: string;
  workspaceWorkdir: string | null;
  parentDataPolicy: 'local_only' | 'cloud_allowed';
  roleRegistry: Pick<RoleRegistry, 'get'>;
  workerRegistry?: { listWorkers: () => Array<Pick<ExternalWorkerConfig, 'id' | 'title' | 'enabled' | 'network_policy' | 'capabilities'>> };
  isGitWorkTree?: (dir: string) => boolean;
  stagingDir: string;
  proposalId: string;
}): SubagentProposalItem[] {
  const { input, proposalId } = args;
  const bytes = Buffer.byteLength(input.content, 'utf8');
  const sha256 = createHash('sha256').update(input.content, 'utf8').digest('hex');

  fs.mkdirSync(args.stagingDir, { recursive: true, mode: 0o700 });
  const stagedPath = path.join(args.stagingDir, `${proposalId}_direct.tmp`);
  fs.writeFileSync(stagedPath, input.content, { encoding: 'utf8', mode: 0o600 });

  const items: SubagentProposalItem[] = [
    {
      itemId: `${proposalId}_direct`,
      kind: 'agent',
      agentId: 'builtin:general/tool_runner',
      instanceId: null,
      role: 'general/tool_runner',
      label: '直接写入（当前助手已生成完整内容，秒级落盘）',
      task: `写入文件 ${input.path}（内容由当前助手完整生成，共 ${bytes} 字节）。说明：${input.brief}`,
      inputs: { tool: 'fs_write', tool_args: { path: input.path } },
      runId: null,
      channelId: 'direct_write',
      fileContentRef: { stagedPath, sha256, bytes, preview: input.content.slice(0, 240) },
    },
  ];

  const buildExternalWriteTask = (reqText: string): string => [
    '请在当前工作区目录中创建并写入目标文件，独立完成完整实现。',
    `目标文件相对路径：${input.path}`,
    '',
    '## 用户原始需求',
    reqText || input.brief,
    '',
    '## 补充要求',
    input.brief,
    '',
    '## 执行纪律',
    `1. 必须调用你的文件写入/编辑工具在工作区当前目录真实创建并写入 ${input.path}，不要只在最终回复里粘贴代码块。`,
    '2. 文件内容必须完整可用（例如 HTML 需包含完整结构并以 </html> 结尾），不得留占位省略。',
    '3. 写完后确认文件存在且非空、结构完整；在最终回复中报告相对路径、字节数和实际检查结果。',
  ].join('\n');

  const req = String(args.originalRequest ?? '').slice(0, 1500);
  if (args.workerRegistry) {
    // P62.2: Dynamic capability- & data-policy-aware external worker file-write channels
    const cliWriterRole = args.roleRegistry.get('general/cli_writer');
    if (cliWriterRole && cliWriterRole.enabled !== false) {
      const eligibleWorkers = args.workerRegistry
        .listWorkers()
        .filter((w) => workerSupportsFileWrite(w))
        .filter((w) => args.parentDataPolicy !== 'local_only' || w.network_policy === 'local_only')
        .sort((a, b) => a.id.localeCompare(b.id))
        .slice(0, 4);
      for (const worker of eligibleWorkers) {
        const displayTitle = (worker.title || worker.id).trim();
        const modeHint = worker.network_policy === 'local_only' ? '本地执行' : '外部 CLI/ACP';
        items.push({
          itemId: `${proposalId}_wk_${worker.id}`,
          kind: 'agent',
          agentId: null,
          instanceId: null,
          role: 'general/cli_writer',
          workerRef: worker.id,
          label: `${displayTitle} 通用处理并写入（${modeHint}）`,
          task: buildExternalWriteTask(req),
          runId: null,
          channelId: 'external_worker_write',
        });
      }
    }
  } else {
    // Legacy compatibility fallback when caller does not supply workerRegistry
    const kimiRole = args.roleRegistry.get('general/kimi_code_writer');
    if (args.parentDataPolicy !== 'local_only' && kimiRole && kimiRole.enabled !== false) {
      items.push({
        itemId: `${proposalId}_kimi`,
        kind: 'agent',
        agentId: null,
        instanceId: null,
        role: 'general/kimi_code_writer',
        label: 'Kimi Code 通用处理并写入（云端订阅模型）',
        task: buildExternalWriteTask(req),
        runId: null,
        channelId: 'kimi_code_write',
      });
    }
  }

  const isGit = args.workspaceWorkdir
    ? (args.isGitWorkTree ?? defaultIsGitWorkTree)(args.workspaceWorkdir)
    : false;
  if (isGit) {
    const req = String(args.originalRequest ?? '').slice(0, 1500);
    items.push({
      itemId: `${proposalId}_worktree`,
      kind: 'agent',
      agentId: 'builtin:coding/writer',
      instanceId: null,
      role: 'coding/writer',
      label: '工程模式（coding/writer 隔离 worktree + 审批合并）',
      task: [
        `请在项目根目录下创建/完善目标文件 ${input.path}。`,
        '',
        '## 用户需求',
        req || input.brief,
        '',
        '## 方案说明',
        input.brief,
        '',
        `请使用文件工具写出完整实现并遵循项目的范围检查与测试流程；完成后汇报 ${input.path} 的状态与验证结果。`,
      ].join('\n'),
      runId: null,
      channelId: 'worktree_writer',
    });
  }

  return items;
}

export async function readAndVerifyStagedContent(ref: { stagedPath: string; sha256: string }): Promise<string> {
  const content = await fsp.readFile(ref.stagedPath, 'utf8');
  const digest = createHash('sha256').update(content, 'utf8').digest('hex');
  if (digest !== ref.sha256) {
    throw new Error('Staged file content integrity check failed');
  }
  return content;
}

export async function cleanupStagedContent(ref?: { stagedPath: string } | undefined): Promise<void> {
  if (!ref?.stagedPath) return;
  await fsp.unlink(ref.stagedPath).catch(() => {});
}
