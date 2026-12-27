import { useEffect, useState } from 'preact/hooks';
import { api, type WorkflowDefinitionDoc } from '../../lib/api';
import { unwrapBundleInput } from './workflow-actions';
import { studioJsonParse } from './workflow-model';
import { WorkflowDag } from './WorkflowDag';
import { PaginatedItems } from '../../components/PaginationBar';

interface WorkflowTemplatesPanelProps {
  zh: boolean;
  onLoadInStudio: (doc: WorkflowDefinitionDoc) => void;
  onOpenCatalogWorkflow: (workflowId: string) => void;
  onRefresh: () => void;
}

export function WorkflowTemplatesPanel({ zh, onLoadInStudio, onOpenCatalogWorkflow, onRefresh }: WorkflowTemplatesPanelProps) {
  const [templates, setTemplates] = useState<Array<{ id?: string; title?: string; name?: string; description?: string; version?: string; definition?: WorkflowDefinitionDoc }>>([]);
  const [jsonText, setJsonText] = useState('');
  const [jsonErr, setJsonErr] = useState<string | null>(null);

  const [bStep, setBStep] = useState<1 | 2 | 3>(1);
  const [bundleText, setBundleText] = useState('');
  const [parsedBundle, setParsedBundle] = useState<unknown>(null);
  const [inspectData, setInspectData] = useState<Record<string, unknown> | null>(null);
  const [importResult, setImportResult] = useState<Record<string, unknown> | null>(null);
  const [conflictPolicy, setConflictPolicy] = useState<'fail' | 'rename_id' | 'bump_version' | 'skip'>('fail');
  const [installTools, setInstallTools] = useState(true);
  const [overrideId, setOverrideId] = useState('');
  const [busy, setBusy] = useState(false);
  const [bError, setBError] = useState<string | null>(null);

  useEffect(() => {
    api.getWorkflowTemplates()
      .then((res) => setTemplates(res.templates ?? []))
      .catch(() => setTemplates([]));
  }, []);

  async function inspectBundle() {
    setBusy(true);
    setBError(null);
    try {
      const obj = unwrapBundleInput(bundleText);
      const res = await api.inspectWorkflowBundle(obj);
      setParsedBundle(obj);
      setInspectData(res);
      setBStep(2);
    } catch (err) {
      setBError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function executeImport() {
    setBusy(true);
    setBError(null);
    try {
      const res = await api.importWorkflowBundle(parsedBundle, {
        install_tools: installTools,
        conflict_policy: conflictPolicy,
        ...(overrideId.trim() ? { override_workflow_id: overrideId.trim() } : {}),
      });
      setImportResult(res);
      setBStep(3);
      onRefresh();
    } catch (err) {
      setBError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function downloadCurrentJson() {
    const blob = new Blob([jsonText || '{}'], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'workflow-export.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const bundledTools = Array.isArray(inspectData?.['bundledTools']) ? (inspectData?.['bundledTools'] as Array<{ name?: string } | string>) : [];
  const egressHosts = Array.isArray(inspectData?.['networkEgressHosts']) ? (inspectData?.['networkEgressHosts'] as string[]) : [];
  const issues = Array.isArray(inspectData?.['issues']) ? (inspectData?.['issues'] as Array<Record<string, unknown>>) : [];

  return (
    <div class="field-stack" style={{ gap: '14px' }}>
      <div class="inline-card">
        <div class="inline-card-head">
          <strong>{zh ? `内置与官方模板库（${templates.length}）` : `Workflow Templates (${templates.length})`}</strong>
          <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{zh ? '点击载入后可在 Studio 修改 workflowId / 版本再保存，不会覆盖模板' : 'Loads into Studio as editable draft'}</span>
        </div>
        <div class="grid-cards" style={{ marginTop: '10px' }}>
          <PaginatedItems items={templates} renderItem={(t, idx) => (
            <div key={t.id ?? idx} class="entity-card">
              <strong>{t.title || t.name || t.id}</strong>
              {t.version && <div class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>v{t.version} · {t.id}</div>}
              <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>{t.description}</div>
              {t.definition?.nodes && (
                <div style={{ maxHeight: '180px', overflow: 'auto', marginTop: '4px' }}>
                  <WorkflowDag nodes={t.definition.nodes} edges={t.definition.edges} compact />
                </div>
              )}
              <button
                type="button"
                class="pill-btn primary"
                disabled={!t.definition}
                onClick={() => t.definition && onLoadInStudio(JSON.parse(JSON.stringify(t.definition)) as WorkflowDefinitionDoc)}
              >
                {zh ? '载入模板到 Studio' : 'Load into Studio'}
              </button>
            </div>
          )} />
        </div>
      </div>

      <div class="inline-card">
        <div class="inline-card-head">
          <strong>{zh ? 'JSON 导入 / 导出' : 'Import / Export JSON'}</strong>
          <input
            type="file"
            accept=".json,application/json,.kdkwf"
            onChange={async (e) => {
              const file = (e.currentTarget as HTMLInputElement).files?.[0];
              if (file) setJsonText(await file.text());
            }}
          />
        </div>
        <textarea class="field-textarea mono" rows={6} value={jsonText} onInput={(e) => { setJsonText((e.currentTarget as HTMLTextAreaElement).value); setJsonErr(null); }} placeholder='{"workflowId": "custom.flow", ...}' style={{ marginTop: '8px' }} />
        {jsonErr && <div style={{ fontSize: '12px', color: 'var(--err)', marginTop: '4px' }}>{jsonErr}</div>}
        <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '8px' }}>
          <button type="button" class="pill-btn" onClick={downloadCurrentJson}>{zh ? '下载输入框 JSON' : 'Download JSON'}</button>
          <button
            type="button"
            class="pill-btn primary"
            onClick={() => {
              try {
                const parsed = JSON.parse(jsonText) as Record<string, unknown>;
                const candidate: unknown = parsed && typeof parsed === 'object' && parsed['definition'] && typeof parsed['definition'] === 'object'
                  ? parsed['definition']
                  : jsonText;
                const textToParse = typeof candidate === 'string' ? candidate : JSON.stringify(candidate);
                const r = studioJsonParse(textToParse);
                if (!r.ok) { setJsonErr(r.error); return; }
                onLoadInStudio(r.doc);
              } catch (err) {
                setJsonErr(err instanceof Error ? err.message : String(err));
              }
            }}
          >
            {zh ? '导入到 Studio' : 'Import into Studio'}
          </button>
        </div>
      </div>

      <div class="inline-card" data-bundle-wizard="1">
        <div class="inline-card-head">
          <strong>{zh ? 'Bundle (.kdkwf) 导入向导' : 'Bundle Import Wizard'}</strong>
          <span class="status-chip accent">{zh ? `第 ${bStep}/3 步` : `Step ${bStep}/3`}</span>
        </div>
        {bError && <div class="status-chip" style={{ color: 'var(--err)', display: 'block', margin: '8px 0', whiteSpace: 'pre-wrap' }}>{bError}</div>}

        {bStep === 1 && (
          <div class="field-stack" style={{ marginTop: '8px' }}>
            <input type="file" accept=".json,.kdkwf,.kdkwf.json" onChange={async (e) => { const f = (e.currentTarget as HTMLInputElement).files?.[0]; if (f) setBundleText(await f.text()); }} />
            <textarea class="field-textarea mono" rows={7} value={bundleText} onInput={(e) => setBundleText((e.currentTarget as HTMLTextAreaElement).value)} placeholder={zh ? '选择 .kdkwf 文件或粘贴 Bundle JSON…' : 'Pick file or paste bundle JSON…'} />
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button type="button" class="pill-btn primary" disabled={busy || !bundleText.trim()} onClick={() => void inspectBundle()}>{zh ? '下一步：检查 Bundle' : 'Inspect Bundle'}</button>
            </div>
          </div>
        )}

        {bStep === 2 && inspectData && (
          <div class="field-stack" style={{ marginTop: '8px' }}>
            <div class="field-label">Manifest</div>
            <pre style={{ fontSize: '11.5px', maxHeight: '150px', overflow: 'auto' }}>{JSON.stringify(inspectData['manifest'] ?? { ok: inspectData['ok'] }, null, 2)}</pre>
            <div style={{ fontSize: '12.5px' }}>
              {zh ? '内置工具' : 'Bundled tools'}: {bundledTools.length ? bundledTools.map((b) => (typeof b === 'string' ? b : b.name ?? '')).join(', ') : (zh ? '无' : 'none')}
            </div>
            {egressHosts.length > 0 && (
              <div class="status-chip" style={{ color: 'var(--err)' }}>{zh ? '包含外网访问主机：' : 'Network egress hosts: '}{egressHosts.join(', ')}</div>
            )}
            {issues.length > 0 && (
              <div style={{ fontSize: '12px' }}>
                <strong>Issues ({issues.length}):</strong>
                {issues.slice(0, 8).map((iss, idx) => <div key={idx}>{String(iss['code'] ?? '')} {String(iss['message'] ?? JSON.stringify(iss))}</div>)}
              </div>
            )}
            <div class="agent-form-grid">
              <label class="field-group">
                <span class="field-label">conflict_policy</span>
                <select class="field-select" value={conflictPolicy} onChange={(e) => setConflictPolicy((e.currentTarget as HTMLSelectElement).value as typeof conflictPolicy)}>
                  <option value="fail">fail（冲突时报错）</option>
                  <option value="rename_id">rename_id（重命名导入）</option>
                  <option value="bump_version">bump_version（递增版本导入）</option>
                  <option value="skip">skip（跳过冲突项）</option>
                </select>
              </label>
              <label class="field-group">
                <span class="field-label">override_workflow_id（可选）</span>
                <input class="field-input mono" value={overrideId} onInput={(e) => setOverrideId((e.currentTarget as HTMLInputElement).value)} placeholder={zh ? '留空保持原 ID' : 'Optional override ID'} />
              </label>
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <input type="checkbox" checked={installTools} onChange={(e) => setInstallTools((e.currentTarget as HTMLInputElement).checked)} />
              <span>{zh ? '安装/同步 Bundle 内自定义工具（install_tools）' : 'Install bundled custom tools (install_tools)'}</span>
            </label>
            <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
              <button type="button" class="pill-btn" onClick={() => setBStep(1)}>{zh ? '上一步' : 'Back'}</button>
              <button type="button" class="pill-btn primary" disabled={busy} onClick={() => void executeImport()}>{zh ? '确认导入' : 'Import'}</button>
            </div>
          </div>
        )}

        {bStep === 3 && importResult && (
          <div class="field-stack" style={{ marginTop: '8px' }}>
            <pre style={{ fontSize: '11.5px', maxHeight: '240px', overflow: 'auto' }}>{JSON.stringify(importResult, null, 2).slice(0, 6000)}</pre>
            <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
              <button type="button" class="pill-btn" onClick={() => { setBStep(1); setBundleText(''); setInspectData(null); setImportResult(null); setOverrideId(''); }}>
                {zh ? '继续导入其他 Bundle' : 'Import another'}
              </button>
              <button
                type="button"
                class="pill-btn primary"
                onClick={() => {
                  const root = importResult as Record<string, unknown>;
                  const wf = (typeof root['workflowId'] === 'string' && root['workflowId']) ||
                    (root['version'] && typeof root['version'] === 'object' ? String((root['version'] as Record<string, unknown>)['workflowId'] ?? '') : '');
                  if (wf) onOpenCatalogWorkflow(wf);
                }}
              >
                {zh ? '打开导入的工作流' : 'Open imported workflow'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
