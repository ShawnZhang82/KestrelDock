import { redactSensitiveText } from './secret-hygiene.js';
import type { AgentChatMessageRecord, GroupChatMemberRecord } from './state-store.js';

export interface DistilledWorkflowNode {
  id: string;
  kind: 'agent' | 'quality_gate' | 'artifact';
  dependsOn: string[];
  description?: string;
  roleId?: string;
  agentId?: string;
  taskPrompt?: string;
  timeoutSeconds?: number;
  qualityGateValidatorIds?: string[];
  qualityGatePolicy?: Record<string, unknown>;
  artifactName?: string;
}

export interface DistilledWorkflowDraft {
  schemaVersion: 1;
  workflowId: string;
  name: string;
  owner: string;
  description: string;
  tags: string[];
  inputSchema: {
    fields: Record<string, { type: string; required?: boolean; description?: string }>;
  };
  outputSchema: {
    fields: Record<string, { type: string; required?: boolean; description?: string }>;
  };
  permissionRequirements: {
    maxTier: 'read' | 'write' | 'execute';
    allowedTools: string[];
  };
  compatibility: { minKdkVersion: string };
  placement: { scope: 'fleet_portable'; strategy: 'per_stage' };
  maxParallel: number;
  failurePolicy: 'stop';
  nodes: DistilledWorkflowNode[];
  edges: Array<{ from: string; to: string }>;
}

export interface DistillThreadResult {
  workflowId: string;
  draft: DistilledWorkflowDraft;
  extractedStepCount: number;
  sourceKind: 'group_plan' | 'child_runs' | 'single_agent';
}

function sanitizeId(raw: string, fallback: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  if (!cleaned || !/^[a-z]/.test(cleaned)) return fallback;
  return cleaned;
}

function sanitizeWorkflowId(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 64);
  if (cleaned.length >= 3 && cleaned.includes('.')) return cleaned;
  return `custom.${cleaned || 'distilled_flow'}`;
}

/**
 * P55.2: Distill a successful single-agent or multi-agent group chat trajectory
 * into a schema-valid, editable P15 Workflow draft DAG ready for WorkflowStudio.
 */
export function distillThreadToWorkflowDraft(input: {
  threadId: string;
  workflowId?: string;
  name?: string;
  messages: ReadonlyArray<AgentChatMessageRecord>;
  groupMembers?: ReadonlyArray<GroupChatMemberRecord>;
}): DistillThreadResult {
  const messages = input.messages;
  const firstUser = messages.find((m) => m.senderRole === 'user' && m.content.trim());
  const goalTitle = redactSensitiveText((input.name?.trim() || firstUser?.content.trim() || input.threadId).slice(0, 80));
  const workflowId = sanitizeWorkflowId(
    input.workflowId?.trim() || `custom.distilled_${input.threadId.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 32)}`,
  );

  const memberByKey = new Map((input.groupMembers ?? []).map((m) => [m.memberKey, m]));
  const nodes: DistilledWorkflowNode[] = [];
  let sourceKind: DistillThreadResult['sourceKind'] = 'single_agent';

  // 1. Prefer structured group plan assignments when available
  const planMsg = [...messages]
    .reverse()
    .find((m) => Array.isArray((m.metadata as Record<string, unknown>)['plan']) && ((m.metadata as Record<string, unknown>)['plan'] as unknown[]).length > 0);
  const rawPlan = planMsg ? ((planMsg.metadata as Record<string, unknown>)['plan'] as Array<Record<string, unknown>>) : [];

  if (rawPlan.length > 0) {
    sourceKind = 'group_plan';
    const keyToNodeId = new Map<string, string>();
    rawPlan.forEach((item, idx) => {
      const mk = String(item['memberKey'] ?? `m${idx + 1}`);
      const nodeId = sanitizeId(`step_${idx + 1}_${mk}`, `step_${idx + 1}`);
      keyToNodeId.set(mk, nodeId);
    });
    rawPlan.forEach((item, idx) => {
      const mk = String(item['memberKey'] ?? `m${idx + 1}`);
      const nodeId = keyToNodeId.get(mk) ?? `step_${idx + 1}`;
      const member = memberByKey.get(mk);
      const rawDeps = Array.isArray(item['dependsOn']) ? (item['dependsOn'] as unknown[]).map(String) : [];
      const dependsOn = rawDeps.map((d) => keyToNodeId.get(d)).filter((id): id is string => Boolean(id) && id !== nodeId);
      const subTask = redactSensitiveText(String(item['subTask'] ?? '执行分派任务').trim());
      const expected = redactSensitiveText(String(item['expectedDeliverable'] ?? '').trim());
      nodes.push({
        id: nodeId,
        kind: 'agent',
        dependsOn,
        description: member?.label ? `${member.label}: ${subTask.slice(0, 80)}` : subTask.slice(0, 100),
        roleId: member?.roleId || 'general/researcher',
        ...(member?.agentId ? { agentId: member.agentId } : {}),
        taskPrompt: `${subTask}${expected ? `\n交付标准：${expected}` : ''}\n\n用户输入：{{inputs.request}}`,
        timeoutSeconds: 300,
      });
    });
  } else {
    // 2. Fall back to childRuns captured across assistant messages
    const childRuns: Array<{ role: string; summary: string }> = [];
    for (const m of messages) {
      const cr = (m.metadata as Record<string, unknown>)['childRuns'];
      if (!Array.isArray(cr)) continue;
      for (const c of cr as Array<Record<string, unknown>>) {
        const role = typeof c['role'] === 'string' && c['role'].trim() ? c['role'].trim() : '';
        if (role && !childRuns.some((x) => x.role === role)) {
          childRuns.push({ role, summary: typeof c['summary'] === 'string' ? c['summary'] : '' });
        }
      }
    }
    if (childRuns.length > 0) {
      sourceKind = 'child_runs';
      childRuns.slice(0, 8).forEach((c, idx) => {
        const nodeId = sanitizeId(`step_${idx + 1}_${c.role.split('/').pop() ?? 'agent'}`, `step_${idx + 1}`);
        nodes.push({
          id: nodeId,
          kind: 'agent',
          dependsOn: idx > 0 ? [nodes[idx - 1]!.id] : [],
          description: `从子代理轨迹提炼（${c.role}）`,
          roleId: c.role,
          taskPrompt: `围绕输入任务执行 ${c.role} 阶段工作。\n原始目标参考：${goalTitle}\n用户输入：{{inputs.request}}`,
          timeoutSeconds: 300,
        });
      });
    } else {
      // 3. Single-agent thread fallback
      nodes.push({
        id: 'step_1_execute',
        kind: 'agent',
        dependsOn: [],
        description: `从对话 ${input.threadId} 提炼`,
        roleId: 'general/researcher',
        taskPrompt: `任务模板参考：${redactSensitiveText((firstUser?.content ?? goalTitle).slice(0, 600))}\n\n用户输入：{{inputs.request}}`,
        timeoutSeconds: 300,
      });
    }
  }

  const leafIds = nodes
    .filter((n) => !nodes.some((other) => other.dependsOn.includes(n.id)))
    .map((n) => n.id);

  // Append quality gate when verification/rework occurred in trajectory
  const hadVerificationOrRework = messages.some((m) => {
    const meta = m.metadata as Record<string, unknown>;
    return Boolean(meta['deliverableVerification'] || meta['animationVerification'] || meta['stage'] === 'rework');
  });
  let finalDeps = leafIds;
  if (hadVerificationOrRework) {
    nodes.push({
      id: 'quality_check',
      kind: 'quality_gate',
      dependsOn: leafIds,
      description: '确定性交付质量门禁（自动继承自对话验证轨迹）',
      qualityGateValidatorIds: [],
      qualityGatePolicy: { requireNonEmpty: true },
    });
    finalDeps = ['quality_check'];
  }

  // Append artifact stage when files were produced in trajectory
  let artifactFileName = '';
  for (const m of messages) {
    const files = (m.metadata as Record<string, unknown>)['files'];
    if (Array.isArray(files) && files.length > 0) {
      const f0 = files[0] as Record<string, unknown>;
      if (typeof f0['name'] === 'string' && f0['name'].trim()) {
        artifactFileName = f0['name'].trim();
      }
    }
  }
  if (artifactFileName) {
    nodes.push({
      id: 'publish_artifact',
      kind: 'artifact',
      dependsOn: finalDeps,
      description: `归档交付产物：${artifactFileName}`,
      artifactName: artifactFileName,
    });
  }

  const edges: Array<{ from: string; to: string }> = [];
  for (const n of nodes) {
    for (const dep of n.dependsOn) {
      edges.push({ from: dep, to: n.id });
    }
  }

  const needsExecute = nodes.some((n) => n.roleId && /coding|ops|tool_runner/i.test(n.roleId));
  const draft: DistilledWorkflowDraft = {
    schemaVersion: 1,
    workflowId,
    name: goalTitle,
    owner: 'local',
    description: `自动提炼自对话线程 ${input.threadId}（模式：${sourceKind}，共 ${nodes.length} 个阶段）`,
    tags: ['distilled', sourceKind],
    inputSchema: {
      fields: {
        request: { type: 'string', required: true, description: '本次执行的目标需求或输入参数' },
        workspace: { type: 'string', required: false, description: '可选工作区路径' },
      },
    },
    outputSchema: {
      fields: {
        summary: { type: 'string', required: false, description: '最终交付结论' },
      },
    },
    permissionRequirements: {
      maxTier: needsExecute ? 'execute' : 'write',
      allowedTools: needsExecute ? ['fs_read', 'fs_write', 'shell_exec'] : ['fs_read'],
    },
    compatibility: { minKdkVersion: '0.14.0' },
    placement: { scope: 'fleet_portable', strategy: 'per_stage' },
    maxParallel: Math.min(4, Math.max(1, nodes.filter((n) => n.kind === 'agent').length)),
    failurePolicy: 'stop',
    nodes,
    edges,
  };

  return {
    workflowId,
    draft,
    extractedStepCount: nodes.length,
    sourceKind,
  };
}
