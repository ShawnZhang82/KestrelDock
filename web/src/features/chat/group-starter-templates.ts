import type { AgentSummary } from '../../lib/api';
import { defaultGroupMemberLabel } from '../../lib/domain-normalizers';
import type { GroupResponsePolicyValue } from './group-chat-model';

export interface GroupStarterMemberSpec {
  /** Preferred agent IDs in priority order; first available match wins. */
  preferredAgentIds: readonly string[];
  labelZh: string;
  labelEn: string;
  responsibilityZh: string;
  responsibilityEn: string;
  isCoordinator?: boolean;
}

export interface GroupStarterTemplate {
  id: string;
  icon: string;
  titleZh: string;
  titleEn: string;
  summaryZh: string;
  summaryEn: string;
  groupNameZh: string;
  groupNameEn: string;
  policy: GroupResponsePolicyValue;
  sharedInstructionsZh: string;
  sharedInstructionsEn: string;
  members: readonly GroupStarterMemberSpec[];
}

export interface ResolvedStarterMember {
  memberKey: string;
  agentId: string;
  roleId: string;
  label: string;
  responsibility: string;
  isCoordinator: boolean;
}

export const GROUP_STARTER_TEMPLATES: readonly GroupStarterTemplate[] = Object.freeze([
  {
    id: 'code-review-delivery',
    icon: '💻',
    titleZh: '代码评审与修改组',
    titleEn: 'Code Review & Patch Squad',
    summaryZh: '编程助手主持 + 审查与补丁子代理协同',
    summaryEn: 'Coding assistant lead + reviewer & patcher subagents',
    groupNameZh: '代码评审与修改组',
    groupNameEn: 'Code Review & Patch Squad',
    policy: 'smart_host',
    sharedInstructionsZh: '先由只读成员查证代码上下文与风险边界，再由修改成员给出最小变更方案与验证命令，严禁未核查源码直接臆测。',
    sharedInstructionsEn: 'Verify source context and security boundaries read-only first, then propose minimal verified edits with exact test commands.',
    members: [
      {
        preferredAgentIds: ['coding-assistant', 'general-assistant', 'builtin:coding/scout'],
        labelZh: '编程助手',
        labelEn: 'Coding Lead',
        responsibilityZh: '需求拆解、上下文梳理与最终结论汇总',
        responsibilityEn: 'Scope triage, codebase mapping, and final synthesis',
        isCoordinator: true,
      },
      {
        preferredAgentIds: ['builtin:coding/reviewer', 'builtin:coding/scout', 'general-assistant'],
        labelZh: '代码审查员',
        labelEn: 'Reviewer',
        responsibilityZh: '安全边界、状态机并发与回归风险审查',
        responsibilityEn: 'Security boundary, concurrency, and regression review',
      },
      {
        preferredAgentIds: ['builtin:coding/patcher', 'builtin:coding/debugger', 'general-assistant'],
        labelZh: '工程实现员',
        labelEn: 'Implementer',
        responsibilityZh: '最小改动实现与回归测试建议',
        responsibilityEn: 'Minimal patch design and regression test plan',
      },
    ],
  },
  {
    id: 'deep-plan-deliverable',
    icon: '📊',
    titleZh: '深度方案与交付组',
    titleEn: 'Research & Deliverable Team',
    summaryZh: '通用助手统筹 + 文档助手成稿 + 质量把关',
    summaryEn: 'General lead + Office doc authoring + research verification',
    groupNameZh: '深度方案与交付组',
    groupNameEn: 'Research & Deliverable Team',
    policy: 'smart_host',
    sharedInstructionsZh: '结论先行、证据可溯源；调研阶段核验关键数据口径，最终由文档助手输出结构化 Markdown 或 Word/Excel/PPT 交付件。',
    sharedInstructionsEn: 'Lead with executive conclusions and verifiable evidence; turn validated findings into clean Markdown or Office deliverables.',
    members: [
      {
        preferredAgentIds: ['general-assistant', 'builtin:general/researcher'],
        labelZh: '方案统筹',
        labelEn: 'Coordinator',
        responsibilityZh: '拆解目标、组织调研与把控交付标准',
        responsibilityEn: 'Goal breakdown, research framing, and quality bar',
        isCoordinator: true,
      },
      {
        preferredAgentIds: ['office-assistant', 'builtin:office/doc_assistant', 'builtin:office/sheet_analyst'],
        labelZh: '文档与数据助手',
        labelEn: 'Office Specialist',
        responsibilityZh: '结构化写作、表格测算与 .docx/.xlsx/.pptx 交付',
        responsibilityEn: 'Structured writing, spreadsheet modeling, and Office exports',
      },
      {
        preferredAgentIds: ['builtin:research/synthesizer', 'builtin:general/researcher', 'coding-assistant'],
        labelZh: '深度研报员',
        labelEn: 'Synthesizer',
        responsibilityZh: '交叉对比方案利弊、标注假设与不确定性',
        responsibilityEn: 'Cross-check options, assumptions, and open risks',
      },
    ],
  },
  {
    id: 'fleet-ops-triage',
    icon: '🛡',
    titleZh: '跨节点排障与运维组',
    titleEn: 'Fleet Ops & Triage Squad',
    summaryZh: '运维管家主持 + 排障分析 + 变更复核',
    summaryEn: 'Ops assistant lead + root-cause debug + change review',
    groupNameZh: '跨节点排障与运维组',
    groupNameEn: 'Fleet Ops & Triage Squad',
    policy: 'smart_host',
    sharedInstructionsZh: '严格遵循只读巡检先行原则：先收集节点状态、日志与指标证据，再给出分级止损和受控维护建议，未经明确批准不执行破坏性变更。',
    sharedInstructionsEn: 'Read-only diagnostics first: gather node health, logs, and metrics before proposing controlled remediation; never execute destructive changes unapproved.',
    members: [
      {
        preferredAgentIds: ['ops-assistant', 'builtin:ops/operator', 'general-assistant'],
        labelZh: '运维管家',
        labelEn: 'Ops Lead',
        responsibilityZh: '多节点巡检、运维工作流与受控变更协调',
        responsibilityEn: 'Fleet health checks, ops workflows, and controlled remediation',
        isCoordinator: true,
      },
      {
        preferredAgentIds: ['coding-assistant', 'builtin:coding/debugger', 'builtin:coding/scout'],
        labelZh: '排障分析员',
        labelEn: 'Debugger',
        responsibilityZh: '日志与配置根因定位、复现路径分析',
        responsibilityEn: 'Log/config root-cause analysis and reproduction steps',
      },
      {
        preferredAgentIds: ['general-assistant', 'office-assistant'],
        labelZh: '复盘记录员',
        labelEn: 'Postmortem Scribe',
        responsibilityZh: '汇总故障时间线、止损清单与事后改进项',
        responsibilityEn: 'Summarize incident timeline, mitigation steps, and follow-ups',
      },
    ],
  },
]);

export function resolveStarterGroupMembers(
  template: GroupStarterTemplate,
  availableAgents: readonly AgentSummary[],
  zh: boolean,
): ResolvedStarterMember[] {
  if (availableAgents.length === 0) return [];
  const byId = new Map(availableAgents.map((a) => [a.id, a]));
  const pickedAgentIds = new Set<string>();
  const usedLabels = new Set<string>();
  const out: ResolvedStarterMember[] = [];
  const stamp = Date.now().toString(36);

  const uniqueLabel = (base: string): string => {
    const clean = base.trim() || (zh ? '成员' : 'Member');
    let candidate = clean;
    let n = 2;
    while (usedLabels.has(candidate)) {
      candidate = `${clean}${n++}`;
    }
    usedLabels.add(candidate);
    return candidate;
  };

  for (let i = 0; i < template.members.length; i++) {
    const spec = template.members[i]!;
    let matched: AgentSummary | undefined;
    for (const id of spec.preferredAgentIds) {
      const candidate = byId.get(id);
      if (candidate && !pickedAgentIds.has(candidate.id)) {
        matched = candidate;
        break;
      }
    }
    if (!matched) {
      matched = availableAgents.find((a) => !pickedAgentIds.has(a.id));
    }
    if (!matched) continue;
    pickedAgentIds.add(matched.id);
    out.push({
      memberKey: `gm_${stamp}_${i}`,
      agentId: matched.id,
      roleId: matched.role || 'general/researcher',
      label: uniqueLabel(zh ? spec.labelZh : spec.labelEn),
      responsibility: zh ? spec.responsibilityZh : spec.responsibilityEn,
      isCoordinator: Boolean(spec.isCoordinator),
    });
  }

  // Ensure at least 2 members if possible
  if (out.length < 2 && availableAgents.length > 0) {
    const fallback = availableAgents.find((a) => !pickedAgentIds.has(a.id)) ?? availableAgents[0]!;
    out.push({
      memberKey: `gm_${stamp}_fb`,
      agentId: fallback.id,
      roleId: fallback.role || 'general/researcher',
      label: uniqueLabel(defaultGroupMemberLabel(fallback, zh)),
      responsibility: zh ? '协同补充与交叉检查' : 'Support & cross-check',
      isCoordinator: out.length === 0,
    });
  }

  if (out.length > 0 && !out.some((m) => m.isCoordinator)) {
    out[0] = { ...out[0]!, isCoordinator: true };
  }
  return out;
}
