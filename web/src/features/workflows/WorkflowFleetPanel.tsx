import { useEffect, useState } from 'preact/hooks';
import { api, type NodeSummary, type WorkflowCatalogSummary } from '../../lib/api';
import { resolveWorkflowRunVersion } from './workflow-actions';
import { bumpPatchSemver, collectRecordTables } from './workflow-model';
import { PaginationControls, usePagination } from '../../components/PaginationBar';
import { confirmAction } from '../../components/GlobalFeedbackHost';
import { JsonViewer } from '../../components/JsonViewer';

interface WorkflowFleetPanelProps {
  zh: boolean;
  workflows: WorkflowCatalogSummary[];
}

export function WorkflowFleetPanel({ zh, workflows }: WorkflowFleetPanelProps) {
  const [wfId, setWfId] = useState(workflows[0]?.workflowId ?? '');
  const [version, setVersion] = useState('');
  const [readiness, setReadiness] = useState<Record<string, unknown> | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);
  const [syncDryRun, setSyncDryRun] = useState(true);
  const [syncResult, setSyncResult] = useState<unknown>(null);

  const [nodes, setNodes] = useState<NodeSummary[]>([]);
  const [srcNode, setSrcNode] = useState('');
  const [toolName, setToolName] = useState('');
  const [overwriteLocal, setOverwriteLocal] = useState(false);
  const [pullDryRun, setPullDryRun] = useState(true);
  const [attach, setAttach] = useState(false);
  const [attachWfId, setAttachWfId] = useState('');
  const [baseVer, setBaseVer] = useState('');
  const [nextVer, setNextVer] = useState('');
  const [doPublish, setDoPublish] = useState(false);
  const [pinSha, setPinSha] = useState(true);
  const [pullResult, setPullResult] = useState<unknown>(null);

  useEffect(() => {
    api.getNodes()
      .then((res) => {
        const all = [...(res.local ? [res.local] : []), ...(res.nodes ?? [])];
        setNodes(all);
      })
      .catch(() => setNodes([]));
  }, []);

  useEffect(() => {
    const wf = workflows.find((w) => w.workflowId === wfId) ?? workflows[0];
    if (!wf) return;
    const v = resolveWorkflowRunVersion(wf) || wf.latestVersion || '';
    setVersion(v);
    setBaseVer(v);
    setNextVer(bumpPatchSemver(v || '1.0.0'));
    setAttachWfId(wf.workflowId);
  }, [wfId, workflows.length]);

  async function queryReadiness() {
    if (!wfId) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.getWorkflowFleetReadiness(wfId, version || undefined);
      setReadiness(res);
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  async function runSync() {
    if (!wfId) return;
    if (!syncDryRun && !(await confirmAction({
      title: zh ? '同步自定义工具到集群' : 'Sync tools to fleet',
      message: zh ? '确认将自定义工具实际同步到集群节点？' : 'Sync custom tools to fleet now?',
      confirmText: zh ? '确认同步' : 'Sync now',
      cancelText: zh ? '取消' : 'Cancel',
    }))) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.syncWorkflowTools(wfId, { ...(version ? { version } : {}), dry_run: syncDryRun });
      setSyncResult(res);
      setNotice({ tone: 'ok', text: syncDryRun ? (zh ? '工具同步预览（dry_run）完成，未写入节点' : 'Dry-run preview complete') : (zh ? '工具同步已执行' : 'Tools synced') });
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  async function runPull() {
    if (!srcNode.trim() || !toolName.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      const body: Record<string, unknown> = {
        source_node_id: srcNode.trim(),
        tool_name: toolName.trim(),
        overwrite_local: overwriteLocal,
        dry_run: pullDryRun,
        ...(attach && (attachWfId || wfId)
          ? {
              attach_to_workflow: {
                workflow_id: (attachWfId || wfId).trim(),
                ...(baseVer.trim() ? { base_version: baseVer.trim() } : {}),
                ...(nextVer.trim() ? { next_version: nextVer.trim() } : {}),
                pin_sha256: pinSha,
                publish: doPublish,
                allow_breaking_upgrade: false,
              },
            }
          : {}),
      };
      const res = await api.pullWorkflowTool(body);
      setPullResult(res);
      setNotice({ tone: 'ok', text: pullDryRun ? (zh ? '工具拉取预览完成（dry_run）' : 'Tool pull dry-run complete') : (zh ? '工具拉取完成' : 'Tool pulled') });
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  const tables = collectRecordTables(readiness);
  const summaryEntries = readiness
    ? Object.entries(readiness).filter(([, v]) => v === null || ['string', 'number', 'boolean'].includes(typeof v))
    : [];

  return (
    <div class="field-stack" style={{ gap: '14px' }}>
      {notice && <div class={`status-chip ${notice.tone}`}>{notice.text}</div>}

      <div class="inline-card">
        <div class="inline-card-head">
          <strong>{zh ? '工作流 Fleet Readiness（集群就绪矩阵）' : 'Workflow Fleet Readiness'}</strong>
          <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
            <select class="field-select" style={{ width: 'auto' }} value={wfId} onChange={(e) => setWfId((e.currentTarget as HTMLSelectElement).value)}>
              {workflows.map((w) => <option key={w.workflowId} value={w.workflowId}>{w.workflowId}</option>)}
            </select>
            <input class="field-input mono" style={{ width: '100px' }} value={version} onInput={(e) => setVersion((e.currentTarget as HTMLInputElement).value)} placeholder="version" />
            <button type="button" class="pill-btn primary" disabled={busy || !wfId} onClick={() => void queryReadiness()}>{zh ? '查询 Fleet Readiness' : 'Check Readiness'}</button>
          </div>
        </div>

        {readiness ? (
          <div class="field-stack" style={{ marginTop: '10px' }}>
            {summaryEntries.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                {summaryEntries.map(([k, v]) => (
                  <span key={k} class="status-chip"><span class="mono">{k}</span>: {String(v)}</span>
                ))}
              </div>
            )}
            {tables.map((t) => <FleetTable key={t.title} title={t.title} rows={t.rows} />)}
            <details>
              <summary style={{ cursor: 'pointer', fontSize: '12px' }}>原始 JSON</summary>
              <JsonViewer value={readiness} zh={zh} maxHeight={280} />
            </details>
          </div>
        ) : (
          <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '8px' }}>{zh ? '选择工作流后点击“查询 Fleet Readiness”' : 'Click query to load fleet readiness'}</div>
        )}
      </div>

      <div class="inline-card">
        <div class="inline-card-head">
          <strong>{zh ? '工具同步（Hub → 节点）' : 'Sync Tools (Hub → Nodes)'}</strong>
          <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12.5px' }}>
            <input type="checkbox" checked={syncDryRun} onChange={(e) => setSyncDryRun((e.currentTarget as HTMLInputElement).checked)} />
            {zh ? '先预览（dry_run，不实际写入）' : 'Dry run'}
          </label>
        </div>
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '8px' }}>
          <button type="button" class="pill-btn primary" disabled={busy || !wfId} onClick={() => void runSync()}>{zh ? '执行工具同步' : 'Sync Tools'}</button>
        </div>
        {syncResult !== null && syncResult !== undefined && <JsonViewer value={syncResult} zh={zh} maxHeight={260} />}
      </div>

      <div class="inline-card">
        <div class="inline-card-head"><strong>{zh ? '跨节点工具拉取（Node → Hub）' : 'Pull Custom Tool from Node'}</strong></div>
        <div class="agent-form-grid" style={{ marginTop: '8px' }}>
          <label class="field-group">
            <span class="field-label">source_node_id</span>
            <input class="field-input mono" list="wf-fleet-node-ids" value={srcNode} onInput={(e) => setSrcNode((e.currentTarget as HTMLInputElement).value)} />
            <datalist id="wf-fleet-node-ids">
              {nodes.map((n) => <option key={n.id} value={n.id} />)}
            </datalist>
          </label>
          <label class="field-group">
            <span class="field-label">tool_name</span>
            <input class="field-input mono" value={toolName} onInput={(e) => setToolName((e.currentTarget as HTMLInputElement).value)} />
          </label>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px', marginTop: '8px', fontSize: '12.5px' }}>
          <label style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
            <input type="checkbox" checked={overwriteLocal} onChange={(e) => setOverwriteLocal((e.currentTarget as HTMLInputElement).checked)} /> overwrite_local
          </label>
          <label style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
            <input type="checkbox" checked={pullDryRun} onChange={(e) => setPullDryRun((e.currentTarget as HTMLInputElement).checked)} /> dry_run
          </label>
          <label style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
            <input type="checkbox" checked={attach} onChange={(e) => setAttach((e.currentTarget as HTMLInputElement).checked)} /> {zh ? '挂载到工作流' : 'Attach to workflow'}
          </label>
        </div>
        {attach && (
          <div class="agent-form-grid" style={{ marginTop: '8px' }}>
            <label class="field-group">
              <span class="field-label">workflow_id</span>
              <input class="field-input mono" value={attachWfId} onInput={(e) => setAttachWfId((e.currentTarget as HTMLInputElement).value)} />
            </label>
            <label class="field-group">
              <span class="field-label">base_version</span>
              <input class="field-input mono" value={baseVer} onInput={(e) => setBaseVer((e.currentTarget as HTMLInputElement).value)} />
            </label>
            <label class="field-group">
              <span class="field-label">next_version</span>
              <input class="field-input mono" value={nextVer} onInput={(e) => setNextVer((e.currentTarget as HTMLInputElement).value)} />
            </label>
            <div style={{ display: 'flex', gap: '10px', alignItems: 'center', fontSize: '12px' }}>
              <label><input type="checkbox" checked={pinSha} onChange={(e) => setPinSha((e.currentTarget as HTMLInputElement).checked)} /> pin_sha256</label>
              <label><input type="checkbox" checked={doPublish} onChange={(e) => setDoPublish((e.currentTarget as HTMLInputElement).checked)} /> publish</label>
            </div>
          </div>
        )}
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '8px' }}>
          <button type="button" class="pill-btn primary" disabled={busy || !srcNode.trim() || !toolName.trim()} onClick={() => void runPull()}>{zh ? '拉取工具' : 'Pull Tool'}</button>
        </div>
        {pullResult !== null && pullResult !== undefined && <JsonViewer value={pullResult} zh={zh} maxHeight={260} />}
      </div>
    </div>
  );
}

function FleetTable({ title, rows }: { title: string; rows: Array<Record<string, string>> }) {
  const pg = usePagination(rows, 10, [title]);
  return (
    <div style={{ overflowX: 'auto' }}>
      <div class="field-label">{title}（{rows.length}）</div>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px', marginTop: '4px' }}>
        <thead>
          <tr>
            {Object.keys(rows[0] ?? {}).map((col) => <th key={col} style={{ textAlign: 'left', padding: '4px 6px', borderBottom: '1px solid var(--border-subtle)' }}>{col}</th>)}
          </tr>
        </thead>
        <tbody>
          {pg.rows.map((row, ri) => (
            <tr key={ri}>
              {Object.values(row).map((cell, ci) => <td key={ci} style={{ padding: '4px 6px', borderBottom: '1px solid var(--border-subtle)', verticalAlign: 'top' }}>{cell}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
      <PaginationControls p={pg} standalone />
    </div>
  );
}
