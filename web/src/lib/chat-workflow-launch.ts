export function parseWorkflowInputs(
  text: string,
  lang: 'zh' | 'en' = 'zh',
): { ok: true; inputs: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: true, inputs: {} };
  if (!trimmed.startsWith('{')) return { ok: true, inputs: { topic: trimmed } };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ok: true, inputs: parsed as Record<string, unknown> };
    }
    return {
      ok: false,
      error: lang === 'zh' ? '工作流 JSON 参数必须是对象（{ ... }）' : 'Workflow inputs JSON must be an object ({ ... })',
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: lang === 'zh' ? `工作流参数 JSON 格式错误：${detail}` : `Invalid workflow inputs JSON: ${detail}`,
    };
  }
}

export function isTerminalWorkflowStatus(status: string | null | undefined): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'cancelled' || status === 'canceled' || status === 'timed_out';
}

export interface ToolProgressStep {
  id: string;
  label: string;
  status: 'running' | 'done' | 'error';
  kind: 'tool' | 'turn';
}

export interface ToolProgressInfo {
  phase: 'tool' | 'thinking';
  tool: string | null;
  activeTools: number;
  turn: number | null;
  completedTools: number;
  recentSteps: ToolProgressStep[];
}

export function formatElapsedDuration(seconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  if (safe < 60) return `${safe}s`;
  const mins = Math.floor(safe / 60);
  const remSec = safe % 60;
  if (mins < 60) return `${mins}m ${String(remSec).padStart(2, '0')}s`;
  const hours = Math.floor(mins / 60);
  const remMin = mins % 60;
  return `${hours}h ${String(remMin).padStart(2, '0')}m`;
}

export function extractToolProgressFromEvents(
  events: readonly { eventType?: string; payload?: Record<string, unknown> }[],
): ToolProgressInfo {
  const active: string[] = [];
  const acpToolKeys: Array<{ key: string; label: string }> = [];
  const steps: ToolProgressStep[] = [];
  const seenTurns = new Set<number>();
  let lastLogTurn: number | null = null;
  let completedTools = 0;
  let toolSeq = 0;

  for (const ev of events) {
    const payload = (ev.payload ?? {}) as Record<string, unknown>;
    const type = ev.eventType || (typeof payload['type'] === 'string' ? payload['type'] : '');
    if (type === 'cli_worker_acp_tool') {
      const label = typeof payload['title'] === 'string' ? payload['title'] : (typeof payload['tool'] === 'string' ? payload['tool'] : '');
      const key = typeof payload['toolCallId'] === 'string' && payload['toolCallId'] ? payload['toolCallId'] : label;
      if (!key || !label) continue;
      const st = typeof payload['status'] === 'string' ? payload['status'] : '';
      const stepId = `acp:${key}`;
      const existingStep = steps.find((s) => s.id === stepId);
      if (st === 'completed' || st === 'failed' || st === 'cancelled') {
        const idx = acpToolKeys.findIndex((t) => t.key === key);
        if (idx >= 0) {
          const [removed] = acpToolKeys.splice(idx, 1);
          const aIdx = active.indexOf(removed!.label);
          if (aIdx >= 0) active.splice(aIdx, 1);
        }
        const finalStatus: ToolProgressStep['status'] = st === 'completed' ? 'done' : 'error';
        if (existingStep) {
          if (existingStep.status === 'running') completedTools += 1;
          existingStep.label = label;
          existingStep.status = finalStatus;
        } else {
          completedTools += 1;
          steps.push({ id: stepId, label, status: finalStatus, kind: 'tool' });
        }
      } else {
        const existing = acpToolKeys.find((t) => t.key === key);
        if (existing) {
          const aIdx = active.indexOf(existing.label);
          if (aIdx >= 0) active[aIdx] = label;
          existing.label = label;
        } else {
          acpToolKeys.push({ key, label });
          active.push(label);
        }
        if (existingStep) {
          existingStep.label = label;
          existingStep.status = 'running';
        } else {
          steps.push({ id: stepId, label, status: 'running', kind: 'tool' });
        }
      }
      continue;
    }
    if (type === 'agent_execution_event' || ev.eventType === 'tool_call_state_changed') {
      const details = (payload['details'] ?? {}) as Record<string, unknown>;
      const innerType = typeof payload['eventType'] === 'string' ? payload['eventType'] : '';
      const isToolEvent = ev.eventType === 'tool_call_state_changed' || innerType === 'tool_call_state_changed';
      if (isToolEvent && details['state'] === 'waiting_tool' && typeof details['tool'] === 'string') {
        active.push(details['tool']);
        toolSeq += 1;
        steps.push({ id: `tool:${toolSeq}`, label: details['tool'], status: 'running', kind: 'tool' });
      }
      continue;
    }
    if (type === 'collaboration_tool_result' || payload['type'] === 'collaboration_tool_result') {
      const toolName = typeof payload['tool'] === 'string' ? payload['tool'] : null;
      const resultStatus = typeof payload['status'] === 'string' ? payload['status'] : '';
      const finalStatus: ToolProgressStep['status'] = resultStatus === 'failed' || resultStatus === 'error' ? 'error' : 'done';
      if (toolName) {
        const idx = active.lastIndexOf(toolName);
        if (idx >= 0) active.splice(idx, 1);
      } else if (active.length > 0) {
        active.pop();
      }
      let matchedStep: ToolProgressStep | undefined;
      for (let i = steps.length - 1; i >= 0; i -= 1) {
        const s = steps[i]!;
        if (s.kind === 'tool' && s.status === 'running' && (!toolName || s.label === toolName)) {
          matchedStep = s;
          break;
        }
      }
      if (matchedStep) {
        matchedStep.status = finalStatus;
      } else if (toolName) {
        toolSeq += 1;
        steps.push({ id: `tool:${toolSeq}`, label: toolName, status: finalStatus, kind: 'tool' });
      }
      completedTools += 1;
      continue;
    }
    if (ev.eventType === 'worker_log' || payload['type'] === 'worker_log') {
      const msg = typeof payload['message'] === 'string' ? payload['message'] : '';
      const m = /turn=(\d+)\/\d+/.exec(msg);
      if (m?.[1]) {
        const turnNum = Number(m[1]);
        lastLogTurn = turnNum;
        if (!seenTurns.has(turnNum)) {
          seenTurns.add(turnNum);
          steps.push({ id: `turn:${turnNum}`, label: `Turn ${turnNum}`, status: 'done', kind: 'turn' });
        }
      }
    }
  }

  const recentSteps = steps.slice(-6);
  if (active.length > 0) {
    return {
      phase: 'tool',
      tool: active[active.length - 1] ?? null,
      activeTools: active.length,
      turn: null,
      completedTools,
      recentSteps,
    };
  }
  return {
    phase: 'thinking',
    tool: null,
    activeTools: 0,
    turn: lastLogTurn !== null ? lastLogTurn + 1 : 1,
    completedTools,
    recentSteps,
  };
}

export function formatWorkingProgressDetail(
  lang: 'zh' | 'en',
  progress: ToolProgressInfo | null,
  fallback: string,
  actorLabel?: string,
): string {
  if (!progress) return fallback;
  const actor = actorLabel?.trim() || '';
  if (progress.phase === 'tool' && progress.tool === 'consult_ops_assistant' && !actor) {
    return lang === 'zh'
      ? '运维管家正在核查集群状态与处理请求…'
      : 'Ops Specialist is inspecting the cluster and preparing a response…';
  }
  if (progress.phase === 'tool' && progress.tool) {
    const parallelSuffix = progress.activeTools > 1
      ? (lang === 'zh' ? `（并发 ${progress.activeTools} 个工具调用）` : ` (${progress.activeTools} parallel tool calls)`)
      : '';
    if (actor) {
      return lang === 'zh'
        ? `${actor}正在调用工具 ${progress.tool}${parallelSuffix}…`
        : `${actor} is calling tool ${progress.tool}${parallelSuffix}…`;
    }
    return lang === 'zh'
      ? `正在调用工具 ${progress.tool}${parallelSuffix}…`
      : `Calling tool ${progress.tool}${parallelSuffix}…`;
  }
  if (progress.phase === 'thinking' && progress.turn !== null) {
    if (actor) {
      return lang === 'zh'
        ? `${actor}正在推理分析（第 ${progress.turn} 轮）…`
        : `${actor} is reasoning (turn ${progress.turn})…`;
    }
    return lang === 'zh'
      ? `模型正在推理与规划（第 ${progress.turn} 轮）…`
      : `Model reasoning and planning (turn ${progress.turn})…`;
  }
  return fallback;
}
