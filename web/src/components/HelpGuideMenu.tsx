import { useEffect, useRef, useState } from 'preact/hooks';
import type { OnboardingQuickSetupResponse, OnboardingStatusSnapshot } from '../lib/api';
import { SetupWizardModal } from './SetupWizardModal';
import { GuidedTourOverlay } from './GuidedTourOverlay';

interface HelpGuideMenuProps {
  zh: boolean;
  onOpenWizard: () => void;
  onStartTour: () => void;
  onOpenConcepts: () => void;
  onOpenCommandPalette: () => void;
}

export function HelpGuideMenu({
  zh,
  onOpenWizard,
  onStartTour,
  onOpenConcepts,
  onOpenCommandPalette,
}: HelpGuideMenuProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: Event) => {
      const target = e.target as Node | null;
      if (target && wrapRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <div ref={wrapRef} class="help-guide-wrap" data-tour="help-menu" style={{ position: 'relative' }}>
      <button
        type="button"
        class="pill-btn"
        data-help-guide-trigger
        aria-haspopup="menu"
        aria-expanded={open}
        title={zh ? '新手引导、配置向导与核心概念速查' : 'Setup wizard, guided tour & quick concepts'}
        onClick={() => setOpen((v) => !v)}
      >
        ? {zh ? '引导' : 'Guide'}
      </button>
      {open && (
        <div class="help-guide-menu" role="menu" data-help-guide-menu>
          <button
            type="button"
            role="menuitem"
            class="help-guide-item"
            data-help-open-wizard
            onClick={() => { setOpen(false); onOpenWizard(); }}
          >
            <span>⚡ {zh ? '快速配置向导' : 'Quick Setup Wizard'}</span>
            <small>{zh ? '1 步接通云端 Key 或本机模型' : 'Connect cloud key or local runtime'}</small>
          </button>
          <button
            type="button"
            role="menuitem"
            class="help-guide-item"
            data-help-start-tour
            onClick={() => { setOpen(false); onStartTour(); }}
          >
            <span>🧭 {zh ? '页面功能导览（30 秒）' : 'Page Walkthrough (30s)'}</span>
            <small>{zh ? '聚光灯逐一讲解关键区域' : 'Interactive spotlight tour'}</small>
          </button>
          <button
            type="button"
            role="menuitem"
            class="help-guide-item"
            data-help-open-concepts
            onClick={() => { setOpen(false); onOpenConcepts(); }}
          >
            <span>📖 {zh ? '30 秒核心概念速查' : '30-Second Concept Cheatsheet'}</span>
            <small>{zh ? '助手、群聊、项目与工作流的区别' : 'Assistants, Groups, Projects & Workflows'}</small>
          </button>
          <button
            type="button"
            role="menuitem"
            class="help-guide-item"
            onClick={() => { setOpen(false); onOpenCommandPalette(); }}
          >
            <span>⌘ {zh ? '打开全局命令面板 (⌘K)' : 'Command Palette (⌘K)'}</span>
            <small>{zh ? '键盘秒跳任意工作区或助手' : 'Jump anywhere via keyboard'}</small>
          </button>
        </div>
      )}
    </div>
  );
}

export function ConceptsQuickRefModal({
  open,
  zh,
  onClose,
  onStartTour,
  onOpenWizard,
}: {
  open: boolean;
  zh: boolean;
  onClose: () => void;
  onStartTour: () => void;
  onOpenWizard: () => void;
}) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const cards = zh
    ? [
        { icon: '✦', title: '日常助手（Agent）', desc: '你的专属 AI 搭档。开箱内置「通用助手」（日常问答/分析/文档）和「运维管家」（查节点/排障），也可随时新建带自定义人设、技能与记忆的助手。' },
        { icon: '👥', title: 'Agent 群聊（Team）', desc: '把多位助手拉进同一个房间协作（顺序分工、并行头脑风暴、辩论评审），支持输入 @昵称 点名发言。' },
        { icon: '📁', title: '项目（# Project）', desc: '把本机代码仓库或文档目录挂载进来。发消息前选定项目（或输入 #），助手就能安全读写文件；每次改动自动生成 Diff，随时可一键回滚。' },
        { icon: '⚡', title: '工作流（/ Workflow）', desc: '把重复的多步任务固化为流水线（可含人工审批门禁与质量检查）。对话中直接输入 / 即可触发，甚至可以把一段成功对话「提炼」成工作流。' },
      ]
    : [
        { icon: '✦', title: 'Daily Assistants (Agents)', desc: 'Out-of-the-box General Assistant & Ops Assistant, plus custom agents with tailored Soul prompts, skills, MCP tools, and memory.' },
        { icon: '👥', title: 'Agent Groups (Teams)', desc: 'Put multiple specialists in one chat room for sequential, parallel, or debate collaboration, with @mentions.' },
        { icon: '📁', title: 'Projects (# Project)', desc: 'Attach a local repo or folder via # so agents inspect and edit safely, with automatic unified diffs and one-click rollback.' },
        { icon: '⚡', title: 'Workflows (/ Workflow)', desc: 'Repeatable multi-stage pipelines with quality checks and approval gates. Trigger inline via / or distill from a successful chat.' },
      ];

  return (
    <div class="kdk-modal-backdrop" data-concepts-modal onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div class="kdk-modal-card" role="dialog" aria-modal="true" aria-labelledby="kdk-concepts-title" style={{ maxWidth: '680px', width: '94vw' }}>
        <div class="inline-card-head">
          <h2 id="kdk-concepts-title" style={{ margin: 0, fontSize: '17px' }}>
            📖 {zh ? '30 秒看懂 KestrelDock 核心概念' : 'KestrelDock Core Concepts in 30 Seconds'}
          </h2>
          <button type="button" class="pill-btn" onClick={onClose}>✕</button>
        </div>
        <div class="setup-scenario-grid" style={{ marginTop: '12px', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))' }}>
          {cards.map((c) => (
            <div key={c.title} class="inline-card" style={{ padding: '12px' }}>
              <div style={{ fontWeight: 600, fontSize: '13.5px', marginBottom: '6px' }}>{c.icon} {c.title}</div>
              <div style={{ fontSize: '12.5px', color: 'var(--text-secondary)', lineHeight: 1.55 }}>{c.desc}</div>
            </div>
          ))}
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '14px', flexWrap: 'wrap', gap: '8px' }}>
          <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
            {zh ? '提示：右上角可随时切换「简洁模式 / 专业模式」，高阶运维与底层蓝图不会丢失。' : 'Tip: Toggle Simple / Pro Mode anytime in the top bar.'}
          </span>
          <div style={{ display: 'flex', gap: '8px' }}>
            <button type="button" class="pill-btn" onClick={() => { onClose(); onOpenWizard(); }}>⚡ {zh ? '配置向导' : 'Setup Wizard'}</button>
            <button type="button" class="pill-btn primary" onClick={() => { onClose(); onStartTour(); }}>🧭 {zh ? '开始页面导览' : 'Start Tour'}</button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function OnboardingModalsHost(props: {
  zh: boolean;
  onboarding: OnboardingStatusSnapshot | null;
  onboardingLoading: boolean;
  wizardOpen: boolean;
  tourOpen: boolean;
  conceptsOpen: boolean;
  onCloseWizard: (markSkipped?: boolean) => void;
  onOpenWizard: () => void;
  onRescan: () => void | Promise<unknown>;
  onWizardCompleted: (res: OnboardingQuickSetupResponse) => void | Promise<void>;
  onEnableProMode: () => void;
  onStartTour: () => void;
  onCloseTour: () => void;
  onCloseConcepts: () => void;
  onAttachProject: () => void;
  onOpenAdvancedModels: () => void;
}) {
  return (
    <>
      <SetupWizardModal
        open={props.wizardOpen}
        zh={props.zh}
        onboarding={props.onboarding}
        loading={props.onboardingLoading}
        onClose={props.onCloseWizard}
        onRescan={props.onRescan}
        onCompleted={props.onWizardCompleted}
        onEnableProMode={props.onEnableProMode}
        onStartTour={props.onStartTour}
        onAttachProject={props.onAttachProject}
        onOpenAdvancedModels={props.onOpenAdvancedModels}
      />
      <GuidedTourOverlay open={props.tourOpen} zh={props.zh} onClose={props.onCloseTour} />
      <ConceptsQuickRefModal
        open={props.conceptsOpen}
        zh={props.zh}
        onClose={props.onCloseConcepts}
        onStartTour={props.onStartTour}
        onOpenWizard={props.onOpenWizard}
      />
    </>
  );
}
