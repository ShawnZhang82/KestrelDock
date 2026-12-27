export function buildApiError(parsed: unknown, status: number): Error {
  const body = (parsed ?? {}) as {
    error?: string | { message?: string; code?: string; references?: string[]; issues?: unknown[] };
    issues?: unknown[];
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
    status?: number;
  };
  if (errObj?.code) err.code = errObj.code;
  if (Array.isArray(errObj?.references)) err.references = errObj.references;
  err.status = status;
  return err;
}
