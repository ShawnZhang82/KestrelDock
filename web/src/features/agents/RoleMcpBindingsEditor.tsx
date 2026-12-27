import { useState } from 'preact/hooks';
import type { McpServerSummary } from '../../lib/api';
import type { RoleMcpDraft } from './role-form-model';

interface RoleMcpBindingsEditorProps {
  zh: boolean;
  bindings: RoleMcpDraft[];
  mcpServers: McpServerSummary[];
  dataPolicy: string;
  onChange: (next: RoleMcpDraft[]) => void;
}

export function RoleMcpBindingsEditor({ zh, bindings, mcpServers, dataPolicy, onChange }: RoleMcpBindingsEditorProps) {
  const [addServerId, setAddServerId] = useState('');
  const [manualServer, setManualServer] = useState('');
  const [toolDrafts, setToolDrafts] = useState<Record<string, string>>({});

  function patchBinding(idx: number, allow: string[]) {
    onChange(bindings.map((b, i) => (i === idx ? { ...b, allow } : b)));
  }

  function toggleTool(idx: number, toolName: string, checked: boolean) {
    const cur = bindings[idx]?.allow ?? [];
    const nonStar = cur.filter((t) => t !== '*');
    if (checked) patchBinding(idx, Array.from(new Set([...nonStar, toolName])));
    else patchBinding(idx, nonStar.filter((t) => t !== toolName));
  }

  const policyConflicts = bindings.filter((b) => {
    if (dataPolicy !== 'local_only') return false;
    const srv = mcpServers.find((s) => s.id === b.server);
    return srv ? (srv.network_policy ?? 'local_only') !== 'local_only' : false;
  });

  return (
    <div class="field-group">
      <span class="field-label">
        {zh
          ? 'MCP 工具绑定（按 server 设置 allow 白名单；清空工具列表将移除该绑定）'
          : 'MCP bindings (per-server tool allowlist; empty allow removes binding)'}
      </span>
      <div class="field-stack" style={{ gap: '8px' }}>
        {bindings.map((b, idx) => {
          const srv = mcpServers.find((s) => s.id === b.server);
          const discovered = (srv?.cached_tools ?? []).map((t) => t.name).filter(Boolean);
          const isAll = b.allow.includes('*');
          const customAllow = b.allow.filter((t) => t !== '*' && !discovered.includes(t));
          return (
            <div key={b.server} class="inline-card" data-mcp-binding={b.server} style={{ padding: '8px 10px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <strong class="mono" style={{ fontSize: '12.5px' }}>{b.server}</strong>
                <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                  <label style={{ fontSize: '12px', display: 'flex', gap: '4px', alignItems: 'center' }}>
                    <input type="radio" checked={isAll} onChange={() => patchBinding(idx, ['*'])} />
                    <span>{zh ? '全部工具 (*)' : 'All tools (*)'}</span>
                  </label>
                  <label style={{ fontSize: '12px', display: 'flex', gap: '4px', alignItems: 'center' }}>
                    <input
                      type="radio"
                      checked={!isAll}
                      onChange={() => patchBinding(idx, isAll ? [] : b.allow)}
                    />
                    <span>{zh ? '指定工具' : 'Specific tools'}</span>
                  </label>
                  <button
                    type="button"
                    class="pill-btn"
                    style={{ color: 'var(--err)', fontSize: '11px' }}
                    onClick={() => onChange(bindings.filter((_, i) => i !== idx))}
                  >
                    {zh ? '移除' : 'Remove'}
                  </button>
                </div>
              </div>
              {!isAll && (
                <div style={{ marginTop: '6px' }}>
                  {discovered.length === 0 && (
                    <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginBottom: '4px' }}>
                      {zh ? '该 server 暂无缓存工具列表，可手动输入工具名添加。' : 'No cached tools list; add tool names manually.'}
                    </div>
                  )}
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', maxHeight: '150px', overflowY: 'auto' }}>
                    {discovered.map((tool) => (
                      <label key={tool} style={{ fontSize: '11.5px', display: 'flex', gap: '4px', alignItems: 'center' }} title={srv?.cached_tools?.find((t) => t.name === tool)?.description ?? tool}>
                        <input
                          type="checkbox"
                          checked={b.allow.includes(tool)}
                          onChange={(e) => toggleTool(idx, tool, (e.currentTarget as HTMLInputElement).checked)}
                        />
                        <span class="mono">{tool}</span>
                      </label>
                    ))}
                    {customAllow.map((tool) => (
                      <span key={tool} class="status-chip accent mono" style={{ fontSize: '11px' }}>
                        {tool}
                        <button
                          type="button"
                          style={{ border: 'none', background: 'transparent', cursor: 'pointer', marginLeft: '4px', padding: 0, color: 'inherit' }}
                          onClick={() => patchBinding(idx, b.allow.filter((x) => x !== tool))}
                        >
                          ✕
                        </button>
                      </span>
                    ))}
                  </div>
                  {b.allow.length === 0 && (
                    <div style={{ fontSize: '11px', color: 'var(--warn, #c90)', marginTop: '4px' }}>
                      {zh ? '当前工具列表为空，保存时该绑定会被省略。' : 'Empty allow list: binding will be omitted on save.'}
                    </div>
                  )}
                  <div style={{ display: 'flex', gap: '6px', marginTop: '6px' }}>
                    <input
                      class="field-input mono"
                      style={{ flex: 1, fontSize: '12px' }}
                      placeholder={zh ? '输入工具名（如 read_file）' : 'Tool name'}
                      value={toolDrafts[b.server] ?? ''}
                      onInput={(e) => setToolDrafts((prev) => ({ ...prev, [b.server]: (e.currentTarget as HTMLInputElement).value }))}
                    />
                    <button
                      type="button"
                      class="pill-btn"
                      onClick={() => {
                        const t = (toolDrafts[b.server] ?? '').trim();
                        if (!t) return;
                        patchBinding(idx, Array.from(new Set([...b.allow.filter((x) => x !== '*'), t])));
                        setToolDrafts((prev) => ({ ...prev, [b.server]: '' }));
                      }}
                    >
                      + {zh ? '添加工具' : 'Add tool'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '6px' }}>
        <select class="compact-select" value={addServerId} onChange={(e) => setAddServerId((e.currentTarget as HTMLSelectElement).value)}>
          <option value="">{zh ? '选择 MCP Server…' : 'Select MCP server…'}</option>
          {mcpServers.filter((s) => !bindings.some((b) => b.server === s.id)).map((s) => (
            <option key={s.id} value={s.id}>{s.id}{s.network_policy && s.network_policy !== 'local_only' ? ' (egress)' : ''}</option>
          ))}
        </select>
        <input
          class="field-input mono"
          style={{ width: '150px', fontSize: '12px' }}
          placeholder={zh ? '或手动 server ID' : 'Manual server ID'}
          value={manualServer}
          onInput={(e) => setManualServer((e.currentTarget as HTMLInputElement).value)}
        />
        <button
          type="button"
          class="pill-btn"
          disabled={!addServerId && !manualServer.trim()}
          onClick={() => {
            const target = (manualServer.trim() || addServerId).trim();
            if (!target || bindings.some((b) => b.server === target)) return;
            onChange([...bindings, { server: target, allow: ['*'] }]);
            setAddServerId('');
            setManualServer('');
          }}
        >
          + {zh ? '绑定（默认全部工具）' : 'Bind (default *)'}
        </button>
      </div>
      {policyConflicts.length > 0 && (
        <div class="status-chip" style={{ color: 'var(--err)', marginTop: '4px' }}>
          {zh
            ? `当前 data_policy 为 local_only，不能绑定外网 MCP：${policyConflicts.map((b) => b.server).join(', ')}`
            : `local_only policy conflicts with egress MCP servers: ${policyConflicts.map((b) => b.server).join(', ')}`}
        </div>
      )}
    </div>
  );
}
