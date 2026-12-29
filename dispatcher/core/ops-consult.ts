import { TERMINAL_TASK_STATUSES, type TaskAuditContext, type TaskRecord } from './types.js';

export const OPS_CONSULT_EVENT = 'ops_assistant_consulted';
export const OPS_ASSISTANT_AGENT_ID = 'ops-assistant';
export const OPS_ASSISTANT_ROLE_ID = 'ops/operator';

export interface OpsConsultToolResult {
  ok: boolean;
  status: string;
  answer: string;
  child_run_id?: string;
  errorCode?: string;
}

export interface OpsConsultDeps {
  dispatchTask: (
    rawRequest: Record<string, unknown>,
    opts: { auditContext: Partial<TaskAuditContext> },
  ) => Promise<{ run_id: string }>;
  getTask: (runId: string) => Pick<TaskRecord, 'status' | 'summary' | 'resultJson' | 'errorMessage'> | null;
  getParentTask: () => { runId: string; auditContext?: TaskAuditContext | null } | null;
  listThreadMessages: (
    threadId: string,
    tenantId?: string,
  ) => Array<{ senderRole: string; senderLabel?: string | null; content: string }>;
  appendParentEvent: (eventType: string, payload: Record<string, unknown>) => void;
  cancelTask?: (runId: string) => Promise<unknown> | unknown;
  sleep?: (ms: number) => Promise<void>;
  maxWaitMs?: number;
}

const MAX_ANSWER_CHARS = 20_000;

function extractChildAnswer(rec: Pick<TaskRecord, 'status' | 'summary' | 'resultJson' | 'errorMessage'>): string {
  const direct = rec.summary?.trim();
  if (direct) return direct.slice(0, MAX_ANSWER_CHARS);
  if (rec.resultJson) {
    try {
      const parsed = JSON.parse(rec.resultJson) as Record<string, unknown>;
      for (const key of ['summary', 'answer', 'text']) {
        if (typeof parsed[key] === 'string' && parsed[key].trim()) return String(parsed[key]).slice(0, MAX_ANSWER_CHARS);
      }
    } catch { /* fall through */ }
  }
  if (rec.errorMessage) return `运维子任务未成功完成：${rec.errorMessage}`.slice(0, MAX_ANSWER_CHARS);
  return `运维子任务已结束（状态 ${rec.status}），未返回文本摘要。`;
}

export function buildOpsConsultChildPrompt(
  question: string,
  history: Array<{ senderRole: string; senderLabel?: string | null; content: string }>,
): string {
  const lines: string[] = [];
  for (const m of history.slice(-10)) {
    if (m.senderRole !== 'user' && m.senderRole !== 'assistant') continue;
    const who = m.senderRole === 'user' ? 'User' : (m.senderLabel || 'Assistant');
    lines.push(`${who}: ${m.content.replace(/\s+/g, ' ').slice(0, 600)}`);
  }
  const historyText = lines.join('\n').slice(-3600);
  if (!historyText) return question;
  return `## Conversation Context (same thread, for follow-up continuity)\n${historyText}\n\n## Current Task from User\n${question}`;
}

export async function runOpsAssistantConsult(
  deps: OpsConsultDeps,
  input: { question: string; signal?: AbortSignal },
): Promise<OpsConsultToolResult> {
  const question = input.question.trim().slice(0, 4000);
  if (!question) {
    return { ok: false, status: 'denied', answer: '', errorCode: 'invalid_question' };
  }
  const parent = deps.getParentTask();
  if (!parent) {
    return { ok: false, status: 'failed', answer: '', errorCode: 'parent_task_not_found' };
  }
  const parentAudit = parent.auditContext ?? null;
  const threadId = parentAudit?.chatThreadId ?? null;
  const tenantId = parentAudit?.tenantId ?? null;

  const prompt = threadId
    ? buildOpsConsultChildPrompt(question, deps.listThreadMessages(threadId, tenantId ?? undefined))
    : question;

  const auditContext: Partial<TaskAuditContext> = {
    parentRunId: parent.runId,
    initiator: 'system',
    initiatorId: 'general-assistant',
    tenantId,
    ...(parentAudit?.traceId ? { traceId: parentAudit.traceId } : {}),
    ...(parentAudit?.platformOperator !== undefined ? { platformOperator: parentAudit.platformOperator } : {}),
    ...(threadId ? { chatThreadId: threadId } : {}),
  };

  let child: { run_id: string };
  try {
    child = await deps.dispatchTask(
      { role: OPS_ASSISTANT_ROLE_ID, agent_id: OPS_ASSISTANT_AGENT_ID, task: prompt },
      { auditContext },
    );
  } catch {
    return {
      ok: false,
      status: 'failed',
      answer: '',
      errorCode: 'ops_consult_dispatch_failed',
    };
  }

  const maxWaitMs = deps.maxWaitMs ?? 240_000;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const startedAt = Date.now();
  while (Date.now() - startedAt < maxWaitMs) {
    const rec = deps.getTask(child.run_id);
    if (rec && TERMINAL_TASK_STATUSES.has(rec.status)) {
      const answer = extractChildAnswer(rec);
      deps.appendParentEvent(OPS_CONSULT_EVENT, {
        childRunId: child.run_id,
        status: rec.status,
        summary: answer,
        question: question.slice(0, 500),
      });
      return {
        ok: rec.status === 'succeeded',
        status: rec.status,
        answer,
        child_run_id: child.run_id,
      };
    }
    if (input.signal?.aborted) {
      try { await deps.cancelTask?.(child.run_id); } catch { /* best-effort child cancellation */ }
      return { ok: false, status: 'cancelled', answer: '', child_run_id: child.run_id, errorCode: 'ops_consult_aborted' };
    }
    await sleep(600);
  }
  try { await deps.cancelTask?.(child.run_id); } catch { /* best-effort child cancellation */ }
  return { ok: false, status: 'timeout', answer: '', child_run_id: child.run_id, errorCode: 'ops_consult_timeout' };
}
