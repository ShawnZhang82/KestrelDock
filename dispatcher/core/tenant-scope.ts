import type { TaskAuditContext } from './types.js';

const TENANT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
const PRIVILEGED_PRINCIPALS = new Set(['master', 'explicit']);

export function isValidTenantId(value: unknown): value is string {
  return typeof value === 'string' && TENANT_ID_PATTERN.test(value);
}

/**
 * Legacy OAuth tasks did not persist a tenant_id. Derive their original
 * single-client isolation boundary deterministically instead of making them
 * globally accessible during migration.
 */
export function deriveTenantIdFromPrincipal(principalId: string | null | undefined): string | null {
  if (!principalId || PRIVILEGED_PRINCIPALS.has(principalId)) return null;
  return 'tenant:' + principalId;
}

export function getAuditTenantId(context: Partial<TaskAuditContext> | null | undefined): string | null {
  if (!context) return null;
  if (context.tenantId === null) return null;
  if (isValidTenantId(context.tenantId)) return context.tenantId;
  return deriveTenantIdFromPrincipal(context.initiatorId);
}

export function isPrivilegedArtifactPrincipal(context: Partial<TaskAuditContext> | null | undefined): boolean {
  if (!context) return true;
  if (
    context.tenantId === null &&
    (context.platformOperator === true || !context.initiatorId || PRIVILEGED_PRINCIPALS.has(context.initiatorId))
  ) {
    return true;
  }
  return false;
}

/** Return undefined for platform-wide principals, otherwise the authenticated tenant. */
export function getTenantFilterForPrincipal(
  context: Partial<TaskAuditContext> | null | undefined,
  options?: { enforceTenantIsolation?: boolean },
): string | undefined {
  if (isPrivilegedArtifactPrincipal(context)) return undefined;
  const tenantId = getAuditTenantId(context);
  if (!tenantId) {
    if (options?.enforceTenantIsolation === false) return undefined;
    throw new Error('tenant_scope_unavailable');
  }
  return tenantId;
}

/**
 * Enforce task ownership at artifact-link issuance/read time. A possession
 * download link may be shared after issuance, but one tenant cannot mint a
 * link for another tenant's registered Run.
 */
export function assertArtifactTenantAccess(
  owner: Partial<TaskAuditContext> | null | undefined,
  caller: Partial<TaskAuditContext> | null | undefined,
): void {
  if (isPrivilegedArtifactPrincipal(caller)) return;

  const callerTenantId = getAuditTenantId(caller);
  const ownerTenantId = getAuditTenantId(owner);
  if (!callerTenantId || !ownerTenantId || callerTenantId !== ownerTenantId) {
    throw new Error('artifact_tenant_access_denied');
  }
}
