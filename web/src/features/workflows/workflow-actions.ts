import type {
  WorkflowCatalogSummary,
  WorkflowDefinitionDoc,
  WorkflowRunSummary,
} from '../../lib/api';

export interface WorkflowValidationIssue {
  path?: string;
  message: string;
  code?: string;
}

export interface WorkflowPublishApi {
  getWorkflowVersions: (workflowId: string) => Promise<unknown>;
  createWorkflowDraft: (workflowId: string, version: string, definition: WorkflowDefinitionDoc) => Promise<unknown>;
  updateWorkflowDraft: (workflowId: string, version: string, definition: WorkflowDefinitionDoc) => Promise<unknown>;
  validateWorkflowVersion: (workflowId: string, version: string) => Promise<unknown>;
  publishWorkflowVersion: (workflowId: string, version: string, allowBreakingUpgrade?: boolean) => Promise<unknown>;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function unwrapWorkflowValidation(res: unknown): { ok: boolean; issues: WorkflowValidationIssue[] } {
  const root = record(res);
  const validation = root['validation'] ? record(root['validation']) : root;
  const rawIssues = Array.isArray(validation['issues']) ? validation['issues'] : [];
  const issues = rawIssues.map((item) => {
    const issue = record(item);
    return {
      ...(typeof issue['path'] === 'string' ? { path: issue['path'] } : {}),
      ...(typeof issue['code'] === 'string' ? { code: issue['code'] } : {}),
      message: typeof issue['message'] === 'string' ? issue['message'] : String(item),
    };
  });
  return { ok: validation['ok'] === true, issues };
}

export function resolveWorkflowRunVersion(wf: WorkflowCatalogSummary | null | undefined): string {
  if (!wf) return '';
  const states = wf.states ?? {};
  if (wf.activeVersion && states[wf.activeVersion] === 'published') return wf.activeVersion;
  const published = Object.keys(states).find((version) => states[version] === 'published');
  return published ?? wf.latestVersion ?? wf.activeVersion ?? '';
}

export function isWorkflowVersionPublished(wf: WorkflowCatalogSummary, version: string): boolean {
  if (wf.states && Object.keys(wf.states).length > 0) return wf.states[version] === 'published';
  return version === wf.activeVersion;
}

export async function saveAndPublishWorkflowDraft(
  api: WorkflowPublishApi,
  workflowId: string,
  version: string,
  doc: WorkflowDefinitionDoc,
  publish = true,
  allowBreakingUpgrade = false,
): Promise<void> {
  const listed = record(await api.getWorkflowVersions(workflowId));
  const versions = Array.isArray(listed['versions']) ? listed['versions'] : [];
  const existing = versions.map(record).find((entry) => entry['version'] === version);
  if (existing && existing['state'] !== 'draft' && existing['state'] !== 'validated') {
    throw new Error(`Version ${workflowId}@${version} already exists in state '${String(existing['state'])}'`);
  }
  if (existing?.['state'] === 'validated') {
    if (publish) await api.publishWorkflowVersion(workflowId, version, allowBreakingUpgrade);
    return;
  }
  if (existing) await api.updateWorkflowDraft(workflowId, version, doc);
  else await api.createWorkflowDraft(workflowId, version, doc);
  if (!publish) return;

  const validation = unwrapWorkflowValidation(await api.validateWorkflowVersion(workflowId, version));
  if (!validation.ok) {
    throw new Error(validation.issues.map((issue) => issue.message).join(' | ') || 'Workflow validation failed');
  }
  await api.publishWorkflowVersion(workflowId, version, allowBreakingUpgrade);
}

export function unwrapBundleInput(text: string): unknown {
  const parsed: unknown = JSON.parse(text);
  const root = record(parsed);
  return root['bundle'] && typeof root['bundle'] === 'object' ? root['bundle'] : parsed;
}

export function resolveWorkflowPinnedVersion(run: WorkflowRunSummary): string {
  return run.pinnedVersion ?? run.workflowVersion ?? 'latest';
}

const NON_TERMINAL_WORKFLOW_RUN_STATUSES = new Set(['queued', 'running', 'awaiting_approval', 'partial']);

export function canDeleteWorkflowRunRecord(status: string | undefined | null): boolean {
  if (!status) return false;
  return !NON_TERMINAL_WORKFLOW_RUN_STATUSES.has(status);
}
