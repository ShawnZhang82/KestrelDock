import type { AgentChatMessageRecord } from './state-store.js';

export const DEFAULT_CHAT_CONTEXT_WINDOW_TOKENS = 32_768;
export const MAX_COMPACTED_SUMMARY_CHARS = 2_400;

export interface ContextCompactionMeta {
  compactedCount: number;
  keptRecentCount: number;
  beforeEstTokens: number;
  afterEstTokens: number;
  compactedUpToMessageId: number;
  compactedAt: string;
}

export interface ThreadContextStats {
  totalMessages: number;
  activeMessages: number;
  activeEstTokens: number;
  contextWindowTokens: number;
  utilizationPct: number;
  recommendCompact: boolean;
  lastCompactedAt: string | null;
  lastCompactedCount: number;
}

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.max(1, Math.ceil(cjk * 1.3 + other * 0.28));
}

export function isCompactionCheckpointMessage(msg: Pick<AgentChatMessageRecord, 'metadata'>): boolean {
  return Boolean(
    msg.metadata &&
      typeof msg.metadata === 'object' &&
      !Array.isArray(msg.metadata) &&
      (msg.metadata as Record<string, unknown>)['contextCompaction'],
  );
}

export function findLatestCompactionIndex(messages: readonly AgentChatMessageRecord[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (isCompactionCheckpointMessage(messages[i]!)) return i;
  }
  return -1;
}

export function computeThreadContextStats(
  messages: readonly AgentChatMessageRecord[],
  contextWindowTokens = DEFAULT_CHAT_CONTEXT_WINDOW_TOKENS,
): ThreadContextStats {
  const safeWindow = Math.max(4096, Math.round(contextWindowTokens || DEFAULT_CHAT_CONTEXT_WINDOW_TOKENS));
  const latestIdx = findLatestCompactionIndex(messages);
  const activeSlice = latestIdx >= 0 ? messages.slice(latestIdx) : messages;
  const activeEstTokens = activeSlice.reduce((sum, m) => sum + estimateTextTokens(m.content || ''), 0);
  const utilizationPct = Math.min(100, Math.round((activeEstTokens / safeWindow) * 100));
  const latestCheckpoint = latestIdx >= 0 ? messages[latestIdx] : undefined;
  const rawMeta = latestCheckpoint?.metadata?.['contextCompaction'] as Partial<ContextCompactionMeta> | undefined;
  const nonCheckpointActive = activeSlice.filter((m) => !isCompactionCheckpointMessage(m)).length;
  return {
    totalMessages: messages.length,
    activeMessages: nonCheckpointActive,
    activeEstTokens,
    contextWindowTokens: safeWindow,
    utilizationPct,
    recommendCompact: nonCheckpointActive >= 10 || utilizationPct >= 55,
    lastCompactedAt: typeof rawMeta?.compactedAt === 'string' ? rawMeta.compactedAt : (latestCheckpoint?.createdAt ?? null),
    lastCompactedCount: typeof rawMeta?.compactedCount === 'number' ? rawMeta.compactedCount : 0,
  };
}

const FILE_PATH_RE = /\b(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]{1,8}\b/g;

function firstMeaningfulLine(text: string, maxLen: number): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').trim())
    .filter((l) => l.length > 0 && !l.startsWith('```'));
  const line = lines[0] ?? text.trim();
  return line.length > maxLen ? `${line.slice(0, maxLen)}…` : line;
}

export function buildCompactedSummary(
  messagesToCompact: readonly AgentChatMessageRecord[],
  previousSummary?: string | null,
): string {
  const userGoals: string[] = [];
  const assistantOutcomes: string[] = [];
  const filePaths = new Set<string>();

  for (const msg of messagesToCompact) {
    if (isCompactionCheckpointMessage(msg)) continue;
    const text = (msg.content ?? '').trim();
    if (!text) continue;

    for (const match of text.matchAll(FILE_PATH_RE)) {
      if (filePaths.size < 16 && match[0]) filePaths.add(match[0]);
    }

    if (msg.senderRole === 'user') {
      const snippet = firstMeaningfulLine(text, 140);
      if (snippet && !userGoals.includes(snippet) && userGoals.length < 6) {
        userGoals.push(snippet);
      }
    } else {
      const snippet = firstMeaningfulLine(text, 180);
      if (snippet && assistantOutcomes.length < 6) {
        const who = msg.senderLabel || msg.senderRole;
        assistantOutcomes.push(`${who}: ${snippet}`);
      }
    }
  }

  const sections: string[] = ['### 对话上下文压缩摘要'];
  if (previousSummary?.trim()) {
    const carried = previousSummary
      .replace(/^###\s*对话上下文压缩摘要\s*/m, '')
      .trim()
      .slice(0, 600);
    if (carried) {
      sections.push(`**此前阶段摘要**：${carried}`);
    }
  }
  if (userGoals.length > 0) {
    sections.push('**用户核心诉求**：', ...userGoals.map((g) => `- ${g}`));
  }
  if (assistantOutcomes.length > 0) {
    sections.push('**已完成结论与进展**：', ...assistantOutcomes.map((o) => `- ${o}`));
  }
  if (filePaths.size > 0) {
    sections.push(`**涉及文件/路径**：${Array.from(filePaths).map((p) => `\`${p}\``).join('、')}`);
  }

  const combined = sections.join('\n');
  return combined.length > MAX_COMPACTED_SUMMARY_CHARS
    ? `${combined.slice(0, MAX_COMPACTED_SUMMARY_CHARS - 16)}\n…(truncated)`
    : combined;
}

export function buildCompactionAwareConversationContext(
  messages: readonly AgentChatMessageRecord[],
  maxChars: number,
): string {
  if (messages.length === 0) return '';
  const latestIdx = findLatestCompactionIndex(messages);
  if (latestIdx < 0) {
    const recent = messages.slice(-6);
    const lines = ['## Recent Conversation Context'];
    for (const msg of recent) {
      const who = msg.senderLabel || msg.senderRole;
      lines.push(`- **${who}**: ${msg.content.slice(0, 600)}`);
    }
    const text = lines.join('\n');
    return text.length > maxChars ? `${text.slice(0, maxChars)}\n...(truncated)` : text;
  }

  const checkpoint = messages[latestIdx]!;
  const afterCheckpoint = messages.slice(latestIdx + 1).slice(-8);
  const parts: string[] = ['## Compacted Conversation Context', checkpoint.content.trim()];
  if (afterCheckpoint.length > 0) {
    parts.push('', '## Recent Messages Since Compaction');
    for (const msg of afterCheckpoint) {
      const who = msg.senderLabel || msg.senderRole;
      parts.push(`- **${who}**: ${msg.content.slice(0, 600)}`);
    }
  }
  const combined = parts.join('\n');
  return combined.length > maxChars ? `${combined.slice(0, maxChars)}\n...(truncated)` : combined;
}
