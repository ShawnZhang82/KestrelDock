import { lazy, Suspense } from 'preact/compat';
import { useEffect, useState } from 'preact/hooks';
import { api, type AgentSummary, type RoleGroupSummary, type ThreadAnalyticsLedger } from '../../lib/api';
import { groupMemberColor, groupPolicyLabel, groupTurnStageLabel, type GroupConfigView, type GroupMemberView, type GroupResponsePolicyValue, type GroupTurnBudgetSetting } from './group-chat-model';

const GroupMembersModal = lazy(() =>
  import('./GroupMembersModal').then((m) => ({ default: m.GroupMembersModal })),
);

interface GroupChatBarProps {
  zh: boolean;
  teamName: string;
  activeThreadId?: string | null;
  activeThreadTitle?: string | null;
  group: GroupConfigView;
  isRunning: boolean;
  roleGroups: RoleGroupSummary[];
  agents: AgentSummary[];
  openMembersNonce?: number;
  onNewTopic?: () => void;
  onApplyConfig: (
    members: GroupMemberView[],
    policy: GroupResponsePolicyValue,
    opts?: { syncToTeam?: boolean; discussionRounds?: number; budget?: GroupTurnBudgetSetting | null },
  ) => Promise<void>;
  onCancelTurn: () => Promise<void>;
  onSteerTurn?: (instruction: string) => Promise<void>;
  onDistillWorkflow?: () => Promise<void>;
  onCaptureEvalCase?: () => Promise<void>;
  onNotify: (tone: 'ok' | 'err' | 'accent', text: string) => void;
}

export function GroupChatBar({
  zh,
  teamName,
  activeThreadId,
  activeThreadTitle,
  group,
  isRunning,
  roleGroups,
  agents,
  openMembersNonce = 0,
  onNewTopic,
  onApplyConfig,
  onCancelTurn,
  onSteerTurn,
  onDistillWorkflow,
  onCaptureEvalCase,
  onNotify,
}: GroupChatBarProps) {
  const [modalOpen, setModalOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [steerText, setSteerText] = useState('');
  const [steerBusy, setSteerBusy] = useState(false);
  const [ledger, setLedger] = useState<ThreadAnalyticsLedger | null>(null);
  const coordinator = group.members.find((m) => m.isCoordinator) ?? group.members[0];

  useEffect(() => {
    if (!activeThreadId || isRunning) return;
    let alive = true;
    api.getThreadAnalytics(activeThreadId)
      .then((res) => { if (alive) setLedger(res.ledger ?? null); })
      .catch(() => { if (alive) setLedger(null); });
    return () => { alive = false; };
  }, [activeThreadId, isRunning]);

  async function submitSteer() {
    const clean = steerText.trim();
    if (!clean || !onSteerTurn || steerBusy) return;
    setSteerBusy(true);
    try {
      await onSteerTurn(clean);
      setSteerText('');
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setSteerBusy(false);
    }
  }

  useEffect(() => {
    if (openMembersNonce > 0 && !isRunning) setModalOpen(true);
  }, [openMembersNonce]);

  return (
    <div class="inline-card" data-group-chat-bar style={{ margin: '8px 12px 0', padding: '9px 12px', gap: '6px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
        <strong style={{ fontSize: '13.5px' }}>👥 {teamName}</strong>
        {activeThreadTitle && (
          <span class="agent-chat-topic-crumb" title={activeThreadTitle}>/ {activeThreadTitle}</span>
        )}
        {coordinator && <span class="status-chip accent" style={{ fontSize: '11px' }}>{zh ? '调度' : 'Lead'}: {coordinator.label}</span>}
        {group.activeArtifact && (
          <span class="status-chip ok" style={{ fontSize: '11px' }} data-group-active-artifact title={`当前活跃产出物（多轮增删改查基准）：${group.activeArtifact.path}`}>
            {zh ? '产出物' : 'Artifact'}: {group.activeArtifact.path.split('/').pop()} · v{group.activeArtifact.version}
          </span>
        )}
        <select
          class="compact-select"
          data-group-policy-quick
          title={zh ? '群回应策略（消息未 @ 成员时）' : 'Group response policy'}
          value={group.policy}
          disabled={isRunning || busy}
          onChange={async (e) => {
            const next = (e.currentTarget as HTMLSelectElement).value as GroupResponsePolicyValue;
            setBusy(true);
            try { await onApplyConfig(group.members, next, { syncToTeam: true }); } catch (err) { onNotify('err', err instanceof Error ? err.message : String(err)); } finally { setBusy(false); }
          }}
        >
          {(['smart_host', 'all_discuss', 'coordinator_only'] as const).map((p) => (
            <option key={p} value={p}>{groupPolicyLabel(p, zh)}</option>
          ))}
        </select>
        {group.policy === 'all_discuss' && (
          <select
            class="compact-select"
            data-group-discussion-rounds-quick
            title={zh ? '讨论轮数（先讨论方案后交付）' : 'Discussion rounds'}
            value={group.discussionRounds ?? 2}
            disabled={isRunning || busy}
            onChange={async (e) => {
              const n = Number((e.currentTarget as HTMLSelectElement).value);
              setBusy(true);
              try { await onApplyConfig(group.members, group.policy, { syncToTeam: false, discussionRounds: n }); } catch (err) { onNotify('err', err instanceof Error ? err.message : String(err)); } finally { setBusy(false); }
            }}
          >
            {[1, 2, 3].map((n) => <option key={n} value={n}>{zh ? `讨论 ${n} 轮` : `${n} rounds`}</option>)}
          </select>
        )}
        <span style={{ marginLeft: 'auto', display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
          {isRunning && (
            <>
              <span class="status-chip accent" data-group-running-stage={group.activeTurn?.stage ?? ''} style={{ fontSize: '12px' }}>● {zh ? `本轮进行中 · ${groupTurnStageLabel(group.activeTurn?.stage, zh)}` : groupTurnStageLabel(group.activeTurn?.stage, false)}</span>
              <button type="button" class="pill-btn" disabled={busy} onClick={async () => { setBusy(true); try { await onCancelTurn(); } finally { setBusy(false); } }}>{zh ? '停止本轮' : 'Stop turn'}</button>
            </>
          )}
          {onNewTopic && (
            <button type="button" class="pill-btn" data-group-new-topic disabled={isRunning} onClick={onNewTopic}>
              ＋ {zh ? '新话题' : 'New topic'}
            </button>
          )}
          {onDistillWorkflow && (
            <button
              type="button"
              class="pill-btn"
              data-group-distill-workflow
              disabled={isRunning || busy}
              title={zh ? '从本群聊成功轨迹一键提炼为可复用的工作流草稿' : 'Distill this conversation into a reusable Workflow draft'}
              onClick={async () => {
                setBusy(true);
                try { await onDistillWorkflow(); } catch (err) { onNotify('err', err instanceof Error ? err.message : String(err)); } finally { setBusy(false); }
              }}
            >
              ⚡ {zh ? '提炼工作流' : 'Distill'}
            </button>
          )}
          {onCaptureEvalCase && (
            <button
              type="button"
              class="pill-btn"
              data-group-capture-eval
              disabled={isRunning || busy}
              title={zh ? '将本对话录制为 Golden Eval 回归评测用例' : 'Capture this thread as a Golden Eval regression case'}
              onClick={async () => {
                setBusy(true);
                try { await onCaptureEvalCase(); } catch (err) { onNotify('err', err instanceof Error ? err.message : String(err)); } finally { setBusy(false); }
              }}
            >
              📌 {zh ? '录为评测' : 'Save Eval'}
            </button>
          )}
          <button type="button" class="pill-btn primary" data-open-group-members disabled={isRunning} onClick={() => setModalOpen(true)}>
            {zh ? `群成员（${group.members.length}）` : `Members (${group.members.length})`}
          </button>
        </span>
      </div>
      <div style={{ display: 'flex', gap: '5px', flexWrap: 'wrap', alignItems: 'center', maxHeight: '56px', overflowY: 'auto' }}>
        {group.members.map((m) => (
          <span key={m.memberKey} class="status-chip" style={{ fontSize: '11px', borderColor: groupMemberColor(m.memberKey), cursor: 'pointer' }} title={m.responsibility || m.label} onClick={() => { if (!isRunning) setModalOpen(true); }}>
            {m.isCoordinator ? '★ ' : ''}{m.label}{m.nodeId ? ` · 节点:${m.nodeId === 'auto' ? 'auto' : m.nodeId}` : ''}{m.workerRef ? ` · ${m.workerRef}` : ''}
          </span>
        ))}
        <span style={{ fontSize: '11px', color: 'var(--text-muted)', marginLeft: '4px' }}>
          {zh ? '输入 @成员昵称 可点名回答；未点名按上方策略处理' : 'Use @name to mention a member'}
        </span>
        {ledger && (ledger.totalTokens > 0 || ledger.reworkBubbles > 0 || ledger.verifiedPasses > 0 || ledger.steeringCount > 0) && (
          <span
            class="status-chip"
            data-group-cost-ledger
            style={{ fontSize: '10.5px', marginLeft: 'auto' }}
            title={zh
              ? `返工成本账本：总计 ${ledger.totalTokens.toLocaleString()} tok · 返工 ${ledger.reworkBubbles} 次（浪费率 ${Math.round(ledger.reworkWasteRatio * 100)}%）· 纠偏 ${ledger.steeringCount} 次 · 验收通过 ${ledger.verifiedPasses}/${ledger.verifiedPasses + ledger.verifiedFailures}`
              : `Cost ledger: ${ledger.totalTokens.toLocaleString()} tok · rework ${ledger.reworkBubbles} (${Math.round(ledger.reworkWasteRatio * 100)}% waste) · steering ${ledger.steeringCount}`}
          >
            {ledger.totalTokens > 0 ? `${ledger.totalTokens.toLocaleString()} tok` : ''}
            {ledger.reworkBubbles > 0 ? ` · ${zh ? '返工' : 'rework'} ${Math.round(ledger.reworkWasteRatio * 100)}%` : ''}
            {ledger.steeringCount > 0 ? ` · 🎯${ledger.steeringCount}` : ''}
          </span>
        )}
      </div>

      {isRunning && onSteerTurn && (
        <div
          data-group-steer-bar
          style={{ display: 'flex', gap: '6px', alignItems: 'center', marginTop: '4px', paddingTop: '6px', borderTop: '1px solid var(--border-subtle)' }}
        >
          <span style={{ fontSize: '11.5px', color: 'var(--accent)', fontWeight: 600, whiteSpace: 'nowrap' }}>
            🎯 {zh ? '中途纠偏' : 'Steer'}
          </span>
          <input
            type="text"
            class="field-input"
            data-group-steer-input
            style={{ flex: 1, minHeight: '28px', padding: '4px 8px', fontSize: '12px' }}
            placeholder={zh ? '不中断本轮，直接追加约束或纠正方向（将自动注入下一阶段）…' : 'Inject guidance into the running turn without cancelling…'}
            value={steerText}
            disabled={steerBusy}
            onInput={(e) => setSteerText((e.currentTarget as HTMLInputElement).value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void submitSteer(); } }}
          />
          <button
            type="button"
            class="pill-btn primary"
            data-group-steer-submit
            disabled={steerBusy || !steerText.trim()}
            onClick={() => void submitSteer()}
          >
            {steerBusy ? (zh ? '注入中…' : 'Sending…') : (zh ? '注入纠偏' : 'Inject')}
          </button>
        </div>
      )}

      {modalOpen && (
        <Suspense fallback={null}>
          <GroupMembersModal
            zh={zh}
            initialMembers={group.members}
            initialPolicy={group.policy}
            initialDiscussionRounds={group.discussionRounds ?? 2}
            initialBudget={group.budget ?? null}
            roleGroups={roleGroups}
            agents={agents}
            onClose={() => setModalOpen(false)}
            onSave={onApplyConfig}
            onNotify={onNotify}
          />
        </Suspense>
      )}
    </div>
  );
}
