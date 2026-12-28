export function shouldReturnProbeBody(parsed: unknown, status: number): boolean {
  return Boolean(
    status >= 400 &&
      parsed !== null &&
      typeof parsed === 'object' &&
      typeof (parsed as { ok?: unknown }).ok === 'boolean',
  );
}

export function buildApiError(parsed: unknown, status: number): Error {
  const body = (parsed ?? {}) as {
    error?: string | { message?: string; code?: string; references?: string[]; runIds?: string[]; issues?: unknown[] };
    issues?: unknown[];
    references?: string[];
    runIds?: string[];
  };
  const errObj = typeof body.error === 'object' && body.error !== null ? body.error : undefined;
  const errStr = typeof body.error === 'string' ? body.error : '';
  const rawIssues = Array.isArray(errObj?.issues) ? errObj.issues : Array.isArray(body.issues) ? body.issues : [];
  const issueParts = rawIssues.slice(0, 8).map((item) => {
    if (typeof item === 'string') return item;
    if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      const code = typeof rec['code'] === 'string' ? rec['code'] : '';
      const msg = typeof rec['message'] === 'string' ? rec['message'] : '';
      return code && msg ? `${code}: ${msg}` : code || msg;
    }
    return String(item ?? '');
  }).filter(Boolean);
  const detail = issueParts.join(' | ');
  const base = errObj?.message || errStr || detail || `Request failed (${status})`;
  const message = detail && !base.includes(detail) && base !== detail ? `${base} — ${detail}` : base;
  const err = new Error(message) as Error & {
    code?: string;
    references?: string[];
    runIds?: string[];
    status?: number;
    chatThreadId?: string;
  };
  if (errObj?.code) err.code = errObj.code;
  const chatThreadId = errObj ? (errObj as Record<string, unknown>)['chatThreadId'] : undefined;
  if (typeof chatThreadId === 'string' && chatThreadId) err.chatThreadId = chatThreadId;
  const refs = Array.isArray(errObj?.references) ? errObj.references : Array.isArray(body.references) ? body.references : undefined;
  if (Array.isArray(refs)) err.references = refs;
  const rids = Array.isArray(errObj?.runIds) ? errObj.runIds : Array.isArray(body.runIds) ? body.runIds : undefined;
  if (Array.isArray(rids)) err.runIds = rids;
  err.status = status;
  return err;
}
