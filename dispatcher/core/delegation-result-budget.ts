const ARCHIVED_PREFIX = '[Archived tool output |';

function capText(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  return value.length > maxChars ? `${value.slice(0, Math.max(0, maxChars - 3))}...` : value;
}

export function summarizeDelegationResultForTool(
  resultPayload: Record<string, unknown>,
  opts: { maxSummaryChars?: number; maxPreviewChars?: number } = {},
): Record<string, unknown> {
  const maxSummaryChars = Math.max(100, Math.min(2000, opts.maxSummaryChars ?? 1500));
  const maxPreviewChars = Math.max(100, Math.min(2000, opts.maxPreviewChars ?? 1200));

  if (resultPayload['decision'] === 'proposed') {
    const rawProposalId = resultPayload['proposalId'] ?? resultPayload['proposal_id'];
    return {
      ok: resultPayload['ok'] !== false,
      decision: 'proposed',
      ...(typeof rawProposalId === 'string' && rawProposalId ? { proposal_id: rawProposalId } : {}),
      status: 'awaiting_user_confirmation',
      message: capText(
        resultPayload['message'] ??
          'Subagent execution proposal presented to the user. Briefly explain your proposal and stop calling tools; do not retry delegate_subtask for this plan.',
        500,
      ),
    };
  }

  const summary = capText(resultPayload['summary'], maxSummaryChars);
  const rawResult = resultPayload['result'] && typeof resultPayload['result'] === 'object' && !Array.isArray(resultPayload['result'])
    ? (resultPayload['result'] as Record<string, unknown>)
    : null;
  const runId = typeof resultPayload['runId'] === 'string' && resultPayload['runId']
    ? resultPayload['runId']
    : typeof resultPayload['run_id'] === 'string' && resultPayload['run_id']
      ? resultPayload['run_id']
      : '';

  const out: Record<string, unknown> = {
    ok: resultPayload['ok'] === true,
    decision: typeof resultPayload['decision'] === 'string' ? resultPayload['decision'] : 'approved',
    ...(runId ? { run_id: runId } : {}),
    ...(typeof resultPayload['status'] === 'string' ? { status: resultPayload['status'] } : {}),
    ...(summary ? { summary } : {}),
  };

  const rawFindings = rawResult && Array.isArray(rawResult['findings']) ? rawResult['findings'] : null;
  let hasPreview = false;
  if (rawFindings && rawFindings.length > 0) {
    const compactFindings: Array<Record<string, unknown>> = [];
    for (const f of rawFindings.slice(0, 8)) {
      if (!f || typeof f !== 'object' || Array.isArray(f)) continue;
      const fr = f as Record<string, unknown>;
      compactFindings.push({
        ...(typeof fr['severity'] === 'string' ? { severity: fr['severity'] } : {}),
        path: capText(fr['path'], 200),
        ...(typeof fr['line_start'] === 'number' ? { line_start: fr['line_start'] } : {}),
        title: capText(fr['title'], 160),
        recommendation: capText(fr['recommendation'], 240),
      });
    }
    if (compactFindings.length > 0) {
      out['findings'] = compactFindings;
      out['total_findings_count'] = rawFindings.length;
    }
    hasPreview = compactFindings.length === 0 && Boolean(rawResult);
  } else if (rawResult) {
    const rawJson = JSON.stringify(rawResult);
    if (rawJson && rawJson.length > 2) {
      out['result_preview'] = capText(rawJson, maxPreviewChars);
      hasPreview = true;
    }
  }
  out['result_truncated'] = hasPreview || Boolean(rawResult) || summary.length >= maxSummaryChars;
  const instRaw = resultPayload['instanceId'] ?? resultPayload['instance_id'];
  if (typeof instRaw === 'string' && instRaw) out['instance_id'] = instRaw;
  if (runId) {
    out['report_ref'] = { run_id: runId, endpoint: `/api/tasks/${encodeURIComponent(runId)}` };
  }
  if (typeof resultPayload['errorCode'] === 'string' && resultPayload['errorCode']) {
    out['error_code'] = capText(resultPayload['errorCode'], 120);
  }
  if (typeof resultPayload['errorMessage'] === 'string' && resultPayload['errorMessage']) {
    out['error_message'] = capText(resultPayload['errorMessage'], 500);
  }

  if (JSON.stringify(out).length > 6000) {
    delete out['result_preview'];
    const f = out['findings'];
    if (Array.isArray(f)) out['findings'] = f.slice(0, 4);
    if (JSON.stringify(out).length > 6000) out['findings'] = [];
    if (JSON.stringify(out).length > 6000) out['summary'] = capText(out['summary'], 400);
  }
  return out;
}

export function foldStaleToolMessages<
  T extends { role: string; content?: unknown; name?: string; tool_call_id?: string },
>(
  messages: readonly T[],
  opts: { keepRecent?: number; minFoldChars?: number; triggerChars?: number } = {},
): { messages: T[]; foldedCount: number; savedChars: number } {
  const keepRecent = Math.max(1, Math.floor(opts.keepRecent ?? 6));
  const minFoldChars = Math.max(200, Math.floor(opts.minFoldChars ?? 1200));
  const triggerChars = Math.max(0, Math.floor(opts.triggerChars ?? 12000));

  const toolIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === 'tool') toolIndices.push(i);
  }
  const protectedStart = toolIndices.length > keepRecent ? toolIndices[toolIndices.length - keepRecent]! : messages.length;

  const candidateIndices: number[] = [];
  let excessTotal = 0;
  for (let i = 0; i < protectedStart; i++) {
    const m = messages[i]!;
    if (m.role !== 'tool' || typeof m.content !== 'string') continue;
    if (m.content.length <= minFoldChars || m.content.startsWith(ARCHIVED_PREFIX)) continue;
    candidateIndices.push(i);
    excessTotal += m.content.length - minFoldChars;
  }

  if (candidateIndices.length === 0 || excessTotal < triggerChars) {
    return { messages: messages as T[], foldedCount: 0, savedChars: 0 };
  }

  const foldSet = new Set(candidateIndices);
  let savedChars = 0;
  let foldedCount = 0;
  const next = messages.map((m, idx) => {
    if (!foldSet.has(idx) || typeof m.content !== 'string') return m;
    const origLen = m.content.length;
    const preview = m.content.slice(0, 160).replace(/\s+/g, ' ');
    const stub = `${ARCHIVED_PREFIX} tool=${m.name ?? 'tool'} | chars=${origLen} | preview=${preview}]`;
    savedChars += origLen - stub.length;
    foldedCount += 1;
    return { ...m, content: stub };
  });

  return { messages: next, foldedCount, savedChars };
}
