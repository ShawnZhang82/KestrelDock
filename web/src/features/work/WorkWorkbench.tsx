import { useState } from 'preact/hooks';
import type { Lang } from '../../lib/i18n';
import { ProjectsPanel } from './ProjectsPanel';
import { SessionsPanel } from './SessionsPanel';
import { TasksPanel } from './TasksPanel';

type WorkSubTab = 'tasks' | 'sessions' | 'projects';

export function WorkWorkbench({ lang, externalNodeId = null, nodeContextNonce = 0 }: {
  lang: Lang;
  externalNodeId?: string | null;
  nodeContextNonce?: number;
}) {
  const zh = lang === 'zh';
  const [tab, setTab] = useState<WorkSubTab>('tasks');

  return (
    <div class="workbench-frame" data-work-workbench>
      <div class="inline-card-head" style={{ flexWrap: 'wrap', gap: '10px' }}>
        <div>
          <strong style={{ fontSize: '16px' }}>{zh ? '任务与工作' : 'Work & Tasks'}</strong>
          <div style={{ fontSize: '12.5px', color: 'var(--text-muted)' }}>
            {zh ? '任务监控与审批、会话时间线与文件清理、项目注册与派发' : 'Tasks monitor, sessions timeline and projects workspace'}
          </div>
        </div>
        <div class="mode-tabs" role="tablist">
          {([
            ['tasks', zh ? '任务监控' : 'Tasks'],
            ['sessions', zh ? '会话管理' : 'Sessions'],
            ['projects', zh ? '项目' : 'Projects'],
          ] as const).map(([id, label]) => (
            <button key={id} type="button" role="tab" aria-selected={tab === id} class={`mode-tab ${tab === id ? 'active' : ''}`} onClick={() => setTab(id)}>
              {label}
            </button>
          ))}
        </div>
      </div>

      {tab === 'tasks' && <TasksPanel zh={zh} />}
      {tab === 'sessions' && <SessionsPanel lang={lang} externalNodeId={externalNodeId} nodeContextNonce={nodeContextNonce} />}
      {tab === 'projects' && <ProjectsPanel zh={zh} />}
    </div>
  );
}
