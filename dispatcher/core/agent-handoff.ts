import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { ChatFileAttachment } from './chat-file-attachments.js';
import type { DeliverableVerificationReport } from './deliverable-verifiers.js';
import { loadProjectVerificationSpec } from './project-verification.js';
import { buildSafeSubprocessEnv, redactSensitiveText } from './secret-hygiene.js';

export interface AgentHandoffArtifactRef {
  path: string;
  name: string;
  sizeBytes?: number;
  downloadUrl?: string;
}

export interface AgentHandoffEnvelopeV1 {
  version: '1';
  fromMemberKey: string;
  fromLabel: string;
  roleId: string;
  status: string;
  goalContract: string;
  summary: string;
  verifiedFacts: string[];
  artifactRefs: AgentHandoffArtifactRef[];
  openRisks: string[];
  acceptanceChecks: string[];
}

const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', '.next', '.nuxt', '.cache',
  '__pycache__', '.venv', 'venv', 'coverage', '.turbo',
]);

const FILE_REF_RE = /`([a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+(?::\d+(?:-\d+)?)?)`/g;
const RISK_LINE_RE = /(?:^|\s)(?:风险|隐患|失败|报错|错误|警告|阻塞|待解决|未完成|risk|blocker|warning|error|failed|timeout)/i;

function extractVerifiedFacts(summary: string, verification?: DeliverableVerificationReport | null): string[] {
  const facts: string[] = [];
  const seen = new Set<string>();
  const push = (item: string) => {
    const clean = redactSensitiveText(item).replace(/\s+/g, ' ').trim().slice(0, 180);
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    facts.push(clean);
  };

  if (verification) {
    for (const c of verification.passedChecks.slice(0, 6)) {
      push(`已通过确定性校验：${c}`);
    }
  }
  for (const m of (summary ?? '').matchAll(FILE_REF_RE)) {
    const ref = m[1]?.trim();
    if (ref && facts.length < 10) push(`引用路径：${ref}`);
  }
  return facts.slice(0, 10);
}

function extractOpenRisks(summary: string, status: string, verification?: DeliverableVerificationReport | null): string[] {
  const risks: string[] = [];
  const seen = new Set<string>();
  const push = (item: string) => {
    const clean = redactSensitiveText(item).replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    risks.push(clean);
  };

  if (status && status !== 'succeeded') {
    push(`任务执行状态异常：${status}`);
  }
  if (verification && !verification.ok) {
    for (const f of verification.findings.filter((x) => x.severity === 'critical' || x.severity === 'high').slice(0, 5)) {
      push(`[${f.severity.toUpperCase()} · ${f.location}] ${f.observed}`);
    }
  }
  for (const line of (summary ?? '').split(/\r?\n/)) {
    if (risks.length >= 8) break;
    const trimmed = line.replace(/^[-*#\d.\s]+/, '').trim();
    if (trimmed.length >= 8 && RISK_LINE_RE.test(trimmed)) {
      push(trimmed);
    }
  }
  return risks.slice(0, 8);
}

export function buildAgentHandoffEnvelope(input: {
  fromMemberKey: string;
  fromLabel: string;
  roleId: string;
  status: string;
  goalContract: string;
  summary: string;
  files?: ChatFileAttachment[];
  expectedDeliverable?: string;
  verification?: DeliverableVerificationReport | null;
}): AgentHandoffEnvelopeV1 {
  const cleanSummary = redactSensitiveText((input.summary ?? '').trim()).slice(0, 1200);
  const artifactRefs: AgentHandoffArtifactRef[] = (input.files ?? [])
    .slice(0, 12)
    .map((f) => ({
      path: f.relativePath || f.name,
      name: f.name,
      ...(typeof f.sizeBytes === 'number' ? { sizeBytes: f.sizeBytes } : {}),
      ...(f.downloadUrl ? { downloadUrl: f.downloadUrl } : {}),
    }));

  const acceptanceChecks: string[] = [];
  if (input.expectedDeliverable?.trim()) {
    acceptanceChecks.push(redactSensitiveText(input.expectedDeliverable.trim()).slice(0, 240));
  }
  if (input.verification) {
    acceptanceChecks.push(input.verification.summary);
  }

  return {
    version: '1',
    fromMemberKey: input.fromMemberKey,
    fromLabel: input.fromLabel,
    roleId: input.roleId,
    status: input.status || 'unknown',
    goalContract: redactSensitiveText(input.goalContract).slice(0, 300),
    summary: cleanSummary || '（无文本输出）',
    verifiedFacts: extractVerifiedFacts(cleanSummary, input.verification),
    artifactRefs,
    openRisks: extractOpenRisks(cleanSummary, input.status, input.verification),
    acceptanceChecks,
  };
}

export function formatHandoffEnvelopesForPrompt(
  envelopes: ReadonlyArray<AgentHandoffEnvelopeV1>,
  heading = '## 前置成员结构化交接包（AgentHandoffEnvelope v1）',
): string {
  if (envelopes.length === 0) return '';
  const blocks = envelopes.map((env) => {
    const lines = [
      `### ${env.fromLabel}（memberKey=${env.fromMemberKey}, role=${env.roleId}, status=${env.status}）`,
      `- **任务目标**：${env.goalContract}`,
      `- **交付摘要**：${env.summary}`,
    ];
    if (env.artifactRefs.length > 0) {
      lines.push(
        `- **产物引用**：${env.artifactRefs.map((a) => `\`${a.path}\`${a.sizeBytes ? ` (${a.sizeBytes} B)` : ''}`).join('、')}`,
      );
    }
    if (env.verifiedFacts.length > 0) {
      lines.push(`- **已核实事实**：${env.verifiedFacts.slice(0, 5).join('；')}`);
    }
    if (env.openRisks.length > 0) {
      lines.push(`- **未决风险/异常**：${env.openRisks.slice(0, 4).join('；')}`);
    }
    if (env.acceptanceChecks.length > 0) {
      lines.push(`- **验收标准/状态**：${env.acceptanceChecks.join('；')}`);
    }
    return lines.join('\n');
  });
  return `${heading}\n${blocks.join('\n\n')}`;
}

export interface WorkspacePreEvidence {
  workspaceDir: string;
  entries: string[];
  verificationContractSummary: string | null;
  gitStatusShort: string | null;
  gitDiffStat: string | null;
  formattedText: string;
}

/**
 * P53.2: Zero-token deterministic workspace pre-evidence collection for discussion stages.
 * Gives discussion participants real filesystem/git/contract facts without enabling mutating tools.
 */
export function collectWorkspacePreEvidence(workspaceDir?: string | null): WorkspacePreEvidence | null {
  if (!workspaceDir) return null;
  const resolved = path.resolve(workspaceDir);
  try {
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) return null;
  } catch {
    return null;
  }

  const entries: string[] = [];
  try {
    const top = fs.readdirSync(resolved, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of top) {
      if (entries.length >= 35) break;
      if (SKIP_DIRS.has(dirent.name)) continue;
      if (dirent.name.startsWith('.') && dirent.name !== '.kdk') continue;
      entries.push(dirent.isDirectory() ? `${dirent.name}/` : dirent.name);
      if (dirent.isDirectory() && entries.length < 35) {
        try {
          const children = fs.readdirSync(path.join(resolved, dirent.name), { withFileTypes: true })
            .filter((c) => !SKIP_DIRS.has(c.name) && !c.name.startsWith('.'))
            .sort((a, b) => a.name.localeCompare(b.name))
            .slice(0, 6);
          for (const child of children) {
            if (entries.length >= 35) break;
            entries.push(`  ${dirent.name}/${child.name}${child.isDirectory() ? '/' : ''}`);
          }
        } catch { /* ignore unreadable subdir */ }
      }
    }
  } catch { /* ignore */ }

  let verificationContractSummary: string | null = null;
  try {
    const spec = loadProjectVerificationSpec(resolved);
    if (spec) {
      verificationContractSummary = `${spec.app_name} (surface=${spec.surface}, launch="${spec.launch.command}", doctor="${spec.doctor.command}")`;
    }
  } catch { /* ignore invalid or symlinked contract */ }

  let gitStatusShort: string | null = null;
  let gitDiffStat: string | null = null;
  if (fs.existsSync(path.join(resolved, '.git'))) {
    const safeEnv = buildSafeSubprocessEnv();
    try {
      const st = execFileSync('git', ['status', '--short', '--untracked-files=normal'], {
        cwd: resolved,
        encoding: 'utf8',
        timeout: 1_500,
        maxBuffer: 64 * 1024,
        env: safeEnv,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (st) {
        gitStatusShort = redactSensitiveText(st.split(/\r?\n/).slice(0, 15).join('\n'));
      }
    } catch { /* ignore git failure */ }
    try {
      const diff = execFileSync('git', ['diff', '--stat'], {
        cwd: resolved,
        encoding: 'utf8',
        timeout: 1_500,
        maxBuffer: 64 * 1024,
        env: safeEnv,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (diff) {
        gitDiffStat = redactSensitiveText(diff.split(/\r?\n/).slice(0, 12).join('\n'));
      }
    } catch { /* ignore git failure */ }
  }

  if (entries.length === 0 && !verificationContractSummary && !gitStatusShort && !gitDiffStat) {
    return null;
  }

  const lines: string[] = ['## 工作区实证快照（0-token 确定性预采集，严禁编造不存在的文件）'];
  if (entries.length > 0) {
    lines.push(`- **目录结构（节选 ${entries.length} 项）**：\n\`\`\`\n${entries.join('\n')}\n\`\`\``);
  }
  if (verificationContractSummary) {
    lines.push(`- **项目验证契约（.kdk/verification.yaml）**：${verificationContractSummary}`);
  }
  if (gitStatusShort) {
    lines.push(`- **Git 变更状态**：\n\`\`\`\n${gitStatusShort}\n\`\`\``);
  }
  if (gitDiffStat) {
    lines.push(`- **Git Diff 统计**：\n\`\`\`\n${gitDiffStat}\n\`\`\``);
  }

  return {
    workspaceDir: resolved,
    entries,
    verificationContractSummary,
    gitStatusShort,
    gitDiffStat,
    formattedText: lines.join('\n').slice(0, 2200),
  };
}
