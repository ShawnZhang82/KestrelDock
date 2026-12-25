/**
 * Modular Dashboard View — Model Backends, API Key Pools & Capability Bindings.
 */

export function renderBackendsViewMarkup(): string {
  return `
      <main id="backendsView" style="display:none;">
        <section class="sidebar">
          <div class="filters">
            <button id="newBackendBtn" class="primary">+ Backend</button>
            <button id="openBindingsBtn">Bindings &amp; Cloud</button>
            <button id="refreshBackendsBtn">Refresh</button>
          </div>
          <div class="preset-bar" id="backendPresetBar"></div>
          <div class="task-list" id="backendList"><div class="empty">Loading model backends...</div></div>
        </section>

        <section class="detail">
          <div class="detail-header">
            <div>
              <strong id="backendEditorTitle">Model Backends &amp; Cloud API Keys</strong>
              <div class="run-id" id="backendEditorSub">Configure local or cloud OpenAI-compatible model endpoints in ~/.kestreldock/backends.yaml without restarting.</div>
            </div>
            <div id="backendEditorActions" style="display:flex;gap:8px;"></div>
          </div>
          <div class="detail-body" id="backendEditorBody">
            <div class="empty">Select a backend on the left, pick a preset, or configure Capability Bindings &amp; Cloud Role Policy.</div>
          </div>
        </section>
      </main>`;
}

export function renderBackendsClientScript(): string {
  return `
    // ---- Model Backends & Cloud API Keys View ----
    function esc(str) {
      return String(str == null ? '' : str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    const BACKEND_PRESETS = [
      { name: 'nvidia_nim', label: 'NVIDIA NIM', driver: 'openai_compat', base_url: 'https://integrate.api.nvidia.com/v1', api_key_env: 'NVIDIA_API_KEY', is_local: false },
      { name: 'groq', label: 'Groq', driver: 'openai_compat', base_url: 'https://api.groq.com/openai/v1', api_key_env: 'GROQ_API_KEY', is_local: false },
      { name: 'openai', label: 'OpenAI', driver: 'openai_compat', base_url: 'https://api.openai.com/v1', api_key_env: 'OPENAI_API_KEY', is_local: false },
      { name: 'deepseek', label: 'DeepSeek', driver: 'openai_compat', base_url: 'https://api.deepseek.com/v1', api_key_env: 'DEEPSEEK_API_KEY', is_local: false },
      { name: 'gemini_cloud', label: 'Gemini', driver: 'openai_compat', base_url: 'https://generativelanguage.googleapis.com/v1beta/openai', api_key_env: 'GEMINI_API_KEY', is_local: false },
      { name: 'openrouter', label: 'OpenRouter', driver: 'openai_compat', base_url: 'https://openrouter.ai/api/v1', api_key_env: 'OPENROUTER_API_KEY', is_local: false },
      { name: 'local_openai', label: 'Local / oMLX', driver: 'openai_compat', base_url: 'http://127.0.0.1:8080/v1', api_key_env: '', is_local: true },
    ];
    let backendsData = null;
    let selectedBackendName = null;
    let backendsSubMode = 'bindings';
    const backendModelsCache = {};
    const backendModelsLoading = {};

    function mergeDiscoveredModels(backendName, models) {
      if (!backendName || !Array.isArray(models) || models.length === 0) return;
      backendModelsCache[backendName] = Array.from(new Set(models.map((m) => String(m).trim()).filter(Boolean))).sort();
    }

    async function fetchModelsForBackend(backendName) {
      if (!backendName || backendModelsLoading[backendName]) return backendModelsCache[backendName] || [];
      backendModelsLoading[backendName] = true;
      try {
        const res = await fetch('/api/backends/' + encodeURIComponent(backendName) + '/test', { method: 'POST' });
        const data = await res.json();
        if (data && data.ok && Array.isArray(data.models)) {
          mergeDiscoveredModels(backendName, data.models);
        }
        return backendModelsCache[backendName] || [];
      } catch {
        return backendModelsCache[backendName] || [];
      } finally {
        backendModelsLoading[backendName] = false;
      }
    }

    async function fetchBackends(probe) {
      try {
        const res = await fetch('/api/backends' + (probe ? '?probe=1' : ''));
        if (!res.ok) throw new Error('HTTP ' + res.status);
        backendsData = await res.json();
        for (const b of (backendsData.backends || [])) {
          if (b.health && b.health.ok && Array.isArray(b.health.models) && b.health.models.length > 0) {
            mergeDiscoveredModels(b.name, b.health.models);
          }
        }
        document.getElementById('cntBackends').textContent = String((backendsData.backends || []).length);
        renderBackendPresets();
        renderBackendsList();
        if (state.viewMode === 'roles' && state.roleFormMode === 'edit_role') {
          renderRoleEditor();
        }
        if (state.viewMode === 'agents' && state.agentsSubView === 'route') {
          renderAgentsView();
        }
        if (backendsSubMode === 'editor' && selectedBackendName) {
          const found = (backendsData.backends || []).find((b) => b.name === selectedBackendName);
          if (found) renderBackendEditor(found, false);
          else renderBindingsEditor();
        } else {
          renderBindingsEditor();
        }
      } catch (err) {
        const list = document.getElementById('backendList');
        if (list) list.replaceChildren(el('div', { class: 'empty' }, t('backendLoadFailed') + String(err)));
      }
    }

    function renderBackendPresets() {
      const bar = document.getElementById('backendPresetBar');
      bar.replaceChildren();
      for (const p of BACKEND_PRESETS) {
        const btn = document.createElement('button');
        btn.className = 'preset-chip';
        btn.type = 'button';
        btn.textContent = '+ ' + p.label;
        btn.addEventListener('click', () => {
          backendsSubMode = 'editor';
          selectedBackendName = p.name;
          renderBackendEditor({
            name: p.name,
            driver: p.driver,
            base_url: p.base_url,
            health_check: '/v1/models',
            is_local: p.is_local,
            api_key_env: p.api_key_env,
            has_api_key: false,
            api_key_masked: '',
            source: 'user',
          }, true);
        });
        bar.appendChild(btn);
      }
    }

    function renderBackendsList() {
      const list = document.getElementById('backendList');
      const items = (backendsData && backendsData.backends) || [];
      list.replaceChildren();
      if (!items.length) {
        list.appendChild(el('div', { class: 'empty' }, t('backendsEmptyList')));
        return;
      }
      for (const b of items) {
        const card = el('div', {
          class: 'task-item' + (backendsSubMode === 'editor' && selectedBackendName === b.name ? ' active' : ''),
          onclick: () => {
            backendsSubMode = 'editor';
            selectedBackendName = b.name;
            renderBackendsList();
            renderBackendEditor(b, false);
          },
        });
        const scopeBadge = b.is_local ? t('backendLocal') : t('backendCloud');
        const keyInfo = b.api_key_env
          ? ('ENV:' + b.api_key_env + ' (' + (b.api_key_env_set ? t('backendEnvSet') : t('backendEnvUnset')) + ')')
          : (b.has_api_key ? ('KEY:' + b.api_key_masked) : t('backendNoKey'));
        const healthBadge = b.health
          ? (b.health.ok ? (' · OK ' + b.health.latencyMs + 'ms') : (' · ' + t('nodeOffline')))
          : '';
        const head = el('div', { class: 'task-head' });
        head.appendChild(el('strong', {}, b.name));
        head.appendChild(el('span', { class: 'badge ' + (b.is_local ? 'ok' : 'accent') }, scopeBadge));
        card.appendChild(head);
        card.appendChild(el('div', { class: 'task-meta' }, b.driver + ' · ' + b.base_url));
        card.appendChild(el('div', { class: 'task-meta' }, keyInfo + ' · ' + b.source + healthBadge));
        list.appendChild(card);
      }
    }

    function renderBackendEditor(b, isNew) {
      document.getElementById('backendEditorTitle').textContent = isNew
        ? t('backendAddTitle')
        : t('backendEditTitle', { name: b.name });
      document.getElementById('backendEditorSub').textContent = t('backendSavedSub', {
        path: (backendsData && backendsData.config_path) || '~/.kestreldock/backends.yaml',
      });
      const actions = document.getElementById('backendEditorActions');
      actions.replaceChildren();
      if (!isNew && (b.source === 'user' || b.source === 'override')) {
        actions.appendChild(
          el('button', {
            type: 'button',
            class: 'danger',
            onclick: async () => {
              const res = await fetch('/api/backends/' + encodeURIComponent(b.name), { method: 'DELETE' });
              const data = await res.json();
              if (!res.ok) {
                showToast((data.error && data.error.message) || t('msgFailed'), 'err');
                return;
              }
              backendsSubMode = 'bindings';
              selectedBackendName = null;
              await fetchBackends(false);
            },
          }, b.source === 'override' ? t('btnResetProfile') : t('btnDelete'))
        );
      }

      const drivers = (backendsData && backendsData.available_drivers) || [
        'openai_compat', 'llamacpp_openai', 'omlx_openai', 'vllm_openai', 'sglang_openai'
      ];

      const body = document.getElementById('backendEditorBody');
      body.replaceChildren();

      const sec = el('div', { class: 'form-section' });
      sec.appendChild(el('div', { class: 'form-section-title' }, t('secConnectionAuth')));
      const grid = el('div', { class: 'form-grid' });
      const mkBe = (label, node, fullWidth = false) => {
        const d = el('div', { class: 'field' + (fullWidth ? ' field-full' : '') });
        d.appendChild(el('label', {}, label));
        d.appendChild(node);
        grid.appendChild(d);
        return node;
      };

      const nameInp = el('input', { id: 'beName', type: 'text', value: b.name || '', placeholder: 'e.g. cloud_primary' });
      if (!isNew) nameInp.readOnly = true;
      mkBe(t('lblBackendName'), nameInp);

      const driverSel = el('select', { id: 'beDriver' });
      for (const d of drivers) {
        const opt = el('option', { value: d }, d);
        if (d === b.driver) opt.selected = true;
        driverSel.appendChild(opt);
      }
      mkBe(t('lblBackendDriver'), driverSel);

      const urlInp = mkBe(t('lblBackendUrl'), el('input', { id: 'beBaseUrl', type: 'text', value: b.base_url || '', placeholder: 'https://api.openai.com/v1' }), true);
      const apiKeyInp = mkBe(t('lblBackendApiKey', { masked: b.api_key_masked || t('backendNoKey') }), el('input', { id: 'beApiKey', type: 'password', value: '', placeholder: 'sk-...', autocomplete: 'off' }));
      const apiKeyEnvInp = mkBe(t('lblBackendApiKeyEnv'), el('input', { id: 'beApiKeyEnv', type: 'text', value: b.api_key_env || '', placeholder: 'OPENAI_API_KEY' }));
      const healthInp = mkBe(t('lblBackendHealthPath'), el('input', { id: 'beHealthCheck', type: 'text', value: b.health_check || '/v1/models' }), true);
      sec.appendChild(grid);

      const checks = el('div', { class: 'form-check-row', style: 'margin-top:12px;' });
      const isLocalChk = el('input', { id: 'beIsLocal', type: 'checkbox' });
      isLocalChk.checked = Boolean(b.is_local);
      const isLocalLbl = el('label', { class: 'tool-check' });
      isLocalLbl.appendChild(isLocalChk);
      isLocalLbl.appendChild(el('span', {}, t('lblBackendIsLocal')));
      checks.appendChild(isLocalLbl);

      const compatTemplateChk = el('input', { id: 'beCompatTemplate', type: 'checkbox' });
      compatTemplateChk.checked = Boolean(b.compat ? b.compat.send_chat_template_kwargs : b.is_local);
      const compatLbl = el('label', { class: 'tool-check' });
      compatLbl.appendChild(compatTemplateChk);
      compatLbl.appendChild(el('span', {}, state.lang === 'zh' ? '发送 chat_template_kwargs' : 'Send chat_template_kwargs'));
      checks.appendChild(compatLbl);

      const probeEnabledChk = el('input', { id: 'beProbeEnabled', type: 'checkbox' });
      probeEnabledChk.checked = Boolean(b.probe && b.probe.enabled);
      const probeLbl = el('label', { class: 'tool-check' });
      probeLbl.appendChild(probeEnabledChk);
      probeLbl.appendChild(el('span', {}, state.lang === 'zh' ? '启用定时探活(仅已启用模型)' : 'Background probe (enabled models only)'));
      checks.appendChild(probeLbl);

      let clearChk = null;
      if (!isNew && b.has_api_key) {
        clearChk = el('input', { id: 'beClearApiKey', type: 'checkbox' });
        const clearLbl = el('label', { class: 'tool-check' });
        clearLbl.appendChild(clearChk);
        clearLbl.appendChild(el('span', {}, t('lblBackendClearKey')));
        checks.appendChild(clearLbl);
      }
      sec.appendChild(checks);

      // P22.5: Multi-API-Key Pool editor
      const keyPoolSec = el('div', { class: 'form-section' });
      const keyStrategySel = el('select', { id: 'beKeyStrategy', style: 'max-width:160px;' },
        el('option', { value: 'round_robin', ...(b.key_strategy !== 'failover' ? { selected: 'selected' } : {}) }, 'round_robin'),
        el('option', { value: 'failover', ...(b.key_strategy === 'failover' ? { selected: 'selected' } : {}) }, 'failover'),
      );
      const keyPoolEntries = Array.isArray(b.api_keys)
        ? b.api_keys.map((k) => ({
            id: k.id || 'key',
            label: k.label || k.id || '',
            api_key: '',
            api_key_masked: k.api_key_masked || '',
            api_key_env: k.api_key_env || '',
            enabled: k.enabled !== false,
          }))
        : [];
      const keyHealthById = new Map(
        (((backendsData && backendsData.pool_health && backendsData.pool_health.keys) || []).filter((k) => k.backend === b.name))
          .map((k) => [k.key_id, k]),
      );
      const keyRowsHost = el('div', { style: 'display:grid;gap:6px;margin-top:8px;' });
      const renderKeyPoolRows = () => {
        keyRowsHost.replaceChildren();
        if (keyPoolEntries.length === 0) {
          keyRowsHost.appendChild(el('div', { class: 'run-id' }, state.lang === 'zh'
            ? '未配置多 Key 池（当前使用上方单个 API Key）。点击「+ 添加 Key」可配置多 Key 轮询与 429 自动冷却。'
            : 'No multi-key pool configured (using single key above). Click "+ Add Key" for rotation and 429 cooldown.'));
          return;
        }
        keyPoolEntries.forEach((entry, idx) => {
          const kh = keyHealthById.get(entry.id);
          const row = el('div', { style: 'display:grid;grid-template-columns:110px 1fr 1fr auto auto auto;gap:6px;align-items:center;' });
          const idInp = el('input', { type: 'text', value: entry.id, placeholder: 'key-1' });
          idInp.addEventListener('input', () => { entry.id = idInp.value.trim(); });
          const secInp = el('input', { type: 'password', value: entry.api_key, placeholder: entry.api_key_masked || 'nvapi-... / sk-...', autocomplete: 'off' });
          secInp.addEventListener('input', () => { entry.api_key = secInp.value; });
          const envInp = el('input', { type: 'text', value: entry.api_key_env, placeholder: 'ENV_VAR (optional)' });
          envInp.addEventListener('input', () => { entry.api_key_env = envInp.value.trim(); });
          const enChk = el('input', { type: 'checkbox', title: 'Enabled' });
          enChk.checked = entry.enabled !== false;
          enChk.addEventListener('change', () => { entry.enabled = enChk.checked; });
          const badge = el('span', { class: 'badge ' + (kh && kh.status === 'healthy' ? 'ok' : (kh && kh.status !== 'disabled' ? 'warn' : '')) },
            kh ? kh.status : (entry.enabled ? 'ready' : 'disabled'));
          const rmBtn = el('button', {
            type: 'button',
            class: 'wf-mini-btn danger',
            onclick: () => {
              keyPoolEntries.splice(idx, 1);
              renderKeyPoolRows();
            },
          }, '✕');
          row.appendChild(idInp);
          row.appendChild(secInp);
          row.appendChild(envInp);
          row.appendChild(enChk);
          row.appendChild(badge);
          row.appendChild(rmBtn);
          keyRowsHost.appendChild(row);
        });
      };
      const keyPoolHead = el('div', { class: 'form-section-title' });
      keyPoolHead.appendChild(el('span', {}, state.lang === 'zh' ? '多 API Key 池与轮询策略' : 'Multi-API-Key Pool & Rotation'));
      const keyPoolActions = el('div', { style: 'display:flex;gap:6px;align-items:center;' });
      keyPoolActions.appendChild(keyStrategySel);
      keyPoolActions.appendChild(el('button', {
        type: 'button',
        class: 'wf-mini-btn',
        onclick: () => {
          keyPoolEntries.push({
            id: 'key-' + (keyPoolEntries.length + 1),
            label: 'key-' + (keyPoolEntries.length + 1),
            api_key: '',
            api_key_masked: '',
            api_key_env: '',
            enabled: true,
          });
          renderKeyPoolRows();
        },
      }, state.lang === 'zh' ? '+ 添加 Key' : '+ Add Key'));
      keyPoolHead.appendChild(keyPoolActions);
      keyPoolSec.appendChild(keyPoolHead);
      keyPoolSec.appendChild(keyRowsHost);
      renderKeyPoolRows();

      const btnBar = el('div', { class: 'cp-actions', style: 'margin-top:6px;' });
      const statusMsg = el('span', { id: 'beStatusMsg', class: 'run-id' });
      const collectPayload = () => ({
        driver: driverSel.value,
        base_url: urlInp.value.trim(),
        api_key: apiKeyInp.value,
        api_key_env: apiKeyEnvInp.value.trim() || undefined,
        clear_api_key: Boolean(clearChk && clearChk.checked),
        key_strategy: keyStrategySel.value,
        ...(keyPoolEntries.length > 0
          ? {
              api_keys: keyPoolEntries
                .filter((k) => k.id && k.id.trim())
                .map((k) => ({
                  id: k.id.trim(),
                  label: k.label || k.id.trim(),
                  ...(k.api_key ? { api_key: k.api_key } : {}),
                  ...(k.api_key_env ? { api_key_env: k.api_key_env } : {}),
                  enabled: k.enabled !== false,
                })),
            }
          : { api_keys: [] }),
        compat: {
          send_chat_template_kwargs: compatTemplateChk.checked,
          send_response_format: true,
        },
        probe: {
          enabled: probeEnabledChk.checked,
          interval_seconds: (b.probe && b.probe.interval_seconds) || 600,
          skip_if_recently_used_sec: (b.probe && b.probe.skip_if_recently_used_sec) || 300,
          check_tool_calling: true,
          timeout_ms: (b.probe && b.probe.timeout_ms) || 10000,
        },
        health_check: healthInp.value.trim() || '/v1/models',
        is_local: isLocalChk.checked,
      });

      const modelsSec = el('div', { class: 'form-section' });
      const modelsHeadTitle = el('span', {}, '');
      const modelsFilterInp = el('input', {
        type: 'search',
        class: 'model-filter-inp',
        style: 'max-width:200px;',
        placeholder: t('modelsFilterPlaceholder'),
      });
      const probeEnabledModelsBtn = el('button', {
        type: 'button',
        class: 'wf-mini-btn',
        disabled: isNew,
        onclick: async () => {
          const targetBackend = nameInp.value.trim();
          if (!targetBackend) return;
          probeEnabledModelsBtn.disabled = true;
          try {
            const res = await fetch('/api/backends/' + encodeURIComponent(targetBackend) + '/models/probe', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ force: true, check_tools: true }),
            });
            const data = await res.json();
            if (res.ok && data.summary) {
              showToast((state.lang === 'zh' ? '已探活模型数：' : 'Probed models: ') + data.summary.probed, 'ok');
              await fetchBackends(false);
            } else {
              showToast((data.error && data.error.message) || t('msgFailed'), 'err');
            }
          } finally {
            probeEnabledModelsBtn.disabled = false;
          }
        },
      }, state.lang === 'zh' ? '⚡ 探活已启用模型' : '⚡ Probe Enabled');
      const modelsHead = el('div', { class: 'form-section-title' });
      modelsHead.appendChild(modelsHeadTitle);
      const modelsHeadRight = el('div', { style: 'display:flex;gap:6px;align-items:center;' });
      modelsHeadRight.appendChild(modelsFilterInp);
      modelsHeadRight.appendChild(probeEnabledModelsBtn);
      modelsHead.appendChild(modelsHeadRight);
      modelsSec.appendChild(modelsHead);
      const modelsListWrap = el('div', { class: 'model-catalog-list' });
      modelsSec.appendChild(modelsListWrap);

      const capSlotOptions = Array.from(
        new Set(['coding_fast', 'coding_deep', 'general_research', 'vision_inspect', ...Object.keys((backendsData && backendsData.capability_bindings) || {})])
      );

      const configuredModelMap = new Map(((b.models || [])).map((m) => [m.id, m]));
      const modelHealthMap = new Map(
        (((backendsData && backendsData.pool_health && backendsData.pool_health.models) || []).filter((m) => m.backend === b.name))
          .map((m) => [m.model_id, m]),
      );

      let currentDiscoveredModels = Array.from(new Set([
        ...((b.health && Array.isArray(b.health.models)) ? b.health.models : []),
        ...(backendModelsCache[b.name] || []),
        ...((b.models || []).map((m) => m.id)),
        ...Array.from(modelHealthMap.keys()),
      ])).sort();

      const renderDiscoveredModelsList = () => {
        modelsHeadTitle.textContent = t('modelsDiscoveredTitle', { count: currentDiscoveredModels.length });
        modelsListWrap.replaceChildren();
        const q = modelsFilterInp.value.trim().toLowerCase();
        const filtered = q
          ? currentDiscoveredModels.filter((m) => m.toLowerCase().includes(q))
          : currentDiscoveredModels;
        if (currentDiscoveredModels.length === 0) {
          modelsListWrap.appendChild(el('div', { class: 'run-id' }, t('modelsEmptyHint')));
          return;
        }
        if (filtered.length === 0) {
          modelsListWrap.appendChild(el('div', { class: 'run-id' }, '-'));
          return;
        }
        for (const modelId of filtered) {
          const cfgModel = configuredModelMap.get(modelId);
          const mh = modelHealthMap.get(modelId);
          const isEnabled = cfgModel ? cfgModel.enabled !== false : true;
          const row = el('div', { class: 'model-catalog-row' });

          const left = el('div', { style: 'display:flex;gap:8px;align-items:center;min-width:0;' });
          const toggleChk = el('input', { type: 'checkbox', title: state.lang === 'zh' ? '启用/关闭该模型' : 'Enable/disable model' });
          toggleChk.checked = isEnabled;
          toggleChk.disabled = isNew;
          toggleChk.addEventListener('change', async () => {
            const targetBackend = nameInp.value.trim();
            if (!targetBackend) return;
            const res = await fetch('/api/backends/' + encodeURIComponent(targetBackend) + '/models/' + encodeURIComponent(modelId), {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ enabled: toggleChk.checked }),
            });
            if (res.ok) {
              showToast(modelId + ': ' + (toggleChk.checked ? 'enabled' : 'disabled'), 'ok');
              await fetchBackends(false);
            } else {
              toggleChk.checked = !toggleChk.checked;
              const errData = await res.json().catch(() => ({}));
              showToast((errData.error && errData.error.message) || t('msgFailed'), 'err');
            }
          });
          left.appendChild(toggleChk);
          left.appendChild(el('span', { class: 'model-catalog-id' }, modelId));
          if (mh) {
            const stText = mh.status + (mh.latency_ms !== null ? (' ' + mh.latency_ms + 'ms') : '') +
              (mh.supports_tools === true ? ' · tools✓' : (mh.supports_tools === false ? ' · tools✗' : ''));
            const badgeCls = mh.status === 'healthy' ? 'ok' : (mh.status === 'disabled' ? '' : (mh.status === 'untested' ? '' : 'warn'));
            left.appendChild(el('span', { class: 'badge ' + badgeCls }, stText));
          }
          row.appendChild(left);

          const probeOneBtn = el('button', {
            type: 'button',
            class: 'wf-mini-btn',
            disabled: isNew || !isEnabled,
            onclick: async () => {
              const targetBackend = nameInp.value.trim();
              if (!targetBackend) return;
              probeOneBtn.disabled = true;
              try {
                const res = await fetch('/api/backends/' + encodeURIComponent(targetBackend) + '/models/probe', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ model_id: modelId, force: true, check_tools: true }),
                });
                const data = await res.json();
                if (res.ok) {
                  const hit = data.summary && data.summary.results && data.summary.results[0];
                  showToast(modelId + ': ' + (hit ? (hit.status + (hit.latency_ms !== null ? ' ' + hit.latency_ms + 'ms' : '')) : 'probed'), hit && hit.status === 'healthy' ? 'ok' : 'warn');
                  await fetchBackends(false);
                } else {
                  showToast((data.error && data.error.message) || t('msgFailed'), 'err');
                }
              } finally {
                probeOneBtn.disabled = false;
              }
            },
          }, state.lang === 'zh' ? '探活' : 'Probe');

          const slotSel = el('select', { class: 'cp-inline-select', style: 'min-block-size:26px;padding:2px 6px;font-size:11.5px;' });
          for (const cap of capSlotOptions) {
            slotSel.appendChild(el('option', { value: cap }, cap));
          }
          const bindBtn = el('button', {
            type: 'button',
            class: 'wf-mini-btn primary',
            disabled: isNew,
            onclick: async () => {
              const targetBackend = nameInp.value.trim();
              if (!targetBackend) return;
              const existingBindings = (backendsData && backendsData.capability_bindings) || {};
              const nextPayload = {};
              for (const [ck, cv] of Object.entries(existingBindings)) {
                if (cv && cv.backend && cv.model_id) {
                  nextPayload[ck] = {
                    backend: cv.backend,
                    model_id: cv.model_id,
                    ...(cv.reasoning_mode ? { reasoning_mode: cv.reasoning_mode } : {}),
                    ...(Array.isArray(cv.fallbacks) && cv.fallbacks.length ? { fallbacks: cv.fallbacks } : {}),
                  };
                }
              }
              const prevSlot = existingBindings[slotSel.value];
              nextPayload[slotSel.value] = {
                backend: targetBackend,
                model_id: modelId,
                ...(prevSlot && Array.isArray(prevSlot.fallbacks) && prevSlot.fallbacks.length ? { fallbacks: prevSlot.fallbacks } : {}),
              };
              const res = await fetch('/api/backends/config', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ capability_bindings: nextPayload }),
              });
              if (res.ok) {
                showToast(t('modelsBindOk', { cap: slotSel.value, backend: targetBackend, model: modelId }), 'ok');
                await fetchBackends(false);
              } else {
                const errData = await res.json().catch(() => ({}));
                showToast((errData.error && errData.error.message) || t('msgSaveFailed'), 'err');
              }
            },
          }, t('modelsQuickBind'));
          const right = el('div', { style: 'display:flex;gap:6px;align-items:center;' });
          right.appendChild(probeOneBtn);
          right.appendChild(slotSel);
          right.appendChild(bindBtn);
          row.appendChild(right);
          modelsListWrap.appendChild(row);
        }
      };
      modelsFilterInp.addEventListener('input', renderDiscoveredModelsList);

      btnBar.appendChild(
        el('button', {
          id: 'beTestBtn',
          type: 'button',
          onclick: async () => {
            statusMsg.textContent = t('backendTesting');
            const targetName = nameInp.value.trim();
            const res = await fetch('/api/backends/test', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: targetName, ...collectPayload() }),
            });
            const data = await res.json();
            if (data.ok) {
              const foundModels = Array.isArray(data.models) ? data.models : [];
              if (targetName) mergeDiscoveredModels(targetName, foundModels);
              currentDiscoveredModels = Array.from(new Set([...currentDiscoveredModels, ...foundModels])).sort();
              renderDiscoveredModelsList();
              statusMsg.textContent = 'OK (' + data.latencyMs + 'ms) · ' + t('backendModelsCount', { count: foundModels.length });
            } else {
              statusMsg.textContent = t('backendFailedPrefix') + (data.error || 'unreachable');
            }
          },
        }, t('btnTestConn') + ' / ' + t('btnFetchModels'))
      );

      btnBar.appendChild(
        el('button', {
          id: 'beSaveBtn',
          type: 'button',
          class: 'primary',
          onclick: async () => {
            const name = nameInp.value.trim();
            if (!name) { statusMsg.textContent = t('backendNameRequired'); return; }
            statusMsg.textContent = t('backendSaving');
            const res = await fetch('/api/backends/' + encodeURIComponent(name), {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(collectPayload()),
            });
            const data = await res.json();
            if (!res.ok) {
              statusMsg.textContent = ((data.error && data.error.message) || t('msgSaveFailed'));
              return;
            }
            selectedBackendName = name;
            statusMsg.textContent = t('backendSavedOk');
            showToast(t('backendSavedOk'), 'ok');
            await fetchBackends(false);
          },
        }, t('btnSaveBackend'))
      );
      btnBar.appendChild(statusMsg);
      sec.appendChild(btnBar);
      body.appendChild(sec);
      body.appendChild(keyPoolSec);
      renderDiscoveredModelsList();
      body.appendChild(modelsSec);
    }

    function renderBindingsEditor() {
      backendsSubMode = 'bindings';
      document.getElementById('backendEditorTitle').textContent = t('bindingsTitle');
      document.getElementById('backendEditorSub').textContent = t('bindingsSub');
      document.getElementById('backendEditorActions').replaceChildren();

      const backends = (backendsData && backendsData.backends) || [];
      const bindings = (backendsData && backendsData.capability_bindings) || {};
      const allowCloud = Boolean(backendsData && backendsData.allow_cloud_for_builtin_roles);
      const caps = Array.from(new Set(['coding_fast', 'coding_deep', 'general_research', 'vision_inspect', ...Object.keys(bindings)]));

      const body = document.getElementById('backendEditorBody');
      body.replaceChildren();

      const policySec = el('div', { class: 'form-section' });
      const allowLbl = el('label', { style: 'display:flex;align-items:flex-start;gap:10px;cursor:pointer;' });
      const allowChk = el('input', { id: 'allowCloudBuiltinChk', type: 'checkbox', style: 'margin-top:3px;' });
      allowChk.checked = allowCloud;
      const allowText = el('span', {});
      allowText.appendChild(el('strong', {}, t('bindingsAllowCloudTitle')));
      allowText.appendChild(el('div', { class: 'run-id', style: 'margin-top:4px;line-height:1.45;font-family:var(--sans);' }, t('bindingsAllowCloudDesc')));
      allowLbl.appendChild(allowChk);
      allowLbl.appendChild(allowText);
      policySec.appendChild(allowLbl);
      body.appendChild(policySec);

      const slotsSec = el('div', { class: 'form-section' });
      const slotsTitleRow = el('div', { class: 'form-section-title' });
      slotsTitleRow.appendChild(el('span', {}, t('bindingsSlotsTitle')));
      slotsTitleRow.appendChild(
        el('button', {
          type: 'button',
          class: 'wf-mini-btn',
          onclick: () => fetchBackends(true),
        }, '↻ ' + t('btnProbeAll'))
      );
      slotsSec.appendChild(slotsTitleRow);

      const rowsWrap = el('div', { style: 'display:grid;gap:4px;margin-bottom:14px;' });
      const slotControls = [];
      for (const cap of caps) {
        const cur = bindings[cap] || { backend: (backends[0] && backends[0].name) || '', model_id: '', reasoning_mode: 'off' };
        const row = el('div', { class: 'cap-binding-row' });
        row.appendChild(el('code', { style: 'font-family:var(--mono);font-size:12px;color:var(--accent);font-weight:600;padding-top:8px;' }, cap));

        const bSel = el('select', { class: 'cap-backend-sel', 'data-cap': cap });
        for (const b of backends) {
          const cnt = (backendModelsCache[b.name] || []).length;
          const cntStr = cnt > 0 ? (' · ' + cnt) : '';
          const opt = el('option', { value: b.name }, b.name + ' (' + (b.is_local ? t('backendLocal') : t('backendCloud')) + cntStr + ')');
          if (b.name === cur.backend) opt.selected = true;
          bSel.appendChild(opt);
        }

        const pickerCell = el('div', { class: 'model-picker-cell' });
        const filterInp = el('input', {
          type: 'search',
          class: 'model-filter-inp',
          placeholder: t('modelsFilterPlaceholder'),
          style: 'display:none;',
        });
        const pickerRow = el('div', { class: 'model-picker-row' });
        const mSel = el('select', { class: 'cap-model-sel', 'data-cap': cap });
        const mInp = el('input', {
          type: 'text',
          class: 'cap-model-inp',
          'data-cap': cap,
          value: cur.model_id || '',
          placeholder: 'model_id (e.g. gpt-4o-mini)',
        });
        const fetchBtn = el('button', {
          type: 'button',
          class: 'wf-mini-btn',
          title: t('btnFetchModels'),
          style: 'min-block-size:34px;padding:0 9px;flex-shrink:0;',
        }, '↻');

        let forceCustom = false;
        const syncModelOptions = () => {
          const bName = bSel.value;
          const allModels = backendModelsCache[bName] || [];
          const q = filterInp.value.trim().toLowerCase();
          const filtered = q ? allModels.filter((m) => m.toLowerCase().includes(q)) : allModels;
          const curVal = mInp.value.trim();

          if (allModels.length > 0 && !forceCustom) {
            filterInp.style.display = allModels.length > 10 ? 'block' : 'none';
            mSel.style.display = 'block';
            mInp.style.display = 'none';
            mSel.replaceChildren();
            if (!curVal) {
              mSel.appendChild(el('option', { value: '' }, t('modelsSelectPlaceholder')));
            }
            const hasCurInList = curVal && filtered.includes(curVal);
            if (curVal && !hasCurInList) {
              mSel.appendChild(el('option', { value: curVal }, curVal + ' (current)'));
            }
            for (const m of filtered) {
              mSel.appendChild(el('option', { value: m }, m));
            }
            mSel.appendChild(el('option', { value: '__custom__' }, '✎ ' + t('modelsCustomOption')));
            mSel.value = curVal || (filtered[0] || '');
            if (mSel.value && mSel.value !== '__custom__') {
              mInp.value = mSel.value;
            }
          } else {
            filterInp.style.display = 'none';
            mSel.style.display = 'none';
            mInp.style.display = 'block';
          }
        };

        mSel.addEventListener('change', () => {
          if (mSel.value === '__custom__') {
            forceCustom = true;
            syncModelOptions();
            mInp.focus();
          } else {
            mInp.value = mSel.value;
          }
        });
        filterInp.addEventListener('input', syncModelOptions);
        fetchBtn.addEventListener('click', async () => {
          const bName = bSel.value;
          if (!bName) return;
          fetchBtn.disabled = true;
          fetchBtn.textContent = '...';
          forceCustom = false;
          const fetched = await fetchModelsForBackend(bName);
          fetchBtn.disabled = false;
          fetchBtn.textContent = '↻';
          if (fetched.length > 0) {
            showToast(bName + ': ' + t('backendModelsCount', { count: fetched.length }), 'ok');
          }
          syncModelOptions();
        });
        bSel.addEventListener('change', async () => {
          forceCustom = false;
          filterInp.value = '';
          const bName = bSel.value;
          if (bName && !(backendModelsCache[bName] && backendModelsCache[bName].length > 0)) {
            fetchBtn.disabled = true;
            fetchBtn.textContent = '...';
            await fetchModelsForBackend(bName);
            fetchBtn.disabled = false;
            fetchBtn.textContent = '↻';
          }
          syncModelOptions();
        });

        pickerRow.appendChild(mSel);
        pickerRow.appendChild(mInp);
        pickerRow.appendChild(fetchBtn);
        pickerCell.appendChild(filterInp);
        pickerCell.appendChild(pickerRow);
        syncModelOptions();

        const reasonSel = el('select', { class: 'cap-reasoning-sel', 'data-cap': cap, title: t('lblReasoningMode') });
        for (const rm of ['off', 'low', 'medium', 'high']) {
          const opt = el('option', { value: rm }, rm);
          if ((cur.reasoning_mode || 'off') === rm) opt.selected = true;
          reasonSel.appendChild(opt);
        }

        row.appendChild(bSel);
        row.appendChild(pickerCell);
        row.appendChild(reasonSel);
        const fbInit = Array.isArray(cur.fallbacks)
          ? cur.fallbacks.map((f) => f.backend + ' :: ' + f.model_id).join('\\n')
          : '';
        const fbArea = el('textarea', {
          class: 'mono',
          rows: 2,
          style: 'grid-column:1 / -1;font-size:11.5px;margin-top:4px;',
          placeholder: state.lang === 'zh'
            ? '可选兜底模型链（每行一个，格式：backend :: model_id，例如 groq :: llama-3.3-70b-versatile）'
            : 'Optional fallback chain (one per line: backend :: model_id, e.g. groq :: llama-3.3-70b-versatile)',
        }, fbInit);
        row.appendChild(fbArea);
        rowsWrap.appendChild(row);
        slotControls.push({ cap, bSel, mInp, reasonSel, fbArea });
      }
      slotsSec.appendChild(rowsWrap);

      const actionsRow = el('div', { class: 'cp-actions' });
      const msgEl = el('span', { id: 'bindingsStatusMsg', class: 'run-id' });
      actionsRow.appendChild(
        el('button', {
          id: 'saveBindingsBtn',
          type: 'button',
          class: 'primary',
          onclick: async () => {
            msgEl.textContent = t('backendSaving');
            const capPayload = {};
            for (const sc of slotControls) {
              const modelId = sc.mInp.value.trim();
              if (sc.cap && sc.bSel.value && modelId) {
                const fallbacks = (sc.fbArea.value || '')
                  .split(/\\r?\\n/)
                  .map((line) => line.trim())
                  .filter(Boolean)
                  .map((line) => {
                    const parts = line.split('::');
                    return parts.length >= 2
                      ? { backend: parts[0].trim(), model_id: parts.slice(1).join('::').trim() }
                      : null;
                  })
                  .filter((x) => x && x.backend && x.model_id);
                capPayload[sc.cap] = {
                  backend: sc.bSel.value,
                  model_id: modelId,
                  reasoning_mode: sc.reasonSel.value || 'off',
                  fallbacks,
                };
              }
            }
            const res = await fetch('/api/backends/config', {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                allow_cloud_for_builtin_roles: allowChk.checked,
                capability_bindings: capPayload,
              }),
            });
            const data = await res.json();
            if (!res.ok) {
              msgEl.textContent = (data.error && data.error.message) || t('msgSaveFailed');
              return;
            }
            msgEl.textContent = t('backendSavedOk');
            showToast(t('backendSavedOk'), 'ok');
            await fetchBackends(false);
          },
        }, t('btnSaveBindings'))
      );
      actionsRow.appendChild(
        el('button', {
          id: 'probeAllBackendsBtn',
          type: 'button',
          onclick: () => fetchBackends(true),
        }, t('btnProbeAll'))
      );
      actionsRow.appendChild(msgEl);
      slotsSec.appendChild(actionsRow);
      body.appendChild(slotsSec);
    }`;
}
