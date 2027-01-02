import type { OnboardingStatusSnapshot } from '../lib/api';

interface OnboardingChecklistCardProps {
  zh: boolean;
  onboarding: OnboardingStatusSnapshot | null;
  hasThreads: boolean;
  hasProjects: boolean;
  hasToolsOrCustomAgents: boolean;
  collapsed: boolean;
  dismissed: boolean;
  onToggleCollapse: () => void;
  onDismiss: () => void;
  onOpenWizard: () => void;
  onTryFirstPrompt: () => void;
  onOpenAttachProject: () => void;
  onOpenMcpSetup: () => void;
  onStartTour: () => void;
}

export function OnboardingChecklistCard({
  zh,
  onboarding,
  hasThreads,
  hasProjects,
  hasToolsOrCustomAgents,
  collapsed,
  dismissed,
  onToggleCollapse,
  onDismiss,
  onOpenWizard,
  onTryFirstPrompt,
  onOpenAttachProject,
  onOpenMcpSetup,
  onStartTour,
}: OnboardingChecklistCardProps) {
  if (dismissed || !onboarding) return null;

  const items = [
    {
      id: 'model',
      done: onboarding.modelReady,
      title: zh ? '1. 接通大模型' : '1. Connect a Model',
      desc: onboarding.modelReady
        ? (zh ? `当前默认：${onboarding.activeDefaultBackend} :: ${onboarding.activeDefaultModel}` : `Active: ${onboarding.activeDefaultBackend} :: ${onboarding.activeDefaultModel}`)
        : (zh ? '1 分钟填云端 API Key 或一键接入本机 Ollama / oMLX' : '1-minute cloud API key or auto-detected local runtime'),
      actionLabel: onboarding.modelReady ? undefined : (zh ? '⚡ 立即配置' : '⚡ Set up'),
      onAction: onOpenWizard,
    },
    {
      id: 'chat',
      done: onboarding.checklist.hasFirstChat || hasThreads,
      title: zh ? '2. 完成第一次对话' : '2. Send Your First Message',
      desc: zh ? '点击下方任意推荐开场词，体验实时流式回复' : 'Try a starter prompt below to experience live streaming chat',
      actionLabel: (onboarding.checklist.hasFirstChat || hasThreads) ? undefined : (zh ? '填入示例' : 'Try sample'),
      onAction: onTryFirstPrompt,
    },
    {
      id: 'project',
      done: onboarding.checklist.hasProject || hasProjects,
      title: zh ? '3. 挂载一个本地项目（可选）' : '3. Attach a Local Project (Optional)',
      desc: zh ? '关联代码库或文档目录，改动自动生成 Diff 并支持一键回滚' : 'Give assistants scoped folder access with unified diff & rollback',
      actionLabel: (onboarding.checklist.hasProject || hasProjects) ? undefined : (zh ? '+ 关联项目' : '+ Add project'),
      onAction: onOpenAttachProject,
    },
    {
      id: 'tools',
      done: onboarding.checklist.hasMcpOrCustomAgent || hasToolsOrCustomAgents,
      title: zh ? '4. 开启联网搜索或专属助手（可选）' : '4. Enable Web Search or Custom Agent (Optional)',
      desc: zh ? '内置免 Key DuckDuckGo 搜索预设，30 秒让助手联网查资料' : 'Enable the keyless DuckDuckGo MCP preset or customize an agent',
      actionLabel: (onboarding.checklist.hasMcpOrCustomAgent || hasToolsOrCustomAgents) ? undefined : (zh ? '去开启工具' : 'Open MCP'),
      onAction: onOpenMcpSetup,
    },
  ];

  const doneCount = items.filter((i) => i.done).length;
  if (doneCount === items.length) return null;

  return (
    <div class="inline-card onboarding-checklist-card" data-onboarding-checklist>
      <div class="inline-card-head" style={{ alignItems: 'center', gap: '8px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <strong style={{ fontSize: '13px' }}>
            🚀 {zh ? `新手上手清单（已完成 ${doneCount}/${items.length}）` : `Getting Started Checklist (${doneCount}/${items.length})`}
          </strong>
          <div class="onboarding-mini-bar" aria-hidden="true">
            <div class="onboarding-mini-bar-fill" style={{ width: `${Math.round((doneCount / items.length) * 100)}%` }} />
          </div>
        </div>
        <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
          <button type="button" class="pill-btn" style={{ fontSize: '11.5px' }} onClick={onStartTour}>
            🧭 {zh ? '页面导览' : 'Tour'}
          </button>
          <button type="button" class="pill-btn" style={{ fontSize: '11.5px' }} onClick={onToggleCollapse}>
            {collapsed ? (zh ? '展开' : 'Expand') : (zh ? '收起' : 'Collapse')}
          </button>
          <button
            type="button"
            class="pill-btn"
            style={{ fontSize: '11.5px' }}
            data-dismiss-onboarding-checklist
            title={zh ? '不再显示（可随时从顶部 ? 引导重新打开）' : 'Dismiss (reopen from top ? Guide)'}
            onClick={onDismiss}
          >
            ✕
          </button>
        </div>
      </div>

      {!collapsed && (
        <div class="onboarding-checklist-items">
          {items.map((item) => (
            <div key={item.id} class={`onboarding-check-row ${item.done ? 'done' : ''}`} data-checklist-item={item.id}>
              <span class="onboarding-check-mark" aria-hidden="true">{item.done ? '✓' : '○'}</span>
              <div class="onboarding-check-copy">
                <div class="onboarding-check-title">{item.title}</div>
                <div class="onboarding-check-desc">{item.desc}</div>
              </div>
              {item.actionLabel && (
                <button type="button" class="pill-btn" style={{ fontSize: '11.5px', flexShrink: 0 }} onClick={item.onAction}>
                  {item.actionLabel}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
