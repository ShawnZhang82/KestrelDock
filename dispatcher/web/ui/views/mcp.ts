/**
 * Modular Dashboard View — MCP Servers Manager.
 */

export function renderMcpViewMarkup(): string {
  return `
      <main id="mcpView" style="display:none;">
        <section class="sidebar">
          <div class="filters">
            <button id="newMcpBtn" class="primary">+ MCP Server</button>
            <button id="refreshMcpBtn">Refresh</button>
          </div>
          <div class="preset-bar" id="mcpPresetBar"></div>
          <div class="task-list" id="mcpList"><div class="empty">Loading MCP servers...</div></div>
        </section>

        <section class="detail">
          <div class="detail-header">
            <div>
              <strong id="mcpEditorTitle">Global MCP Servers Pool</strong>
              <div class="run-id" id="mcpEditorSub">Configure external MCP servers once (Google Workspace, Office, Blender, Remotion, etc.) and bind tool allowlists per role.</div>
            </div>
            <div id="mcpEditorActions" style="display:flex;gap:8px;"></div>
          </div>
          <div class="detail-body" id="mcpEditorBody">
            <div class="empty">Select an MCP server on the left, click a preset, or click "+ MCP Server".</div>
          </div>
        </section>
      </main>`;
}

export function renderMcpClientScript(): string {
  return `
    async function fetchMcpServers() {
      const res = await fetch('/api/mcp-servers');
      if (res.ok) {
        state.mcpData = await res.json();
        renderMcpPresets();
        renderMcpList();
        renderMcpEditor();
      }
    }

    function parseKvLines(text, sep) {
      const out = {};
      for (const line of String(text || '').split('\\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const idx = trimmed.indexOf(sep);
        if (idx <= 0) continue;
        const k = trimmed.slice(0, idx).trim();
        const v = trimmed.slice(idx + 1).trim();
        if (k) out[k] = v;
      }
      return out;
    }

    function formatKvLines(obj, sep) {
      if (!obj) return '';
      return Object.entries(obj).map(([k, v]) => k + sep + v).join('\\n');
    }

    function renderMcpPresets() {
      const bar = document.getElementById('mcpPresetBar');
      bar.replaceChildren();
      bar.appendChild(el('span', { class: 'run-id', style: 'align-self:center;margin-right:4px;' }, t('mcpPresetHint')));
      for (const p of state.mcpData.presets || []) {
        bar.appendChild(
          el('button', {
            class: 'preset-chip',
            title: p.description,
            onclick: () => {
              state.mcpFormMode = 'new';
              state.selectedMcpId = null;
              state.mcpDraftPreset = p;
              state.mcpBanner = null;
              renderMcpList();
              renderMcpEditor();
            },
          }, '+ [' + p.category + '] ' + p.title)
        );
      }
    }

    function renderMcpList() {
      const list = document.getElementById('mcpList');
      list.replaceChildren();
      const servers = state.mcpData.servers || [];
      if (servers.length === 0) {
        list.appendChild(el('div', { class: 'empty' }, t('mcpEmptyList')));
        return;
      }
      for (const s of servers) {
        const card = el('div', {
          class: 'task-item' + (s.id === state.selectedMcpId && state.mcpFormMode === 'edit' ? ' active' : ''),
          onclick: () => {
            state.selectedMcpId = s.id;
            state.mcpFormMode = 'edit';
            state.mcpDraftPreset = null;
            state.mcpBanner = null;
            renderMcpList();
            renderMcpEditor();
          },
        });
        const head = el('div', { class: 'task-head' });
        head.appendChild(el('strong', {}, s.id));
        const badges = el('div', { style: 'display:flex;gap:4px;align-items:center;' });
        badges.appendChild(
          el('span', { class: 'badge ' + (s.network_policy === 'local_only' ? 'accent' : 'warn') }, s.network_policy)
        );
        badges.appendChild(
          el('span', { class: 'badge ' + (s.enabled ? 'ok' : 'err') }, s.enabled ? t('on') : t('off'))
        );
        head.appendChild(badges);
        card.appendChild(head);
        const endpoint = s.transport === 'stdio'
          ? (s.command || '') + ' ' + (s.args || []).join(' ')
          : (s.url || '');
        card.appendChild(
          el('div', { class: 'run-id' }, s.transport + ' · conc=' + s.max_concurrency + ' · ' + t('mcpToolCount', { count: s.discovered_tool_count || 0 }))
        );
        card.appendChild(el('div', { class: 'task-summary' }, endpoint.trim() || s.description || '-'));
        list.appendChild(card);
      }
    }

    function renderMcpEditor() {
      const titleEl = document.getElementById('mcpEditorTitle');
      const subEl = document.getElementById('mcpEditorSub');
      const actionsEl = document.getElementById('mcpEditorActions');
      const body = document.getElementById('mcpEditorBody');
      actionsEl.replaceChildren();
      body.replaceChildren();

      if (state.mcpBanner) {
        body.appendChild(
          el('div', { class: 'banner ' + (state.mcpBanner.ok ? 'ok' : 'err') }, state.mcpBanner.text)
        );
      }

      if (state.mcpFormMode === 'none') {
        titleEl.textContent = t('mcpManagerTitle');
        subEl.textContent = t('mcpConfigFile') + ': ' + (state.mcpData.config_path || '~/.kestreldock/mcp_servers.yaml');
        body.appendChild(el('div', { class: 'empty' }, t('mcpEmptyEditor')));
        return;
      }

      const isNew = state.mcpFormMode === 'new';
      const existing = isNew ? null : (state.mcpData.servers || []).find((x) => x.id === state.selectedMcpId);
      if (!isNew && !existing) {
        body.appendChild(el('div', { class: 'empty' }, t('mcpEmptyEditor')));
        return;
      }

      const preset = isNew ? state.mcpDraftPreset : null;
      const initial = existing || (preset ? { id: preset.id, ...preset.config } : {
        id: '',
        enabled: true,
        transport: 'stdio',
        description: '',
        command: 'npx',
        args: [],
        network_policy: 'local_only',
        max_concurrency: 2,
        tool_timeout_seconds: 180,
        idle_ttl_seconds: 600,
      });

      titleEl.textContent = isNew ? t('mcpCreateTitle') : t('mcpEditTitle', { id: existing.id });
      subEl.textContent = t('mcpConfigFile') + ': ' + (state.mcpData.config_path || '~/.kestreldock/mcp_servers.yaml');

      const mkMcpField = (parentGrid, label, node, fullWidth = false) => {
        const d = el('div', { class: 'field' + (fullWidth ? ' field-full' : '') });
        d.appendChild(el('label', {}, label));
        d.appendChild(node);
        parentGrid.appendChild(d);
        return node;
      };

      const secMain = el('div', { class: 'form-section' });
      secMain.appendChild(el('div', { class: 'form-section-title' }, t('secBasicInfo')));
      const grid = el('div', { class: 'form-grid' });

      const idInp = el('input', { type: 'text', value: initial.id || '', placeholder: 'blender' });
      if (!isNew) idInp.disabled = true;
      mkMcpField(grid, t('lblMcpId'), idInp);

      const transportSel = el('select', {});
      transportSel.appendChild(el('option', { value: 'stdio' }, state.lang === 'zh' ? 'stdio（本地命令）' : 'stdio (local command)'));
      transportSel.appendChild(el('option', { value: 'streamable_http' }, state.lang === 'zh' ? 'streamable_http（远端 URL）' : 'streamable_http (remote URL)'));
      transportSel.value = initial.transport || 'stdio';
      mkMcpField(grid, t('lblMcpTransport'), transportSel);

      const descInp = el('input', { type: 'text', value: initial.description || '' });
      mkMcpField(grid, t('lblDescription'), descInp, true);

      const netSel = el('select', {});
      netSel.appendChild(el('option', { value: 'local_only' }, 'local_only'));
      netSel.appendChild(el('option', { value: 'allow_egress' }, 'allow_egress'));
      netSel.value = initial.network_policy || 'local_only';
      mkMcpField(grid, t('lblMcpNetwork'), netSel);

      const concInp = el('input', { type: 'number', min: '1', max: '32', value: String(initial.max_concurrency || 2) });
      mkMcpField(grid, t('lblMcpConcurrency'), concInp);

      const timeoutInp = el('input', { type: 'number', min: '5', max: '3600', value: String(initial.tool_timeout_seconds || 180) });
      mkMcpField(grid, t('lblMcpTimeout'), timeoutInp);

      const ttlInp = el('input', { type: 'number', min: '10', max: '86400', value: String(initial.idle_ttl_seconds || 600) });
      mkMcpField(grid, t('lblMcpIdleTtl'), ttlInp);

      secMain.appendChild(grid);
      body.appendChild(secMain);

      const stdioCard = el('div', { class: 'form-section' });
      stdioCard.appendChild(el('div', { class: 'form-section-title' }, t('secStdioTransport')));
      const stdioSection = el('div', { class: 'form-grid' });
      const cmdInp = mkMcpField(stdioSection, t('lblMcpCommand'), el('input', { type: 'text', value: initial.command || '', placeholder: 'uvx' }));
      const argsInp = mkMcpField(stdioSection, t('lblMcpArgs'), el('input', { type: 'text', value: (initial.args || []).join(', '), placeholder: 'blender-mcp' }));
      const cwdInp = mkMcpField(stdioSection, t('lblMcpCwd'), el('input', { type: 'text', value: initial.cwd || '' }), true);
      const envTa = el('textarea', { style: 'min-height:76px;font-family:var(--mono);font-size:12px;' });
      envTa.value = formatKvLines(initial.env, '=');
      mkMcpField(stdioSection, t('lblMcpEnv'), envTa, true);
      stdioCard.appendChild(stdioSection);
      body.appendChild(stdioCard);

      const httpCard = el('div', { class: 'form-section' });
      httpCard.appendChild(el('div', { class: 'form-section-title' }, t('secHttpTransport')));
      const httpSection = el('div', { class: 'form-grid' });
      const urlInp = mkMcpField(httpSection, t('lblMcpUrl'), el('input', { type: 'text', value: initial.url || '', placeholder: 'https://your-mcp-endpoint/mcp' }), true);
      const hdrTa = el('textarea', { style: 'min-height:76px;font-family:var(--mono);font-size:12px;' });
      hdrTa.value = formatKvLines(initial.headers, ': ');
      mkMcpField(httpSection, t('lblMcpHeaders'), hdrTa, true);
      httpCard.appendChild(httpSection);
      body.appendChild(httpCard);

      const syncTransportVis = () => {
        const isStdio = transportSel.value === 'stdio';
        stdioCard.style.display = isStdio ? 'block' : 'none';
        httpCard.style.display = isStdio ? 'none' : 'block';
      };
      transportSel.addEventListener('change', syncTransportVis);
      syncTransportVis();

      actionsEl.appendChild(
        el('button', {
          class: 'primary',
          onclick: async () => {
            const targetId = idInp.value.trim();
            const isStdio = transportSel.value === 'stdio';
            const payload = {
              enabled: existing ? existing.enabled : true,
              transport: transportSel.value,
              description: descInp.value.trim(),
              network_policy: netSel.value,
              max_concurrency: Number.parseInt(concInp.value, 10) || 2,
              tool_timeout_seconds: Number.parseInt(timeoutInp.value, 10) || 180,
              idle_ttl_seconds: Number.parseInt(ttlInp.value, 10) || 600,
              ...(isStdio
                ? {
                    command: cmdInp.value.trim(),
                    args: argsInp.value.split(',').map((s) => s.trim()).filter(Boolean),
                    cwd: cwdInp.value.trim() || undefined,
                    env: parseKvLines(envTa.value, '='),
                  }
                : {
                    url: urlInp.value.trim(),
                    headers: parseKvLines(hdrTa.value, ':'),
                  }),
            };
            const res = await fetch('/api/mcp-servers/' + encodeURIComponent(targetId), {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            });
            const data = await res.json();
            if (!res.ok) {
              state.mcpBanner = { ok: false, text: data.error ? data.error.message : t('msgSaveFailed') };
              renderMcpEditor();
              return;
            }
            state.selectedMcpId = data.server.id;
            state.mcpFormMode = 'edit';
            state.mcpDraftPreset = null;
            state.mcpBanner = { ok: true, text: t('mcpSaved', { id: data.server.id }) };
            await fetchMcpServers();
          },
        }, t('btnSaveMcp'))
      );

      if (existing) {
        const testBtn = el('button', {
          onclick: async () => {
            state.mcpTestingId = existing.id;
            state.mcpBanner = { ok: true, text: t('mcpTesting') };
            renderMcpEditor();
            const res = await fetch('/api/mcp-servers/' + encodeURIComponent(existing.id) + '/test', { method: 'POST' });
            const data = await res.json();
            state.mcpTestingId = null;
            if (res.ok && data.ok) {
              state.mcpBanner = { ok: true, text: t('mcpTestOk', { ms: data.latencyMs, count: (data.tools || []).length }) };
            } else {
              state.mcpBanner = { ok: false, text: t('mcpTestFail', { err: data.error || ('HTTP ' + res.status) }) };
            }
            await fetchMcpServers();
          },
        }, state.mcpTestingId === existing.id ? t('mcpTesting') : t('btnTestMcp'));
        if (state.mcpTestingId === existing.id) testBtn.disabled = true;
        actionsEl.appendChild(testBtn);

        actionsEl.appendChild(
          el('button', {
            onclick: async () => {
              const res = await fetch('/api/mcp-servers/' + encodeURIComponent(existing.id), {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled: !existing.enabled }),
              });
              if (res.ok) {
                state.mcpBanner = { ok: true, text: (existing.enabled ? t('msgDisabled') : t('msgEnabled')) + existing.id };
                await fetchMcpServers();
              }
            },
          }, existing.enabled ? t('btnDisable') : t('btnEnable'))
        );

        actionsEl.appendChild(
          el('button', {
            class: 'danger',
            onclick: async () => {
              if (!confirm(t('confirmDeleteMcp', { id: existing.id }))) return;
              const res = await fetch('/api/mcp-servers/' + encodeURIComponent(existing.id), { method: 'DELETE' });
              if (res.ok) {
                state.selectedMcpId = null;
                state.mcpFormMode = 'none';
                state.mcpBanner = { ok: true, text: t('mcpDeleted', { id: existing.id }) };
                await fetchMcpServers();
              }
            },
          }, t('btnDeleteMcp'))
        );

        // Discovered tools preview
        const tools = existing.cached_tools || [];
        const toolsSec = el('div', { class: 'mcp-bind-box' });
        toolsSec.appendChild(el('strong', {}, t('mcpDiscoveredTools', { count: tools.length })));
        if (tools.length === 0) {
          toolsSec.appendChild(el('div', { class: 'run-id', style: 'margin-top:6px;' }, t('mcpNoDiscoveredTools')));
        } else {
          const tGrid = el('div', { class: 'mcp-tool-list' });
          for (const tool of tools) {
            const card = el('div', { class: 'mcp-tool-item' });
            card.appendChild(el('div', { class: 'mcp-tool-name' }, tool.name));
            if (tool.description) {
              card.appendChild(el('div', { class: 'mcp-tool-desc' }, tool.description));
            }
            tGrid.appendChild(card);
          }
          toolsSec.appendChild(tGrid);
        }
        body.appendChild(toolsSec);
      }
    }`;
}
