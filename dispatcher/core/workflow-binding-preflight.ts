export interface WorkflowBindingPreflightDeps {
  getAgent: (id: string) => { id: string; chat_exposure?: 'assistant' | 'subagent'; effective_enabled: boolean } | undefined;
  getRole: (id: string) => { id: string; enabled: boolean; groupEnabled?: boolean } | undefined;
  hasWorkflowVersion: (workflowId: string, version?: string) => boolean;
}

export interface WorkflowBindingIssue {
  code: string;
  path: string;
  message: string;
}

function checkAgentRef(id: string, path: string, deps: WorkflowBindingPreflightDeps): WorkflowBindingIssue | null {
  const entry = deps.getAgent(id);
  if (!entry) {
    return { code: 'workflow_agent_not_found', path, message: `Referenced Agent '${id}' is not registered or has been removed.` };
  }
  if (!entry.effective_enabled) {
    return { code: 'workflow_agent_disabled', path, message: `Referenced Agent '${id}' is disabled or unavailable.` };
  }
  if (entry.chat_exposure !== 'subagent') {
    return {
      code: 'workflow_agent_not_subagent',
      path,
      message: `Agent '${id}' has chat_exposure '${entry.chat_exposure ?? 'assistant'}' and cannot be bound to Workflow nodes. Bind a Subagent (chat_exposure: 'subagent') or a Role blueprint instead.`,
    };
  }
  return null;
}

function checkRoleRef(id: string, path: string, deps: WorkflowBindingPreflightDeps): WorkflowBindingIssue | null {
  const role = deps.getRole(id);
  if (!role) {
    return { code: 'workflow_role_not_found', path, message: `Referenced Role '${id}' is not registered.` };
  }
  if (!(role.enabled && (role.groupEnabled ?? true))) {
    return { code: 'workflow_role_disabled', path, message: `Referenced Role '${id}' or its group is disabled.` };
  }
  return null;
}

function pushIssue(arr: WorkflowBindingIssue[], issue: WorkflowBindingIssue | null): void {
  if (issue) arr.push(issue);
}

export function collectWorkflowBindingIssues(
  definition: { nodes?: Array<Record<string, unknown>> } | null | undefined,
  deps: WorkflowBindingPreflightDeps,
): WorkflowBindingIssue[] {
  const out: WorkflowBindingIssue[] = [];
  const nodes = Array.isArray(definition?.nodes) ? definition.nodes : [];

  nodes.forEach((node, i) => {
    const kind = typeof node['kind'] === 'string' ? node['kind'] : '';
    if (kind === 'agent') {
      const agentId = typeof node['agentId'] === 'string' ? node['agentId'].trim() : '';
      const roleId = typeof node['roleId'] === 'string' ? node['roleId'].trim() : '';
      if (agentId) pushIssue(out, checkAgentRef(agentId, `nodes.${i}.agentId`, deps));
      else if (roleId) pushIssue(out, checkRoleRef(roleId, `nodes.${i}.roleId`, deps));
    } else if (kind === 'compete') {
      const cc = (node['competeConfig'] && typeof node['competeConfig'] === 'object' ? node['competeConfig'] : {}) as Record<string, unknown>;
      const candidates = Array.isArray(cc['candidates']) ? cc['candidates'] : [];
      candidates.forEach((cRaw, j) => {
        const c = (cRaw && typeof cRaw === 'object' ? cRaw : {}) as Record<string, unknown>;
        const agentId = typeof c['agentId'] === 'string' ? c['agentId'].trim() : '';
        const roleId = typeof c['roleId'] === 'string' ? c['roleId'].trim() : '';
        if (agentId) pushIssue(out, checkAgentRef(agentId, `nodes.${i}.competeConfig.candidates.${j}.agentId`, deps));
        else if (roleId) pushIssue(out, checkRoleRef(roleId, `nodes.${i}.competeConfig.candidates.${j}.roleId`, deps));
      });
      const judgeAgent = typeof cc['judgeAgentId'] === 'string' ? cc['judgeAgentId'].trim() : '';
      const judgeRole = typeof cc['judgeRoleId'] === 'string' ? cc['judgeRoleId'].trim() : '';
      if (judgeAgent) pushIssue(out, checkAgentRef(judgeAgent, `nodes.${i}.competeConfig.judgeAgentId`, deps));
      if (judgeRole) pushIssue(out, checkRoleRef(judgeRole, `nodes.${i}.competeConfig.judgeRoleId`, deps));
    } else if (kind === 'subworkflow') {
      const subId = typeof node['subworkflowId'] === 'string' ? node['subworkflowId'].trim() : '';
      if (subId) {
        const subVer = typeof node['subworkflowVersion'] === 'string' && node['subworkflowVersion'].trim()
          ? node['subworkflowVersion'].trim()
          : undefined;
        if (!deps.hasWorkflowVersion(subId, subVer)) {
          out.push({
            code: 'workflow_subworkflow_not_found',
            path: `nodes.${i}.subworkflowId`,
            message: `Subworkflow '${subId}'${subVer ? `@${subVer}` : ''} does not exist in the workflow catalog.`,
          });
        }
      }
    }
  });

  return out;
}
