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

  if (params.agentId === 'coding-assistant') {
    return zh
      ? [
          {
            id: 'coding-review-diff',
            badge: '评审',
            title: '审查当前项目的近期改动与隐患',
            prompt: '请只读检查当前挂载项目（用下方 # 选择）的近期改动与核心入口，按严重度列出安全边界、状态机和回归风险：',
          },
          {
            id: 'coding-debug-rca',
            badge: '排障',
            title: '定位报错根因并给出最小修复',
            prompt: '请帮我分析下面这个报错或异常现象，先结合源码给出根因假设与复现路径，再给出最小修复方案与验证命令：\n',
          },
          {
            id: 'coding-arch-map',
            badge: '架构',
            title: '快速梳理陌生代码库核心模块',
            prompt: '请阅读我挂载的 # 项目目录，画出核心模块边界、主要数据流，以及新手修改代码时最容易踩坑的地方：',
          },
        ]
      : [
          {
            id: 'coding-review-diff',
            badge: 'Review',
            title: 'Audit recent changes & regression risks',
            prompt: 'Inspect the attached # project (read-only first) and rank boundary validation, concurrency, and regression risks:',
          },
          {
            id: 'coding-debug-rca',
            badge: 'Debug',
            title: 'Trace root cause & minimal fix',
            prompt: 'Diagnose the bug below from source code: state top root-cause hypotheses, minimal fix strategy, and verification commands:\n',
          },
          {
            id: 'coding-arch-map',
            badge: 'Map',
            title: 'Map an unfamiliar codebase quickly',
            prompt: 'Explore the attached # project and summarize its core module boundaries, key data flows, and fragile invariants:',
          },
        ];
  }

  if (params.agentId === 'office-assistant') {
    return zh
      ? [
          {
            id: 'office-docx-brief',
            badge: '文档',
            title: '起草结构化汇报并生成 Word (.docx)',
            prompt: '请帮我整理一份结构清晰、结论先行的项目进展汇报（含关键决策表与下一步行动项），并导出为 .docx 文件，素材如下：\n',
          },
          {
            id: 'office-xlsx-model',
            badge: '表格',
            title: '制作带原生公式的 Excel (.xlsx) 测算表',
            prompt: '请帮我构建一份包含 Summary 汇总页与明细数据页、使用原生 Excel 公式自动计算的 .xlsx 表格，口径与数据如下：\n',
          },
          {
            id: 'office-pptx-deck',
            badge: '演示',
            title: '生成结论式标题的 PPT (.pptx) 汇报稿',
            prompt: '请基于下面内容设计 6–8 页结论式标题的 .pptx 演示文稿（每页精简要点并配演讲备注）：\n',
          },
        ]
      : [
          {
            id: 'office-docx-brief',
            badge: 'Word',
            title: 'Draft an executive brief (.docx)',
            prompt: 'Create an executive-first structured brief with a decision/action table and export it as a .docx file from the notes below:\n',
          },
          {
            id: 'office-xlsx-model',
            badge: 'Excel',
            title: 'Build a formula-driven workbook (.xlsx)',
            prompt: 'Build a multi-sheet .xlsx workbook (Summary + Data tabs) using native Excel formulas based on the figures below:\n',
          },
          {
            id: 'office-pptx-deck',
            badge: 'Slides',
            title: 'Create an action-titled slide deck (.pptx)',
            prompt: 'Design a clean 6-8 slide .pptx presentation with action titles, concise bullets, and speaker notes from the material below:\n',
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
