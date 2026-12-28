import { useState } from 'preact/hooks';
import type { Lang } from '../../lib/i18n';
import { WorkbenchHeader, WorkbenchTabs } from '../../components/WorkbenchLayout';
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
      <WorkbenchHeader
        title={zh ? '任务与工作' : 'Work & Tasks'}
        subtitle={zh ? '监控任务执行与审批，管理会话生命周期与项目工作区' : 'Monitor task execution and approvals, manage sessions and project workspaces'}
      />
      <WorkbenchTabs<WorkSubTab>
        active={tab}
        onChange={setTab}
        label={zh ? '任务与工作分类' : 'Work & Tasks sections'}
        tabs={[
          { id: 'tasks', label: zh ? '任务监控' : 'Tasks' },
          { id: 'sessions', label: zh ? '会话管理' : 'Sessions' },
          { id: 'projects', label: zh ? '项目管理' : 'Projects' },
        ]}
      />

      {tab === 'tasks' && <TasksPanel zh={zh} />}
      {tab === 'sessions' && <SessionsPanel lang={lang} externalNodeId={externalNodeId} nodeContextNonce={nodeContextNonce} />}
      {tab === 'projects' && <ProjectsPanel zh={zh} />}
    </div>
  );
}
