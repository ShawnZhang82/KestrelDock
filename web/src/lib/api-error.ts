export function buildApiError(parsed: unknown, status: number): Error {
  const body = (parsed ?? {}) as {
    error?: string | { message?: string; code?: string; references?: string[] };
    issues?: Array<{ message?: string }>;
  };
  const errObj = typeof body.error === 'object' && body.error !== null ? body.error : undefined;
  const errStr = typeof body.error === 'string' ? body.error : '';
  const issueText = Array.isArray(body.issues)
    ? body.issues.map((i) => i?.message).filter(Boolean).join(' | ')
    : '';
  const err = new Error(errObj?.message || errStr || issueText || `Request failed (${status})`) as Error & {
    code?: string;
    references?: string[];
    status?: number;
  };
  if (errObj?.code) err.code = errObj.code;
  if (Array.isArray(errObj?.references)) err.references = errObj.references;
  err.status = status;
  return err;
}
