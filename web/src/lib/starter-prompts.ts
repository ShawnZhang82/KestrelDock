export interface StarterPromptItem {
  id: string;
  badge: string;
  title: string;
  prompt: string;
}

export function getStarterPrompts(params: {
  lang: 'zh' | 'en';
  mode: 'agent' | 'team';
  agentId?: string | null;
}): StarterPromptItem[] {
  const zh = params.lang === 'zh';
  if (params.mode === 'team') {
    return zh
      ? [
          {
            id: 'group-review',
            badge: '方案评审',
            title: '多角色架构与风险评审',
            prompt: '请各位从架构设计、实现复杂度与潜在风险三个角度，评审下面这个方案并给出可执行结论：\n',
          },
          {
            id: 'group-deliver',
            badge: '分工交付',
            title: '需求拆解 → 实现 → 验收',
            prompt: '请先拆解里程碑与验收标准，再分工实现并做一次交叉检查，目标需求如下：\n',
          },
          {
            id: 'group-incident',
            badge: '联合排障',
            title: '故障定位与止损建议',
            prompt: '请协助排查以下异常现象，先给出最可能的根因假设与验证命令，再给出低风险修复方案：\n',
          },
        ]
      : [
          {
            id: 'group-review',
            badge: 'Review',
            title: 'Multi-angle design & risk review',
            prompt: 'Review the following plan from architecture, implementation cost, and operational risk perspectives and propose an actionable conclusion:\n',
          },
          {
            id: 'group-deliver',
            badge: 'Deliver',
            title: 'Spec -> build -> cross-check',
            prompt: 'Break this goal into milestones with verification criteria, divide the work, and cross-check the result:\n',
          },
          {
            id: 'group-incident',
            badge: 'Triage',
            title: 'Joint root-cause & mitigation',
            prompt: 'Help diagnose the issue below: start with top hypotheses and safe diagnostic commands, then propose a low-risk fix:\n',
          },
        ];
  }

  if (params.agentId === 'ops-assistant') {
    return zh
      ? [
          {
            id: 'ops-fleet-health',
            badge: '巡检',
            title: '全网在线节点健康巡检',
            prompt: '请检查当前所有在线节点的连通性、CPU/内存/磁盘占用与近期异常事件，并按风险高低汇总。',
          },
          {
            id: 'ops-disk-logs',
            badge: '排障',
            title: '磁盘占用与近期报错排查',
            prompt: '请排查当前主机或指定节点的磁盘占用大户与最近错误日志，给出只读诊断结果与清理建议。',
          },
          {
            id: 'ops-service-check',
            badge: '核查',
            title: 'Hub 与关键服务运行复核',
            prompt: '请核查 Hub 与各执行节点的版本一致性、最近任务失败率及是否存在积压任务。',
          },
        ]
      : [
          {
            id: 'ops-fleet-health',
            badge: 'Health',
            title: 'Inspect all online fleet nodes',
            prompt: 'Check connectivity, CPU/memory/disk usage, and recent warnings across all online nodes, sorted by risk.',
          },
          {
            id: 'ops-disk-logs',
            badge: 'Triage',
            title: 'Audit disk usage & recent error logs',
            prompt: 'Inspect top disk consumers and recent error logs on the target node (read-only first) and recommend safe cleanup.',
          },
          {
            id: 'ops-service-check',
            badge: 'Verify',
            title: 'Verify Hub & worker service health',
            prompt: 'Verify Hub and worker version parity, recent task failure rates, and any stuck or queued jobs.',
          },
        ];
  }

  if (!params.agentId || params.agentId === 'general-assistant') {
    return zh
      ? [
          {
            id: 'gen-plan',
            badge: '规划',
            title: '拆解目标与执行清单',
            prompt: '请帮我把下面这个目标拆成清晰的阶段步骤、关键风险与最小可验证产出：\n',
          },
          {
            id: 'gen-code-doc',
            badge: '分析',
            title: '结合项目目录梳理架构或代码',
            prompt: '请先梳理当前挂载项目（可用下方 # 选择项目）的核心目录结构与关键入口，再帮我定位改进点：',
          },
          {
            id: 'gen-deliverable',
            badge: '交付',
            title: '起草结构化报告或交互页面',
            prompt: '请帮我生成一份结构清晰、可直接审阅的交付文档（Markdown 或单页 HTML），主题如下：\n',
          },
        ]
      : [
          {
            id: 'gen-plan',
            badge: 'Plan',
            title: 'Break down a goal into milestones',
            prompt: 'Break the goal below into clear phases, key risks, and the smallest verifiable deliverable:\n',
          },
          {
            id: 'gen-code-doc',
            badge: 'Analyze',
            title: 'Explore an attached # project',
            prompt: 'Summarize the core architecture and entry points of the attached # project, then suggest high-impact improvements:',
          },
          {
            id: 'gen-deliverable',
            badge: 'Deliver',
            title: 'Draft a structured report or HTML page',
            prompt: 'Produce a clean, review-ready deliverable (Markdown report or standalone HTML page) for the topic below:\n',
          },
        ];
  }

  return zh
    ? [
        {
          id: 'custom-intro',
          badge: '开场',
          title: '确认助手专长与推荐用法',
          prompt: '请简明介绍你当前擅长的任务类型、可用工具边界，以及向你提问时提供哪些信息效果最好。',
        },
        {
          id: 'custom-task',
          badge: '执行',
          title: '下发一项带验收标准的任务',
          prompt: '请按「先给思路 → 再产出结果 → 最后自检要点」的方式完成以下任务：\n',
        },
        {
          id: 'custom-project',
          badge: '项目',
          title: '挂载项目并开展定向评审',
          prompt: '请基于我挂载的 # 项目目录，先只读检查关键文件再给出针对性建议：\n',
        },
      ]
    : [
        {
          id: 'custom-intro',
          badge: 'Intro',
          title: 'Check capabilities & best prompts',
          prompt: 'Briefly summarize what tasks you specialize in, your tool boundaries, and what context helps you deliver the best results.',
        },
        {
          id: 'custom-task',
          badge: 'Task',
          title: 'Run a task with clear acceptance criteria',
          prompt: 'Complete the task below in three steps (plan -> deliverable -> self-check):\n',
        },
        {
          id: 'custom-project',
          badge: 'Project',
          title: 'Attach a # project for targeted review',
          prompt: 'Inspect the key files in the attached # project (read-only first) and share focused recommendations:\n',
        },
      ];
}
