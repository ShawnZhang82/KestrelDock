import { useEffect, useState } from 'preact/hooks';
import { WorkbenchTabs } from '../../../components/WorkbenchLayout';
import type { RoleGroupSummary } from '../../../lib/api';
import type { Lang } from '../../../lib/i18n';
import { AgentCatalogSection } from './AgentCatalogSection';
import { AgentQualitySection } from './AgentQualitySection';
import { AgentRouteSection } from './AgentRouteSection';
import { AgentRunDetailModal } from './AgentRunDetailModal';
import { AgentRunsSection, DEFAULT_RUNS_FILTER, type AgentRunsFilterState } from './AgentRunsSection';
import { GoldenEvalSection } from './GoldenEvalSection';

type OpsSubTab = 'runs' | 'quality' | 'evals';

export function AgentOpsPanel({ lang, roleGroups, externalNodeId = null, nodeContextNonce = 0 }: {
  lang: Lang;
  roleGroups: RoleGroupSummary[];
  externalNodeId?: string | null;
  nodeContextNonce?: number;
}) {
  const zh = lang === 'zh';
  const [subTab, setSubTab] = useState<OpsSubTab>('runs');
  const [diagOpen, setDiagOpen] = useState(false);
  const [runsFilter, setRunsFilter] = useState<AgentRunsFilterState>(() => ({ ...DEFAULT_RUNS_FILTER, ...(externalNodeId && externalNodeId !== 'all' ? { node_id: externalNodeId } : {}) }));
  const [runsQueryNonce, setRunsQueryNonce] = useState(1);
  const [qualityAgentId, setQualityAgentId] = useState('');
  const [qualityReportUrl, setQualityReportUrl] = useState('');
  const [qualityQueryNonce, setQualityQueryNonce] = useState(1);
  const [viewingRunId, setViewingRunId] = useState<string | null>(null);

  useEffect(() => {
    if (!nodeContextNonce) return;
    setRunsFilter((prev) => ({ ...prev, node_id: externalNodeId && externalNodeId !== 'all' ? externalNodeId : '' }));
    setSubTab('runs');
    setRunsQueryNonce((n) => n + 1);
  }, [nodeContextNonce]);

  function handleShowRuns(agentId: string) {
    setRunsFilter({ ...DEFAULT_RUNS_FILTER, node_id: externalNodeId && externalNodeId !== 'all' ? externalNodeId : '', agent_id: agentId });
    setRunsQueryNonce((n) => n + 1);
    setSubTab('runs');
  }

  function handleShowQuality(agentId: string, reportUrl?: string) {
    setQualityAgentId(agentId);
    setQualityReportUrl(reportUrl ?? '');
    setQualityQueryNonce((n) => n + 1);
    setSubTab('quality');
  }

  return (
    <div class="field-stack" data-agent-ops-panel style={{ gap: '14px' }}>
      <WorkbenchTabs<OpsSubTab>
        small
        active={subTab}
        onChange={setSubTab}
        label={zh ? '运行与质量子分类' : 'Ops quality sections'}
        tabs={[
          { id: 'runs', label: zh ? '运行记录' : 'Runs' },
          { id: 'quality', label: zh ? '质量报告' : 'Quality' },
          { id: 'evals', label: zh ? 'Golden Eval 评测' : 'Golden Evals' },
        ]}
      />

      {subTab === 'runs' && (
        <AgentRunsSection
          zh={zh}
          filter={runsFilter}
          onFilterChange={setRunsFilter}
          queryNonce={runsQueryNonce}
          onOpenRun={(id) => setViewingRunId(id)}
        />
      )}
      {subTab === 'quality' && (
        <AgentQualitySection
          zh={zh}
          presetAgentId={qualityAgentId}
          presetReportUrl={qualityReportUrl}
          queryNonce={qualityQueryNonce}
        />
      )}
      {subTab === 'evals' && (
        <GoldenEvalSection zh={zh} />
      )}

      <details
        class="inline-card"
        style={{ padding: '12px 14px' }}
        onToggle={(e) => setDiagOpen((e.currentTarget as HTMLDetailsElement).open)}
      >
        <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: '13px' }}>
          {zh ? '高级诊断：目录就绪度与路由模拟器' : 'Advanced Diagnostics: Catalog Readiness & Route Simulator'}
        </summary>
        {diagOpen && (
          <div class="field-stack" style={{ gap: '14px', marginTop: '14px' }}>
            <AgentCatalogSection
              zh={zh}
              onShowRuns={handleShowRuns}
              onShowQuality={handleShowQuality}
            />
            <AgentRouteSection zh={zh} roleGroups={roleGroups} />
          </div>
        )}
      </details>

      {viewingRunId && (
        <AgentRunDetailModal
          zh={zh}
          runId={viewingRunId}
          onClose={() => setViewingRunId(null)}
          onNavigateRun={(id) => setViewingRunId(id)}
        />
      )}
    </div>
  );
}
