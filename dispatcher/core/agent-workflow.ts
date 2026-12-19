import { z } from 'zod';
import { AgentRoutingRequirementsSchema } from './agent-routing.js';
import { validateNodeCapabilityRequirementSetV1, type NodeCapabilityRequirementSetV1 } from './node-capability-requirements.js';

const CapabilityRequirementSetSchema = z.custom<NodeCapabilityRequirementSetV1>(validateNodeCapabilityRequirementSetV1, {
  message: 'Capability requirements failed schema validation',
});

const NODE_ID_RE = /^[a-z][a-z0-9_-]{0,47}$/;
const AGENT_ID_RE = /^(?:[a-z][a-z0-9_-]{0,47}|(?:builtin|role):[a-z][a-z0-9_-]{0,47}\/[a-z][a-z0-9_-]{0,47})$/;
const MAX_NODE_INPUT_BYTES = 32 * 1024;

const WorkflowInputsSchema = z.object({
  workspace: z.string().max(2048).optional(),
  base_revision: z.string().max(128).optional(),
  paths: z.array(z.string().max(2048)).max(128).optional(),
  tool: z.string().max(128).optional(),
  tool_args: z.record(z.string(), z.unknown()).optional(),
  extra: z.record(z.string(), z.unknown()).optional(),
}).strict();

const WorkflowNodeSchema = z.object({
  id: z.string().regex(NODE_ID_RE),
  task: z.string().trim().min(1).max(10_000),
  agent_id: z.string().regex(AGENT_ID_RE).optional(),
  agent_requirements: AgentRoutingRequirementsSchema.optional(),
  capability_requirements: CapabilityRequirementSetSchema.optional(),
  inputs: WorkflowInputsSchema.optional(),
  depends_on: z.array(z.string().regex(NODE_ID_RE)).max(32).default([]),
  timeout_seconds: z.number().int().min(1).max(7200).optional(),
  description: z.string().max(256).optional(),
}).strict().superRefine((node, ctx) => {
  if ((node.agent_id === undefined) === (node.agent_requirements === undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Each node must specify exactly one of agent_id or agent_requirements' });
  }
  if (new Set(node.depends_on).size !== node.depends_on.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'depends_on must not contain duplicate node IDs' });
  }
  if (node.inputs && Buffer.byteLength(JSON.stringify(node.inputs), 'utf8') > MAX_NODE_INPUT_BYTES) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Node inputs exceed the 32 KiB limit' });
  }
  if (node.inputs?.extra && Object.prototype.hasOwnProperty.call(node.inputs.extra, 'kestreldock_workflow')) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'inputs.extra.kestreldock_workflow is reserved for trusted workflow handoff' });
  }
});

export const AgentWorkflowSpecSchema = z.object({
  version: z.literal(1).default(1),
  name: z.string().trim().min(1).max(128).optional(),
  max_parallel: z.number().int().min(1).max(8).default(2),
  failure_policy: z.enum(['stop', 'continue']).default('stop'),
  capability_requirements: CapabilityRequirementSetSchema.optional(),
  nodes: z.array(WorkflowNodeSchema).min(1).max(32),
}).strict();

export type AgentWorkflowSpec = z.infer<typeof AgentWorkflowSpecSchema>;
export type AgentWorkflowNodeSpec = AgentWorkflowSpec['nodes'][number];
export type AgentWorkflowNodeStatus = 'pending' | 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'blocked';

export interface AgentWorkflowNodeResult {
  nodeId: string;
  status: AgentWorkflowNodeStatus;
  runId: string | null;
  summary: string | null;
  errorCode: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface AgentWorkflowExecutionResult {
  version: 1;
  nodes: Record<string, AgentWorkflowNodeResult>;
  cancelRequested: boolean;
}

export function validateAgentWorkflowGraph(spec: AgentWorkflowSpec): string[] {
  const nodeIds = new Set<string>();
  for (const node of spec.nodes) {
    if (nodeIds.has(node.id)) throw new Error(`Duplicate workflow node ID '${node.id}'`);
    nodeIds.add(node.id);
  }
  let edgeCount = 0;
  const indegree = new Map<string, number>(spec.nodes.map((node) => [node.id, 0]));
  const outgoing = new Map<string, string[]>(spec.nodes.map((node) => [node.id, []]));
  for (const node of spec.nodes) {
    edgeCount += node.depends_on.length;
    for (const dependency of node.depends_on) {
      if (!nodeIds.has(dependency)) throw new Error(`Workflow node '${node.id}' depends on unknown node '${dependency}'`);
      if (dependency === node.id) throw new Error(`Workflow node '${node.id}' cannot depend on itself`);
      outgoing.get(dependency)?.push(node.id);
      indegree.set(node.id, (indegree.get(node.id) ?? 0) + 1);
    }
  }
  if (edgeCount > 128) throw new Error('Agent workflow cannot exceed 128 dependency edges');
  const ready = Array.from(indegree.entries()).filter(([, degree]) => degree === 0).map(([id]) => id).sort();
  const order: string[] = [];
  while (ready.length > 0) {
    const id = ready.shift();
    if (!id) continue;
    order.push(id);
    for (const child of outgoing.get(id) ?? []) {
      const next = (indegree.get(child) ?? 1) - 1;
      indegree.set(child, next);
      if (next === 0) {
        ready.push(child);
        ready.sort();
      }
    }
  }
  if (order.length !== spec.nodes.length) throw new Error('Agent workflow dependency graph contains a cycle');
  return order;
}

export function initialAgentWorkflowResult(spec: AgentWorkflowSpec): AgentWorkflowExecutionResult {
  return {
    version: 1,
    cancelRequested: false,
    nodes: Object.fromEntries(spec.nodes.map((node) => [node.id, {
      nodeId: node.id,
      status: 'pending' as const,
      runId: null,
      summary: null,
      errorCode: null,
      startedAt: null,
      finishedAt: null,
    }])),
  };
}

export function parseAgentWorkflowResult(value: string | null): AgentWorkflowExecutionResult | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as AgentWorkflowExecutionResult;
    if (parsed.version !== 1 || !parsed.nodes || typeof parsed.nodes !== 'object' || Array.isArray(parsed.nodes)) return null;
    return parsed;
  } catch {
    return null;
  }
}
