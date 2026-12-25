/**
 * Modular Dashboard View — External CLI Workers Manager.
 */

export function renderWorkersViewMarkup(): string {
  return `
      <main id="workersView" style="display:none;">
        <section class="sidebar">
          <div class="filters">
            <button id="newWorkerBtn" class="primary">+ Worker</button>
            <button id="refreshWorkersBtn">Refresh</button>
          </div>
          <div class="preset-bar" id="workerPresetBar"></div>
          <div class="task-list" id="workerList"><div class="empty">Loading workers...</div></div>
        </section>

        <section class="detail">
          <div class="detail-header">
            <div>
              <strong id="workerEditorTitle">External CLI Agent Workers</strong>
              <div class="run-id" id="workerEditorSub">Register CLI agent workers (Claude Code, Codex, Kimi Code, Hermes Agent, etc.) with automatic fallback to built-in generic_agent.</div>
            </div>
            <div id="workerEditorActions" style="display:flex;gap:8px;"></div>
          </div>
          <div class="detail-body" id="workerEditorBody">
            <div class="empty">Select a worker on the left, click a quick preset, or click "+ Worker".</div>
          </div>
        </section>
      </main>`;
}

export function renderWorkersClientScript(): string {
  return `
    async function fetchWorkers() {
      const res = await fetch('/api/workers');
      if (res.ok) {
        state.workersData = await res.json();
        renderWorkerPresets();
        renderWorkerList();
        renderWorkerEditor();
      }
    }

    function renderWorkerPresets() {
      const bar = document.getElementById('workerPresetBar');
      bar.replaceChildren();
      bar.appendChild(el('span', { class: 'run-id', style: 'align-self:center;margin-right:4px;' }, t('mcpPresetHint')));
      for (const p of state.workersData.presets || []) {
        bar.appendChild(
          el('button', {
            class: 'preset-chip',
            title: p.description,
            onclick: () => {
              state.workerFormMode = 'new';
              state.selectedWorkerId = null;
              state.workerDraftPreset = p;
              state.workerBanner = null;
              renderWorkerList();
              renderWorkerEditor();
            },
          }, '+ ' + p.title)
        );
      }
    }

    function renderWorkerList() {
      const list = document.getElementById('workerList');
      list.replaceChildren();
      const pi = state.workersData.pi;
      const isZh = state.lang === 'zh';
      const workerStateBadgeClass = (st) => {
        if (st === 'ready') return 'ok';
        if (st === 'auth_missing' || st === 'degraded_fallback') return 'warn';
        return 'err';
      };
      const workerStateLabel = (st) => {
        const zhMap = {
          ready: '就绪 (ready)',
          degraded_fallback: '降级回退 (degraded_fallback)',
          unavailable: '不可用 (unavailable)',
          disabled: '已停用 (disabled)',
          binary_missing: '缺少可执行文件 (binary_missing)',
          env_missing: '缺少环境变量 (env_missing)',
          auth_missing: '未认证 (auth_missing)',
          auth_failed: '认证失效熔断 (auth_failed)',
          quota_exceeded: '配额耗尽冷却 (quota_exceeded)',
        };
        return (isZh && zhMap[st]) ? zhMap[st] : (st || 'unknown');
      };
      const inferenceModeLabel = (mode) => ({
        kdk_backend: isZh ? 'KDK 托管模型' : 'KDK-managed model',
        local_backend: isZh ? '本地 Backend' : 'Local Backend',
        self_managed_cloud: isZh ? '自有云端账号' : 'CLI-owned cloud account',
        unclassified_legacy: isZh ? '未分类兼容配置' : 'Unclassified legacy',
      }[mode] || mode || (isZh ? '未分类' : 'Unclassified'));
      const executionEvidenceLabel = (evidence) => ({
        verified: isZh ? '执行已实测' : 'Execution verified',
        reachable_unverified: isZh ? '仅预检未验真' : 'Pre-check only',
        unavailable: isZh ? '执行不可用' : 'Execution unavailable',
      }[evidence] || evidence);
      if (pi) {
        const piState = pi.state || (pi.available ? 'ready' : pi.fallbackEnabled ? 'degraded_fallback' : 'unavailable');
        const piCard = el('div', { class: 'group-card' });
        const piHead = el('div', { class: 'task-head' });
        piHead.appendChild(el('strong', {}, t('workerBuiltinPiTitle')));
        piHead.appendChild(
          el('span', { class: 'badge ' + workerStateBadgeClass(piState) }, workerStateLabel(piState))
        );
        piHead.appendChild(el('span', { class: 'badge accent' }, inferenceModeLabel('kdk_backend')));
        piCard.appendChild(piHead);
        piCard.appendChild(el('div', { class: 'run-id' }, piState === 'ready'
          ? (pi.resolvedPath || pi.binary)
          : (piState === 'degraded_fallback'
              ? (pi.binary + ' -> generic_agent (' + (isZh ? '建议安装 pi CLI 或保持自动回退' : 'install pi CLI or keep generic_agent fallback') + ')')
              : (pi.binary + ' (' + (isZh ? '未安装且已禁用自动回退' : 'not installed & fallback disabled') + ')'))));
        piCard.appendChild(el('div', { class: 'run-id' }, isZh
          ? '模型由 Role 绑定的 KDK Backend 提供；可为本地或云端，取决于 Backend.is_local。'
          : 'Inference uses the Role-bound KDK Backend; local/cloud locality follows Backend.is_local.'));
        list.appendChild(piCard);
      }

      const workers = state.workersData.workers || [];
      if (workers.length === 0) {
        list.appendChild(el('div', { class: 'empty' }, t('workersEmptyList')));
        return;
      }
      for (const w of workers) {
        const wState = w.state || (w.available ? 'ready' : 'binary_missing');
        const card = el('div', {
          class: 'task-item' + (w.id === state.selectedWorkerId && state.workerFormMode === 'edit' ? ' active' : ''),
          onclick: () => {
            state.selectedWorkerId = w.id;
            state.workerFormMode = 'edit';
            state.workerDraftPreset = null;
            state.workerBanner = null;
            renderWorkerList();
            renderWorkerEditor();
          },
        });
        const head = el('div', { class: 'task-head' });
        head.appendChild(el('strong', {}, w.title || w.id));
        const badges = el('div', { style: 'display:flex;gap:4px;align-items:center;flex-wrap:wrap;' });
        if (w.protocol === 'acp') {
          badges.appendChild(el('span', { class: 'badge accent' }, 'ACP'));
        }
        badges.appendChild(el('span', { class: 'badge accent' }, inferenceModeLabel(w.inference_mode)));
        badges.appendChild(el('span', {
          class: 'badge ' + (w.execution_verification_state === 'verified' ? 'ok' : 'warn'),
        }, executionEvidenceLabel(w.execution_verification_state)));
        badges.appendChild(
          el('span', { class: 'badge ' + workerStateBadgeClass(wState) }, workerStateLabel(wState))
        );
        badges.appendChild(
          el('span', { class: 'badge ' + (w.enabled ? 'accent' : 'err') }, w.enabled ? t('on') : t('off'))
        );
        head.appendChild(badges);
        card.appendChild(head);
        card.appendChild(el('div', { class: 'run-id' }, w.id + ' · ' + w.command + ' · ' + w.network_policy + (w.use_node_backend_proxy ? ' · proxy' : '')));
        if (wState !== 'ready' && (w.auth_hint || w.circuit_expires_at)) {
          const hintParts = [];
          if (w.auth_hint) hintParts.push(w.auth_hint);
          if (w.circuit_expires_at) {
            const secsLeft = Math.max(0, Math.ceil((Date.parse(w.circuit_expires_at) - Date.now()) / 1000));
            hintParts.push((isZh ? '冷却剩余 ' : 'Cooldown ') + String(secsLeft) + 's');
          }
          card.appendChild(el('div', { class: 'run-id', style: 'color:var(--warn,#d97706);margin-top:4px;' }, hintParts.join(' · ')));
        }
        list.appendChild(card);
      }
    }

    function renderWorkerEditor() {
      const titleEl = document.getElementById('workerEditorTitle');
      const subEl = document.getElementById('workerEditorSub');
      const actionsEl = document.getElementById('workerEditorActions');
      const body = document.getElementById('workerEditorBody');
      actionsEl.replaceChildren();
      body.replaceChildren();

      if (state.workerBanner) {
        body.appendChild(
          el('div', { class: 'banner ' + (state.workerBanner.ok ? 'ok' : 'err') }, state.workerBanner.text)
        );
      }

      if (state.workerFormMode === 'none') {
        titleEl.textContent = t('workersManagerTitle');
        subEl.textContent = t('mcpConfigFile') + ': ' + (state.workersData.config_path || '~/.kestreldock/workers.yaml');
        body.appendChild(el('div', { class: 'empty' }, t('workersEmptyEditor')));
        return;
      }

      const isNew = state.workerFormMode === 'new';
      const existing = isNew ? null : (state.workersData.workers || []).find((x) => x.id === state.selectedWorkerId);
      if (!isNew && !existing) {
        body.appendChild(el('div', { class: 'empty' }, t('workersEmptyEditor')));
        return;
      }

      const preset = isNew ? state.workerDraftPreset : null;
      const initial = existing || (preset ? { id: preset.id, ...preset.config } : {
        id: '',
        title: '',
        enabled: true,
        description: '',
        command: '',
        args: ['{prompt}'],
        prompt_mode: 'arg',
        output_mode: 'text',
        inference_mode: '',
        network_policy: 'allow_egress',
        use_os_sandbox: false,
        fallback_to_builtin: true,
        fallback_on_error: false,
        timeout_seconds: 300,
      });

      titleEl.textContent = isNew ? t('workerCreateTitle') : t('workerEditTitle', { id: existing.id });
      subEl.textContent = t('mcpConfigFile') + ': ' + (state.workersData.config_path || '~/.kestreldock/workers.yaml');

      const mkSectionField = (parentGrid, label, node, fullWidth = false) => {
        const d = el('div', { class: 'field' + (fullWidth ? ' field-full' : '') });
        d.appendChild(el('label', {}, label));
        d.appendChild(node);
        parentGrid.appendChild(d);
        return node;
      };

      const secBasic = el('div', { class: 'form-section' });
      secBasic.appendChild(el('div', { class: 'form-section-title' }, t('secBasicInfo')));
      const basicGrid = el('div', { class: 'form-grid' });
      const idInp = el('input', { type: 'text', value: initial.id || '', placeholder: 'claude_code' });
      if (!isNew) idInp.disabled = true;
      mkSectionField(basicGrid, t('lblWorkerId'), idInp);
      const titleInp = mkSectionField(basicGrid, t('lblWorkerTitle'), el('input', { type: 'text', value: initial.title || '', placeholder: 'Claude Code' }));
      const cmdInp = mkSectionField(basicGrid, t('lblWorkerCmd'), el('input', { type: 'text', value: initial.command || '', placeholder: 'claude' }));
      const timeoutInp = mkSectionField(basicGrid, t('lblTimeout'), el('input', { type: 'number', min: '10', max: '3600', value: String(initial.timeout_seconds || 300) }));
      const argsInp = mkSectionField(basicGrid, t('lblWorkerArgs'), el('input', { type: 'text', value: (initial.args || []).join(', '), placeholder: '-p, --output-format, json, {prompt}' }), true);
      const descInp = mkSectionField(basicGrid, t('lblDescription'), el('input', { type: 'text', value: initial.description || '' }), true);
      secBasic.appendChild(basicGrid);
      body.appendChild(secBasic);

      const isZh = state.lang === 'zh';
      if (existing && existing.state && existing.state !== 'ready') {
        const fixParts = [
          (isZh ? '当前分层就绪状态：' : 'Layered readiness state: ') + existing.state,
          existing.auth_hint ? ((isZh ? '修复建议：' : 'Fix hint: ') + existing.auth_hint) : null,
          existing.circuit_expires_at ? ((isZh ? '冷却截止：' : 'Cooldown until: ') + existing.circuit_expires_at) : null,
        ].filter(Boolean);
        body.appendChild(el('div', { class: 'banner err' }, fixParts.join(' | ')));
      }

      const secInference = el('div', { class: 'form-section' });
      secInference.appendChild(el('div', { class: 'form-section-title' }, isZh ? '推理来源与模型依赖' : 'Inference Source & Model Dependency'));
      secInference.appendChild(el('div', { class: 'run-id', style: 'margin-bottom:8px;' }, isZh
        ? '区分 KDK 托管、CLI 直连本地模型和 CLI 自有云端账号。新建 Worker 必须显式选择。'
        : 'Distinguish KDK-managed, direct local-Backend, and CLI-owned cloud inference. New Workers require an explicit choice.'));
      const inferenceGrid = el('div', { class: 'form-grid' });
      const inferenceModeSel = el('select', {});
      inferenceModeSel.appendChild(el('option', { value: '' }, isZh ? '请选择推理模式（必填）' : 'Select inference mode (required)'));
      inferenceModeSel.appendChild(el('option', { value: 'kdk_backend' }, isZh ? 'KDK 托管模型（本地或云端）' : 'KDK-managed model (local or cloud)'));
      inferenceModeSel.appendChild(el('option', { value: 'local_backend' }, isZh ? 'CLI + 本地 Backend' : 'CLI + local Backend'));
      inferenceModeSel.appendChild(el('option', { value: 'self_managed_cloud' }, isZh ? 'CLI 自有云端账号/订阅' : 'CLI-owned cloud account/subscription'));
      if (!isNew && initial.inference_mode === 'unclassified_legacy') {
        inferenceModeSel.appendChild(el('option', { value: 'unclassified_legacy' }, isZh ? '保留未分类兼容配置' : 'Keep unclassified legacy configuration'));
      }
      inferenceModeSel.value = initial.inference_mode || '';
      mkSectionField(inferenceGrid, isZh ? '推理模式 (inference_mode)' : 'Inference Mode', inferenceModeSel, true);

      const backendSel = el('select', {});
      const localBackends = ((backendsData && backendsData.backends) || []).filter((b) => b.is_local === true);
      backendSel.appendChild(el('option', { value: '' }, isZh ? '选择本地 Backend' : 'Select local Backend'));
      for (const b of localBackends) {
        backendSel.appendChild(el('option', { value: b.name }, b.name));
      }
      if (initial.backend && !localBackends.some((b) => b.name === initial.backend)) {
        backendSel.appendChild(el('option', { value: initial.backend }, initial.backend));
      }
      backendSel.value = initial.backend || '';
      const backendField = mkSectionField(inferenceGrid, isZh ? '本地 Backend (backend)' : 'Local Backend', backendSel);

      const modelSel = el('select', {});
      const modelField = mkSectionField(inferenceGrid, isZh ? '本地模型 (model_id)' : 'Local Model', modelSel);
      const updateModelOptions = () => {
        const selectedBackend = localBackends.find((b) => b.name === backendSel.value);
        const configured = selectedBackend && Array.isArray(selectedBackend.models)
          ? selectedBackend.models.filter((m) => m.enabled !== false).map((m) => m.id)
          : [];
        const discovered = selectedBackend && selectedBackend.health && Array.isArray(selectedBackend.health.models)
          ? selectedBackend.health.models
          : [];
        const modelIds = [...new Set([...configured, ...discovered])];
        modelSel.replaceChildren();
        modelSel.appendChild(el('option', { value: '' }, isZh ? '选择模型' : 'Select model'));
        if (initial.model_id && !modelIds.includes(initial.model_id)) modelIds.unshift(initial.model_id);
        for (const modelId of modelIds) modelSel.appendChild(el('option', { value: modelId }, modelId));
        modelSel.value = initial.model_id && modelIds.includes(initial.model_id) ? initial.model_id : '';
      };
      updateModelOptions();
      backendSel.addEventListener('change', updateModelOptions);
      secInference.appendChild(inferenceGrid);

      const secExec = el('div', { class: 'form-section' });
      secExec.appendChild(el('div', { class: 'form-section-title' }, t('secExecutionRuntime')));
      const execGrid = el('div', { class: 'form-grid' });

      const protoSel = el('select', {});
      protoSel.appendChild(el('option', { value: 'cli' }, 'cli (headless args/stdin)'));
      protoSel.appendChild(el('option', { value: 'acp' }, 'acp (unified stdio JSON-RPC)'));
      protoSel.value = initial.protocol || 'cli';
      mkSectionField(execGrid, isZh ? '执行协议 (P25.6)' : 'Execution Protocol (P25.6)', protoSel);

      const proxySel = el('select', {});
      proxySel.appendChild(el('option', { value: 'false' }, t('boolNo')));
      proxySel.appendChild(el('option', { value: 'true' }, t('boolYes') + ' (127.0.0.1 loopbackProxy)'));
      proxySel.value = String(Boolean(initial.use_node_backend_proxy));
      mkSectionField(execGrid, isZh ? '走节点环回代理 (P25.3)' : 'Route via Node Loopback Proxy (P25.3)', proxySel);

      const promptModeSel = el('select', {});
      promptModeSel.appendChild(el('option', { value: 'arg' }, 'arg ({prompt})'));
      promptModeSel.appendChild(el('option', { value: 'stdin' }, 'stdin'));
      promptModeSel.value = initial.prompt_mode || 'arg';
      mkSectionField(execGrid, t('lblWorkerPromptMode'), promptModeSel);

      const outputModeSel = el('select', {});
      outputModeSel.appendChild(el('option', { value: 'text' }, 'text'));
      outputModeSel.appendChild(el('option', { value: 'claude_json' }, 'claude_json'));
      outputModeSel.appendChild(el('option', { value: 'codex_jsonl' }, 'codex_jsonl'));
      outputModeSel.value = initial.output_mode || 'text';
      mkSectionField(execGrid, t('lblWorkerOutputMode'), outputModeSel);

      const netSel = el('select', {});
      netSel.appendChild(el('option', { value: 'allow_egress' }, 'allow_egress'));
      netSel.appendChild(el('option', { value: 'local_only' }, 'local_only'));
      netSel.value = initial.network_policy || 'allow_egress';
      mkSectionField(execGrid, t('lblMcpNetwork'), netSel);

      const applyInferenceMode = (resetTransport) => {
        const mode = inferenceModeSel.value;
        const isLocalBackend = mode === 'local_backend';
        backendField.hidden = !isLocalBackend;
        modelField.hidden = !isLocalBackend;
        proxySel.disabled = mode === 'kdk_backend' || mode === 'self_managed_cloud';
        netSel.disabled = mode === 'kdk_backend' || isLocalBackend || mode === 'self_managed_cloud';
        if (resetTransport && mode === 'kdk_backend') proxySel.value = 'true';
        if (resetTransport && mode === 'self_managed_cloud') proxySel.value = 'false';
        if (resetTransport && isLocalBackend) netSel.value = 'local_only';
        if (resetTransport && mode === 'self_managed_cloud') netSel.value = 'allow_egress';
      };
      inferenceModeSel.addEventListener('change', () => applyInferenceMode(true));
      applyInferenceMode(false);

      const sbSel = el('select', {});
      sbSel.appendChild(el('option', { value: 'false' }, t('boolNo')));
      sbSel.appendChild(el('option', { value: 'true' }, t('boolYes')));
      sbSel.value = String(Boolean(initial.use_os_sandbox));
      mkSectionField(execGrid, t('lblWorkerSandbox'), sbSel);

      const fbSel = el('select', {});
      fbSel.appendChild(el('option', { value: 'true' }, t('boolYes')));
      fbSel.appendChild(el('option', { value: 'false' }, t('boolNo')));
      fbSel.value = String(initial.fallback_to_builtin !== false);
      mkSectionField(execGrid, t('lblWorkerFallback'), fbSel);

      const fbErrSel = el('select', {});
      fbErrSel.appendChild(el('option', { value: 'false' }, t('boolNo')));
      fbErrSel.appendChild(el('option', { value: 'true' }, t('boolYes')));
      fbErrSel.value = String(Boolean(initial.fallback_on_error));
      mkSectionField(execGrid, t('lblWorkerFallbackOnError'), fbErrSel);

      const envTa = el('textarea', { style: 'min-height:76px;font-family:var(--mono);font-size:12px;' });
      envTa.value = formatKvLines(initial.env, '=');
      mkSectionField(execGrid, t('lblMcpEnv'), envTa, true);

      secExec.appendChild(execGrid);
      body.appendChild(secInference);
      body.appendChild(secExec);

      // P25.2: Auth & Layered Readiness Probe (auth_check) form section
      const matchedPreset = (state.workersData.presets || []).find((p) => p.id === (initial.id || ''));
      const ac = initial.auth_check || {};
      const defaultAc = (!initial.auth_check && matchedPreset && matchedPreset.config && matchedPreset.config.auth_check)
        ? matchedPreset.config.auth_check
        : {};
      const secAuth = el('div', { class: 'form-section' });
      secAuth.appendChild(el('div', { class: 'form-section-title' }, isZh ? '认证与分层就绪探测 (P25.2 auth_check)' : 'Auth & Layered Readiness Probe (P25.2 auth_check)'));
      secAuth.appendChild(el('div', { class: 'run-id', style: 'margin-bottom:8px;' },
        isZh
          ? '零 Token L2 就绪预检规则（全部留空则沿用内置预设或跳过 L2 校验）。数组项用逗号分隔。'
          : 'Zero-token L2 readiness pre-check rules (leave all blank to inherit preset defaults or skip L2). Separate list items with commas.',
      ));
      const authGrid = el('div', { class: 'form-grid' });
      const acpArgsInp = mkSectionField(
        authGrid,
        isZh ? 'ACP 握手参数 (acp_args)' : 'ACP Handshake Args (acp_args)',
        el('input', { type: 'text', value: (ac.acp_args || []).join(', '), placeholder: (defaultAc.acp_args || ['acp']).join(', ') }),
      );
      const acpTimeoutInp = mkSectionField(
        authGrid,
        isZh ? 'ACP 超时毫秒 (acp_timeout_ms)' : 'ACP Timeout ms (acp_timeout_ms)',
        el('input', { type: 'number', min: '500', max: '15000', value: ac.acp_timeout_ms ? String(ac.acp_timeout_ms) : '', placeholder: '5000' }),
      );
      const envAnyInp = mkSectionField(
        authGrid,
        isZh ? '凭据环境变量 (env_any)' : 'Credential Env Vars (env_any)',
        el('input', { type: 'text', value: (ac.env_any || []).join(', '), placeholder: (defaultAc.env_any || ['API_KEY']).join(', ') }),
      );
      const filesAnyInp = mkSectionField(
        authGrid,
        isZh ? '凭据文件路径 (files_any)' : 'Credential Files (files_any)',
        el('input', { type: 'text', value: (ac.files_any || []).join(', '), placeholder: (defaultAc.files_any || ['~/.config/tool/auth.json']).join(', ') }),
      );
      const statusCmdInp = mkSectionField(
        authGrid,
        isZh ? '只读状态子命令 (status_command)' : 'Read-Only Status Args (status_command)',
        el('input', { type: 'text', value: (ac.status_command || []).join(', '), placeholder: (defaultAc.status_command || ['auth', 'status']).join(', ') }),
      );
      const cacheTtlInp = mkSectionField(
        authGrid,
        isZh ? 'L2 缓存有效期毫秒 (cache_ttl_ms)' : 'L2 Cache TTL ms (cache_ttl_ms)',
        el('input', { type: 'number', min: '1000', max: '900000', value: ac.cache_ttl_ms ? String(ac.cache_ttl_ms) : '', placeholder: '300000' }),
      );
      const authHintInp = mkSectionField(
        authGrid,
        isZh ? '未认证修复提示 (auth_hint)' : 'Remediation Hint (auth_hint)',
        el('input', { type: 'text', value: ac.auth_hint || '', placeholder: defaultAc.auth_hint || "Run '<cli> login' or set API key" }),
        true,
      );
      secAuth.appendChild(authGrid);
      body.appendChild(secAuth);

      const parseCsvList = (raw) => String(raw || '').split(',').map((s) => s.trim()).filter(Boolean);
      const showWorkerValidationError = (text) => {
        state.workerBanner = { ok: false, text };
        let banner = body.querySelector('.banner.err');
        if (!banner) {
          banner = el('div', { class: 'banner err' });
          body.prepend(banner);
        }
        banner.textContent = text;
      };

      actionsEl.appendChild(
        el('button', {
          class: 'primary',
          onclick: async () => {
            const targetId = idInp.value.trim();
            const selectedInferenceMode = inferenceModeSel.value;
            if (isNew && !['kdk_backend', 'local_backend', 'self_managed_cloud'].includes(selectedInferenceMode)) {
              showWorkerValidationError(isZh ? '新建 Worker 必须选择推理模式。' : 'Select an inference mode for the new Worker.');
              return;
            }
            if (selectedInferenceMode === 'local_backend' && (!backendSel.value || !modelSel.value)) {
              showWorkerValidationError(isZh ? '本地 Backend 模式必须选择 Backend 和模型。' : 'Select both Backend and model for local Backend mode.');
              return;
            }
            const builtAuthCheck = {};
            const acpArgsVal = parseCsvList(acpArgsInp.value);
            if (acpArgsVal.length > 0) builtAuthCheck.acp_args = acpArgsVal;
            const acpTimeoutNum = Number.parseInt(acpTimeoutInp.value, 10);
            if (Number.isFinite(acpTimeoutNum) && acpTimeoutNum >= 500) builtAuthCheck.acp_timeout_ms = acpTimeoutNum;
            const envAnyVal = parseCsvList(envAnyInp.value);
            if (envAnyVal.length > 0) builtAuthCheck.env_any = envAnyVal;
            const filesAnyVal = parseCsvList(filesAnyInp.value);
            if (filesAnyVal.length > 0) builtAuthCheck.files_any = filesAnyVal;
            const statusCmdVal = parseCsvList(statusCmdInp.value);
            if (statusCmdVal.length > 0) builtAuthCheck.status_command = statusCmdVal;
            const cacheTtlNum = Number.parseInt(cacheTtlInp.value, 10);
            if (Number.isFinite(cacheTtlNum) && cacheTtlNum >= 1000) builtAuthCheck.cache_ttl_ms = cacheTtlNum;
            if (authHintInp.value.trim()) builtAuthCheck.auth_hint = authHintInp.value.trim();

            const payload = {
              title: titleInp.value.trim() || targetId,
              enabled: existing ? existing.enabled : true,
              description: descInp.value.trim(),
              command: cmdInp.value.trim(),
              args: argsInp.value.split(',').map((s) => s.trim()).filter(Boolean),
              protocol: protoSel.value,
              ...(['kdk_backend', 'local_backend', 'self_managed_cloud'].includes(selectedInferenceMode)
                ? { inference_mode: selectedInferenceMode }
                : {}),
              ...(selectedInferenceMode === 'local_backend'
                ? { backend: backendSel.value, model_id: modelSel.value }
                : { backend: null, model_id: null }),
              use_node_backend_proxy: proxySel.value === 'true',
              prompt_mode: promptModeSel.value,
              output_mode: outputModeSel.value,
              network_policy: netSel.value,
              use_os_sandbox: sbSel.value === 'true',
              fallback_to_builtin: fbSel.value === 'true',
              fallback_on_error: fbErrSel.value === 'true',
              timeout_seconds: Number.parseInt(timeoutInp.value, 10) || 300,
              env: parseKvLines(envTa.value, '='),
              auth_check: Object.keys(builtAuthCheck).length > 0 ? builtAuthCheck : null,
            };
            const res = await fetch('/api/workers/' + encodeURIComponent(targetId), {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            });
            const data = await res.json();
            if (!res.ok) {
              state.workerBanner = { ok: false, text: data.error ? data.error.message : t('msgSaveFailed') };
              renderWorkerEditor();
              return;
            }
            state.selectedWorkerId = data.worker.id;
            state.workerFormMode = 'edit';
            state.workerDraftPreset = null;
            state.workerBanner = { ok: true, text: t('workerSaved', { id: data.worker.id }) };
            await fetchWorkers();
          },
        }, t('btnSaveWorker'))
      );

      if (existing) {
        actionsEl.appendChild(
          el('button', {
            onclick: async () => {
              state.workerBanner = { ok: true, text: t('workerTesting') };
              renderWorkerEditor();
              const res = await fetch('/api/workers/' + encodeURIComponent(existing.id) + '/test', { method: 'POST' });
              const data = await res.json();
              if (res.ok && data.ok) {
                const acpMeta = data.acp && data.acp.defaultModel ? (' · ACP model=' + data.acp.defaultModel) : '';
                state.workerBanner = { ok: true, text: t('workerTestOk', { path: data.resolvedPath, ver: (data.versionOutput || 'OK') + acpMeta }) };
              } else {
                const stTag = data.state ? ('[' + data.state + '] ') : '';
                state.workerBanner = { ok: false, text: t('workerTestFail', { err: stTag + (data.error || data.authHint || ('HTTP ' + res.status)) }) };
              }
              await fetchWorkers();
            },
          }, t('btnTestWorker') + ' (L1/L2)')
        );

        actionsEl.appendChild(
          el('button', {
            onclick: async () => {
              state.workerBanner = { ok: true, text: isZh ? '正在执行 L3 端到端冒烟测试...' : 'Running L3 live smoke test...' };
              renderWorkerEditor();
              const res = await fetch('/api/workers/' + encodeURIComponent(existing.id) + '/test', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ live: true }),
              });
              const data = await res.json();
              if (res.ok && data.ok && data.liveOk) {
                state.workerBanner = {
                  ok: true,
                  text: (isZh ? 'L3 实测通过 (' : 'L3 Live OK (') + String(data.liveLatencyMs || 0) + 'ms): ' + String(data.liveOutputPreview || 'OK'),
                };
              } else {
                const stTag = data.state ? ('[' + data.state + '] ') : '';
                state.workerBanner = {
                  ok: false,
                  text: (isZh ? 'L3 实测失败：' : 'L3 Live Failed: ') + stTag + String(data.error || data.authHint || ('HTTP ' + res.status)),
                };
              }
              await fetchWorkers();
            },
          }, isZh ? '实测冒烟 (L3 Live)' : 'Live Smoke Test (L3)')
        );

        actionsEl.appendChild(
          el('button', {
            onclick: async () => {
              const res = await fetch('/api/workers/' + encodeURIComponent(existing.id), {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled: !existing.enabled }),
              });
              if (res.ok) {
                state.workerBanner = { ok: true, text: (existing.enabled ? t('msgDisabled') : t('msgEnabled')) + existing.id };
                await fetchWorkers();
              }
            },
          }, existing.enabled ? t('btnDisable') : t('btnEnable'))
        );

        actionsEl.appendChild(
          el('button', {
            class: 'danger',
            onclick: async () => {
              if (!confirm(t('confirmDeleteWorker', { id: existing.id }))) return;
              const res = await fetch('/api/workers/' + encodeURIComponent(existing.id), { method: 'DELETE' });
              if (res.ok) {
                state.selectedWorkerId = null;
                state.workerFormMode = 'none';
                state.workerBanner = { ok: true, text: t('workerDeleted', { id: existing.id }) };
                await fetchWorkers();
              }
            },
          }, t('btnDeleteWorker'))
        );

        // P20.4: Bulk bind/unbind worker to Role Groups or individual Roles
        const bindCard = el('div', { class: 'form-section' });
        bindCard.appendChild(el('div', { class: 'form-section-title' }, t('workerBindTitle')));
        bindCard.appendChild(el('div', { class: 'run-id', style: 'margin-bottom:10px;' }, t('workerBindHint')));

        const groupsList = (state.groupsData && state.groupsData.groups) ? state.groupsData.groups : [];
        const groupChecks = [];
        const roleChecks = [];

        if (groupsList.length > 0) {
          bindCard.appendChild(el('div', { style: 'font-size:12px;font-weight:600;margin:6px 0 4px' }, t('workerBindGroups')));
          const grpWrap = el('div', { style: 'display:flex;flex-wrap:wrap;gap:8px;margin-bottom:8px' });
          for (const g of groupsList) {
            const cb = el('input', { type: 'checkbox', value: g.id });
            const isBound = Array.isArray(g.default_allowed_workers) && g.default_allowed_workers.includes(existing.id);
            const lbl = el('label', { style: 'display:inline-flex;align-items:center;gap:4px;font-size:12px;padding:3px 8px;border:1px solid var(--border);border-radius:6px;cursor:pointer' });
            lbl.appendChild(cb);
            lbl.appendChild(document.createTextNode(g.id + (isBound ? ' ✓' : '')));
            grpWrap.appendChild(lbl);
            groupChecks.push(cb);
          }
          bindCard.appendChild(grpWrap);

          bindCard.appendChild(el('div', { style: 'font-size:12px;font-weight:600;margin:6px 0 4px' }, t('workerBindRoles')));
          const roleWrap = el('div', { style: 'display:flex;flex-wrap:wrap;gap:6px;max-height:140px;overflow-y:auto;margin-bottom:8px' });
          for (const g of groupsList) {
            for (const r of g.roles || []) {
              const cb = el('input', { type: 'checkbox', value: r.id });
              const isBound = Array.isArray(r.allowed_workers) && r.allowed_workers.includes(existing.id);
              const lbl = el('label', { style: 'display:inline-flex;align-items:center;gap:4px;font-size:11px;padding:2px 7px;border:1px solid var(--border);border-radius:6px;cursor:pointer' });
              lbl.appendChild(cb);
              lbl.appendChild(document.createTextNode(r.id + (isBound ? ' ✓' : '')));
              roleWrap.appendChild(lbl);
              roleChecks.push(cb);
            }
          }
          bindCard.appendChild(roleWrap);
        }

        const setDefaultCb = el('input', { type: 'checkbox' });
        const setDefaultLbl = el('label', { style: 'display:inline-flex;align-items:center;gap:6px;font-size:12px;margin-bottom:10px;cursor:pointer' });
        setDefaultLbl.appendChild(setDefaultCb);
        setDefaultLbl.appendChild(document.createTextNode(t('workerBindSetDefault')));
        bindCard.appendChild(setDefaultLbl);

        const runBulkBind = async (unbind) => {
          const selectedGroups = groupChecks.filter((c) => c.checked).map((c) => c.value);
          const selectedRoles = roleChecks.filter((c) => c.checked).map((c) => c.value);
          if (selectedGroups.length === 0 && selectedRoles.length === 0) {
            state.workerBanner = { ok: false, text: t('workerBindSelectTarget') };
            renderWorkerEditor();
            return;
          }
          const res = await fetch('/api/workers/' + encodeURIComponent(existing.id) + '/bind', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              groups: selectedGroups,
              roles: selectedRoles,
              set_default: !!setDefaultCb.checked,
              unbind: !!unbind,
            }),
          });
          const data = await res.json();
          if (res.ok) {
            const count = (data.updated_groups || []).length + (data.updated_roles || []).length;
            state.workerBanner = {
              ok: true,
              text: t(unbind ? 'workerUnboundOk' : 'workerBoundOk', { id: existing.id, count: String(count) }),
            };
            await fetchGroups();
            renderWorkerEditor();
          } else {
            state.workerBanner = {
              ok: false,
              text: t('workerBindFailed', { err: (data.error && data.error.message) || ('HTTP ' + res.status) }),
            };
            renderWorkerEditor();
          }
        };

        const bindBtns = el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap' });
        bindBtns.appendChild(el('button', { class: 'primary', onclick: () => runBulkBind(false) }, t('btnBindWorker')));
        bindBtns.appendChild(el('button', { onclick: () => runBulkBind(true) }, t('btnUnbindWorker')));
        bindCard.appendChild(bindBtns);
        body.appendChild(bindCard);
      }
    }`;
}
