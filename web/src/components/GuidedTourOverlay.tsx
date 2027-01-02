import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';

export interface GuidedTourStep {
  id: string;
  selector: string;
  titleZh: string;
  titleEn: string;
  bodyZh: string;
  bodyEn: string;
}

export const DEFAULT_TOUR_STEPS: readonly GuidedTourStep[] = Object.freeze([
  {
    id: 'agent-tree',
    selector: '[data-tour="agent-tree"]',
    titleZh: '左侧对话目录：按助手与群聊组织话题',
    titleEn: 'Channel Tree: Agents & Group Chats',
    bodyZh: '默认内置「通用助手」和「运维管家」，每个助手下都可以开启多个独立话题；点击 + 可随时新建专属助手或拉群讨论。',
    bodyEn: 'General Assistant and Ops Assistant work out of the box. Open separate threads under each agent, or create custom agents and multi-agent groups.',
  },
  {
    id: 'starter-prompts',
    selector: '[data-tour="starter-prompts"]',
    titleZh: '开场示例卡：点一下直接填入常用指令',
    titleEn: 'Starter Prompts: One-Click Inspiration',
    bodyZh: '刚上手不知道问什么？点任意一张推荐卡会自动填入输入框（不会自动发送），改完细节回车即可开聊。',
    bodyEn: 'Click any starter card to prefill the input box without auto-sending — edit to fit your task and press Enter.',
  },
  {
    id: 'composer',
    selector: '[data-tour="composer"]',
    titleZh: '全能输入框：# 挂项目、/ 跑工作流',
    titleEn: 'Omni Composer: # Projects & / Workflows',
    bodyZh: '在这里直接发消息；输入 # 可关联本地项目目录让助手安全读写文件（自动生成 Diff 并支持一键回滚），输入 / 可直接触发工作流。',
    bodyEn: 'Chat normally, type # to attach a local project folder (with automatic unified diffs and safe rollback), or type / to launch a workflow.',
  },
  {
    id: 'workbenches',
    selector: '[data-tour="workbenches"]',
    titleZh: '工作台导航：一站管理助手、工作流与模型',
    titleEn: 'Workbenches: Agents, Workflows & Settings',
    bodyZh: '日常高频入口都在这里：定制专属智能体与群聊、编排多步工作流，以及在「模型与设置」里切换默认模型和 MCP 扩展工具。',
    bodyEn: 'Switch between Agents & Teams, Workflows, and Models & Settings to manage models, MCP extensions, and custom assistants.',
  },
  {
    id: 'ui-mode',
    selector: '[data-tour="ui-mode"]',
    titleZh: '简洁 / 专业模式：随时按需展开全功能',
    titleEn: 'Simple / Pro Mode Toggle',
    bodyZh: '新手日常推荐简洁模式，界面清爽无干扰；需要管理多台 VPS 节点、查看任务审计或配置外部 CLI Worker 时，点这里一键切换到专业模式。',
    bodyEn: 'Stay in Simple Mode for a distraction-free workspace, or toggle Pro Mode anytime to unlock multi-node Fleet Ops, Tasks, Workers, and Role Blueprints.',
  },
  {
    id: 'help-menu',
    selector: '[data-tour="help-menu"]',
    titleZh: '随时回顾引导与 30 秒概念速查',
    titleEn: 'Always-Available Help & Quick Reference',
    bodyZh: '之后任何时候想重跑 1 步模型配置向导、重看页面导览，或者快速回顾「助手 / 群聊 / 项目 / 工作流」的区别，点这里即可。',
    bodyEn: 'Reopen the Quick Setup Wizard, replay this tour, or view the 30-second concept cheatsheet here anytime.',
  },
]);

interface GuidedTourOverlayProps {
  open: boolean;
  zh: boolean;
  steps?: readonly GuidedTourStep[];
  onClose: () => void;
}

interface HighlightRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

export function GuidedTourOverlay({
  open,
  zh,
  steps = DEFAULT_TOUR_STEPS,
  onClose,
}: GuidedTourOverlayProps) {
  const [stepIdx, setStepIdx] = useState(0);
  const [rect, setRect] = useState<HighlightRect | null>(null);
  const [activeSteps, setActiveSteps] = useState<GuidedTourStep[]>([]);
  const cardRef = useRef<HTMLDivElement>(null);
  const triggerElRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    triggerElRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const available = steps.filter((s) => {
      const el = document.querySelector<HTMLElement>(s.selector);
      if (!el) return false;
      const box = el.getBoundingClientRect();
      return box.width > 0 && box.height > 0;
    });
    setActiveSteps(available.length > 0 ? available : [...steps]);
    setStepIdx(0);
    return () => {
      triggerElRef.current?.focus();
    };
  }, [open, steps]);

  const currentStep = activeSteps[stepIdx] ?? null;

  useLayoutEffect(() => {
    if (!open || !currentStep) return;
    const targetEl = document.querySelector<HTMLElement>(currentStep.selector);
    if (targetEl && typeof targetEl.scrollIntoView === 'function') {
      try {
        targetEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      } catch { /* ignore */ }
    }
    const measure = () => {
      const el = document.querySelector<HTMLElement>(currentStep.selector);
      if (!el) {
        setRect(null);
        return;
      }
      const b = el.getBoundingClientRect();
      if (b.width <= 0 || b.height <= 0) {
        setRect(null);
        return;
      }
      const pad = 6;
      setRect({
        top: Math.max(4, b.top - pad),
        left: Math.max(4, b.left - pad),
        width: Math.min(window.innerWidth - 8, b.width + pad * 2),
        height: Math.min(window.innerHeight - 8, b.height + pad * 2),
      });
    };
    measure();
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    return () => {
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
    };
  }, [open, currentStep]);

  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => {
      cardRef.current?.querySelector<HTMLElement>('[data-tour-next], [data-tour-done]')?.focus();
    }, 30);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setStepIdx((i) => Math.min(activeSteps.length - 1, i + 1));
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setStepIdx((i) => Math.max(0, i - 1));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, stepIdx, activeSteps.length, onClose]);

  const cardStyle = useMemo(() => {
    const cardW = 340;
    const cardH = 190;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
    if (!rect) {
      return {
        top: `${Math.max(24, Math.round((vh - cardH) / 2))}px`,
        left: `${Math.max(16, Math.round((vw - cardW) / 2))}px`,
      };
    }
    const margin = 14;
    let top = rect.top + rect.height + margin;
    let left = rect.left;
    if (top + cardH > vh - 12) {
      top = Math.max(12, rect.top - cardH - margin);
    }
    if (left + cardW > vw - 12) {
      left = Math.max(12, vw - cardW - 12);
    }
    if (left < 12) left = 12;
    return { top: `${Math.round(top)}px`, left: `${Math.round(left)}px` };
  }, [rect]);

  if (!open || !currentStep) return null;

  const isLast = stepIdx >= activeSteps.length - 1;

  return (
    <div class={`guided-tour-backdrop${rect ? ' has-spotlight' : ''}`} data-guided-tour>
      {rect && (
        <div
          class="guided-tour-spotlight"
          aria-hidden="true"
          style={{
            top: `${rect.top}px`,
            left: `${rect.left}px`,
            width: `${rect.width}px`,
            height: `${rect.height}px`,
          }}
        />
      )}
      <div
        ref={cardRef}
        class="guided-tour-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="kdk-tour-step-title"
        style={cardStyle}
      >
        <div class="inline-card-head" style={{ marginBottom: '6px' }}>
          <span class="setup-step-pill">
            {zh ? `页面导览 · ${stepIdx + 1} / ${activeSteps.length}` : `Tour · ${stepIdx + 1} / ${activeSteps.length}`}
          </span>
          <button type="button" class="pill-btn" style={{ fontSize: '11.5px' }} onClick={onClose} aria-label={zh ? '跳过导览' : 'Close tour'}>
            ✕
          </button>
        </div>
        <h3 id="kdk-tour-step-title" style={{ margin: '0 0 6px', fontSize: '15px' }}>
          {zh ? currentStep.titleZh : currentStep.titleEn}
        </h3>
        <p style={{ margin: '0 0 12px', fontSize: '12.5px', color: 'var(--text-secondary)', lineHeight: 1.55 }}>
          {zh ? currentStep.bodyZh : currentStep.bodyEn}
        </p>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
          <button type="button" class="pill-btn" style={{ fontSize: '12px' }} onClick={onClose}>
            {zh ? '跳过' : 'Skip'}
          </button>
          <div style={{ display: 'flex', gap: '6px' }}>
            {stepIdx > 0 && (
              <button type="button" class="pill-btn" style={{ fontSize: '12px' }} onClick={() => setStepIdx((i) => Math.max(0, i - 1))}>
                ← {zh ? '上一步' : 'Back'}
              </button>
            )}
            {isLast ? (
              <button type="button" class="pill-btn primary" data-tour-done style={{ fontSize: '12px' }} onClick={onClose}>
                ✓ {zh ? '完成导览' : 'Finish'}
              </button>
            ) : (
              <button type="button" class="pill-btn primary" data-tour-next style={{ fontSize: '12px' }} onClick={() => setStepIdx((i) => Math.min(activeSteps.length - 1, i + 1))}>
                {zh ? '下一步' : 'Next'} →
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
