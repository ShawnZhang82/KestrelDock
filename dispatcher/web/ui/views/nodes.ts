/**
 * Modular Dashboard View — Remote MCP Gateway & Compute Nodes List/Detail.
 */

export function renderNodesViewMarkup(): string {
  return `
      <main id="nodesView" style="display:none;">
        <section class="sidebar">
          <div class="filters">
            <button id="openGatewayBtn" class="ok-btn">Gateway &amp; Pair</button>
            <button id="newNodeBtn" class="primary">+ Node</button>
            <button id="refreshNodesBtn">Refresh</button>
          </div>
          <div class="task-list" id="nodesList"><div class="empty">Loading compute nodes...</div></div>
        </section>

        <section class="detail">
          <div class="detail-header">
            <div>
              <strong id="nodesDetailTitle">Remote MCP Gateway &amp; Compute Federation</strong>
              <div class="run-id" id="nodesDetailSub">Manage OAuth 2.1 pairing codes, Bearer tokens, and multi-node compute peers.</div>
            </div>
            <div id="nodesDetailActions" style="display:flex;gap:8px;flex-wrap:wrap;"></div>
          </div>
          <div class="nodes-detail-scroll">
            <div id="nodesFleetOpsPanel"></div>
            <div class="detail-body" id="nodesDetailBody">
              <div class="empty">Select Gateway or any compute node on the left.</div>
            </div>
          </div>
        </section>
      </main>`;
}

export function renderNodesClientScript(): string {
  return `
    async function fetchNodesAndGateway(forceRefresh = false) {
      const [nRes, gRes] = await Promise.all([
        fetch('/api/nodes' + (forceRefresh ? '?refresh=1' : '')),
        fetch('/api/gateway'),
      ]);
      if (nRes.ok) state.nodesData = await nRes.json();
      if (gRes.ok) state.gatewayData = await gRes.json();
      renderNodesList();
      renderNodesDetail();
      updateNavCounts();
    }

    function renderNodesList() {
      const list = document.getElementById('nodesList');
      if (!list) return;
      list.replaceChildren();

      const gwCard = el('div', {
        class: 'task-item' + (state.nodesPanelMode === 'gateway' ? ' active' : ''),
        onclick: () => {
          state.nodesPanelMode = 'gateway';
          state.selectedNodeId = null;
          state.nodesBanner = null;
          renderNodesList();
          renderNodesDetail();
        },
      });
      const gwHead = el('div', { class: 'task-head' });
      gwHead.appendChild(el('strong', {}, t('openGatewayBtn')));
      gwHead.appendChild(el('span', { class: 'badge accent' }, 'OAuth 2.1'));
      gwCard.appendChild(gwHead);
      gwCard.appendChild(
        el('div', { class: 'run-id' }, state.gatewayData ? 'node=' + state.gatewayData.node_id : 'kdk serve')
      );
      list.appendChild(gwCard);

      const loc = state.nodesData.local;
      if (loc) {
        const locCard = el('div', { class: 'task-item', style: 'cursor:default;opacity:0.92;' });
        const lh = el('div', { class: 'task-head' });
        lh.appendChild(el('strong', {}, t('localNodeCard')));
        lh.appendChild(el('span', { class: 'badge ' + pressureClass(loc.pressure_level) }, tMap('pressureLabels', loc.pressure_level)));
        locCard.appendChild(lh);
        locCard.appendChild(
          el('div', { class: 'run-id' }, loc.node_id + ' · ' + loc.profile + ' · slots ' + loc.active_model_workers + '/' + loc.effective_model_limit)
        );
        list.appendChild(locCard);
      }

      const nodes = state.nodesData.nodes || [];
      if (nodes.length === 0) {
        list.appendChild(el('div', { class: 'empty' }, t('remoteNodesEmpty')));
        return;
      }
      for (const n of nodes) {
        const card = el('div', {
          class: 'task-item' + (state.nodesPanelMode === 'edit' && state.selectedNodeId === n.id ? ' active' : ''),
          onclick: () => {
            state.nodesPanelMode = 'edit';
            state.selectedNodeId = n.id;
            state.nodesBanner = null;
            renderNodesList();
            renderNodesDetail();
          },
        });
        const head = el('div', { class: 'task-head' });
        const left = el('div', { style: 'display:flex;gap:6px;align-items:center;' });
        left.appendChild(el('span', { class: 'status-dot ' + (n.online ? 'ok' : 'err') }));
        left.appendChild(el('strong', {}, n.id));
        if (n.readonly_only) left.appendChild(el('span', { class: 'badge warn' }, 'RO'));
        head.appendChild(left);
        head.appendChild(
          el('span', { class: 'badge ' + (n.online ? 'ok' : 'err') }, n.online ? t('nodeOnline') + ' ' + n.latency_ms + 'ms' : t('nodeOffline'))
        );
        card.appendChild(head);
        card.appendChild(el('div', { class: 'run-id' }, n.url));
        const sub = n.online && n.info
          ? n.trust_zone + ' · prio=' + n.priority + ' · slots=' + n.info.active_model_workers + '/' + n.info.effective_model_limit + ' · ' + n.info.pressure_level
          : n.trust_zone + ' · prio=' + n.priority + (n.error ? ' · ' + n.error : '');
        card.appendChild(el('div', { class: 'task-summary' }, sub));
        list.appendChild(card);
      }
    }

    function renderNodesDetail() {
      const title = document.getElementById('nodesDetailTitle');
      const sub = document.getElementById('nodesDetailSub');
      const actions = document.getElementById('nodesDetailActions');
      const body = document.getElementById('nodesDetailBody');
      if (!body) return;
      actions.replaceChildren();
      body.replaceChildren();

      if (state.nodesBanner) {
        body.appendChild(el('div', { class: 'banner ' + state.nodesBanner.type }, state.nodesBanner.text));
      }

      if (state.nodesPanelMode === 'gateway') {
        title.textContent = t('gwCardTitle');
        sub.textContent = state.gatewayData ? t('gwConfigFile') + ': ' + state.gatewayData.config_path : t('nodesManagerSub');

        const gw = state.gatewayData;
        if (gw) {
          const kvGrid = el('div', { class: 'kv-grid' });
          const dev = gw.device;
          const items = [
            [t('gwNodeId'), gw.node_id],
            [t('gwSessions'), String(gw.active_sessions || 0)],
            [t('gwWorkspaces'), (gw.allowed_workspaces || []).join(', ')],
            [t('gwPublicUrl'), gw.public_url || t('gwLocalProxyHint')],
            ...(dev
              ? [
                  [t('gwDevice'), dev.hostname + ' · ' + dev.platform + '/' + dev.arch + ' · ' + dev.cpu_cores + 'c/' + dev.memory_total_gb + 'GB'],
                  [t('gwHardwareProfile'), dev.gpu_hint + ' · ' + dev.detected_profile + ' (fp=' + dev.device_fingerprint + ')'],
                ]
              : []),
          ];
          for (const [k, v] of items) {
            const box = el('div', { class: 'kv' });
            box.appendChild(el('div', { class: 'kv-label' }, k));
            box.appendChild(el('div', { class: 'kv-val' }, v));
            kvGrid.appendChild(box);
          }
          body.appendChild(kvGrid);

          const pairCard = el('div', { class: 'card' });
          const pHead = el('div', { class: 'card-head' });
          pHead.appendChild(el('span', { class: 'card-title' }, t('gwAuthCardTitle')));
          const btnRow = el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;' });
          btnRow.appendChild(
            el('button', {
              class: 'primary',
              onclick: async () => {
                const res = await fetch('/api/gateway/pair', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ read_only: false }),
                });
                if (res.ok) {
                  state.activePairing = await res.json();
                  renderNodesDetail();
                  showToast(t('gwPairFull') + ': ' + state.activePairing.code, 'ok');
                }
              },
            }, t('gwPairFull'))
          );
          btnRow.appendChild(
            el('button', {
              class: 'ok-btn',
              onclick: async () => {
                const res = await fetch('/api/gateway/pair', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ read_only: true }),
                });
                if (res.ok) {
                  state.activePairing = await res.json();
                  renderNodesDetail();
                  showToast(t('gwPairRo') + ': ' + state.activePairing.code, 'ok');
                }
              },
            }, t('gwPairRo'))
          );
          btnRow.appendChild(
            el('button', {
              class: 'danger',
              onclick: async () => {
                if (!confirm(t('gwConfirmRotate'))) return;
                const res = await fetch('/api/gateway/rotate-token', { method: 'POST' });
                if (res.ok) {
                  state.rotatedToken = await res.json();
                  renderNodesDetail();
                  showToast(t('gwMasterRotated'), 'ok');
                }
              },
            }, t('gwRotateToken'))
          );
          pHead.appendChild(btnRow);
          pairCard.appendChild(pHead);

          if (state.activePairing) {
            const pb = el('div', { class: 'pairing-box' });
            const left = el('div');
            left.appendChild(el('div', { class: 'pairing-code' }, state.activePairing.code));
            left.appendChild(
              el('div', { class: 'run-id' }, (state.activePairing.read_only ? '[RO] ' : '[FULL] ') + t('gwPairingHint', { at: state.activePairing.expires_at }))
            );
            pb.appendChild(left);
            pb.appendChild(el('button', { onclick: () => copyText(state.activePairing.code) }, t('gwCopy')));
            pairCard.appendChild(pb);
          }

          if (state.rotatedToken) {
            const tb = el('div', { class: 'pairing-box', style: 'margin-top:10px;' });
            const left = el('div', { style: 'min-width:0;flex:1;' });
            left.appendChild(el('div', { class: 'run-id' }, t('gwNewTokenHint')));
            left.appendChild(el('div', { class: 'kv-val', style: 'margin-top:4px;' }, state.rotatedToken.master_token));
            tb.appendChild(left);
            tb.appendChild(el('button', { onclick: () => copyText(state.rotatedToken.master_token) }, t('gwCopy')));
            pairCard.appendChild(tb);
          }
          body.appendChild(pairCard);

          const oauthCard = el('div', { class: 'card' });
          const oHead = el('div', { class: 'card-head' });
          oHead.appendChild(el('span', { class: 'card-title' }, t('gwOAuthCardTitle')));
          const oBtns = el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;' });
          oBtns.appendChild(
            el('button', {
              class: 'primary',
              onclick: async () => {
                const name = prompt(t('gwClientNamePrompt'), 'gemini-web');
                if (name === null) return;
                const res = await fetch('/api/gateway/clients', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ name: name.trim() || 'gemini-web', read_only: false }),
                });
                if (res.ok) {
                  state.newOAuthClient = await res.json();
                  await fetchNodesAndGateway(false);
                  showToast(t('gwClientCreated', { id: state.newOAuthClient.client_id }), 'ok');
                }
              },
            }, t('gwCreateClientFull'))
          );
          oBtns.appendChild(
            el('button', {
              class: 'ok-btn',
              onclick: async () => {
                const res = await fetch('/api/gateway/clients', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ name: 'gemini-ro', read_only: true }),
                });
                if (res.ok) {
                  state.newOAuthClient = await res.json();
                  await fetchNodesAndGateway(false);
                  showToast(t('gwClientRoCreated'), 'ok');
                }
              },
            }, t('gwCreateClientRo'))
          );
          oHead.appendChild(oBtns);
          oauthCard.appendChild(oHead);

          if (state.newOAuthClient) {
            const nc = state.newOAuthClient;
            const box = el('div', { class: 'pairing-box', style: 'flex-direction:column;align-items:stretch;gap:6px;margin-bottom:10px;' });
            box.appendChild(el('div', { class: 'run-id' }, t('gwClientSecretHint')));
            const r1 = el('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;' });
            r1.appendChild(el('div', { class: 'kv-val' }, 'Client ID: ' + nc.client_id));
            r1.appendChild(el('button', { onclick: () => copyText(nc.client_id) }, t('gwCopyId')));
            const r2 = el('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;' });
            r2.appendChild(el('div', { class: 'kv-val' }, 'Client Secret: ' + nc.client_secret));
            r2.appendChild(el('button', { onclick: () => copyText(nc.client_secret) }, t('gwCopySecret')));
            box.appendChild(r1);
            box.appendChild(r2);
            oauthCard.appendChild(box);
          }

          const clients = gw.oauth_clients || [];
          if (clients.length === 0) {
            oauthCard.appendChild(el('div', { class: 'run-id' }, t('gwNoOAuthClients')));
          } else {
            for (const c of clients) {
              const row = el('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 0;border-top:1px solid var(--border);' });
              const info = el('div', { style: 'min-width:0;' });
              info.appendChild(el('div', { class: 'kv-val' }, c.client_id + (c.read_only ? ' [RO]' : ' [FULL]')));
              info.appendChild(el('div', { class: 'run-id' }, c.name + ' · ' + c.created_at));
              row.appendChild(info);
              row.appendChild(
                el('button', {
                  class: 'danger',
                  onclick: async () => {
                    if (!confirm(t('gwConfirmRevoke', { id: c.client_id }))) return;
                    const res = await fetch('/api/gateway/clients/' + encodeURIComponent(c.client_id), { method: 'DELETE' });
                    if (res.ok) {
                      if (state.newOAuthClient && state.newOAuthClient.client_id === c.client_id) state.newOAuthClient = null;
                      await fetchNodesAndGateway(false);
                      showToast(t('gwRevokedToast', { id: c.client_id }), 'ok');
                    }
                  },
                }, t('gwRevoke'))
              );
              oauthCard.appendChild(row);
            }
          }
          body.appendChild(oauthCard);

          const cmdCard = el('div', { class: 'card' });
          const cHead = el('div', { class: 'card-head' });
          cHead.appendChild(el('span', { class: 'card-title' }, t('gwStartCmd')));
          const serveCmd =
            'kdk serve --port 8790 --node-id ' + gw.node_id +
            ' --allow-workspace "' + (gw.allowed_workspaces || []).join(',') + '"' +
            (gw.public_url ? ' --public-url ' + gw.public_url : '');
          cHead.appendChild(el('button', { onclick: () => copyText(serveCmd) }, t('gwCopyCmd')));
          cmdCard.appendChild(cHead);
          cmdCard.appendChild(el('pre', { style: 'margin:0;' }, serveCmd));
          body.appendChild(cmdCard);
        }
        return;
      }

      const isNew = state.nodesPanelMode === 'new';
      const existing = !isNew
        ? (state.nodesData.nodes || []).find((n) => n.id === state.selectedNodeId)
        : null;
      if (!isNew && !existing) {
        body.appendChild(el('div', { class: 'empty' }, t('nodesManagerSub')));
        return;
      }

      title.textContent = isNew ? t('nodeCreateTitle') : t('nodeEditTitle', { id: existing.id });
      sub.textContent = t('mcpConfigFile') + ': ' + (state.nodesData.config_path || '~/.kestreldock/nodes.yaml');

      if (!isNew && existing) {
        actions.appendChild(
          el('button', {
            class: 'ok-btn',
            onclick: async () => {
              const res = await fetch('/api/nodes/' + encodeURIComponent(existing.id) + '/test', { method: 'POST' });
              const data = await res.json();
              if (res.ok && data.online && data.info) {
                state.nodesBanner = {
                  type: 'ok',
                  text: t('nodeTestOk', {
                    ms: data.latencyMs,
                    profile: data.info.profile,
                    pressure: data.info.pressure_level,
                    slots: data.info.active_model_workers + '/' + data.info.effective_model_limit,
                  }),
                };
              } else {
                state.nodesBanner = { type: 'err', text: t('nodeTestFail', { err: data.error || (data.error && data.error.message) || 'unreachable' }) };
              }
              await fetchNodesAndGateway(false);
            },
          }, t('btnTestNode'))
        );
        actions.appendChild(
          el('button', {
            onclick: async () => {
              await fetch('/api/nodes/' + encodeURIComponent(existing.id), {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled: !existing.enabled }),
              });
              await fetchNodesAndGateway(false);
            },
          }, existing.enabled ? t('btnDisable') : t('btnEnable'))
        );
        actions.appendChild(
          el('button', {
            class: 'danger',
            onclick: async () => {
              if (!confirm(t('confirmDeleteNode', { id: existing.id }))) return;
              await fetch('/api/nodes/' + encodeURIComponent(existing.id), { method: 'DELETE' });
              state.nodesPanelMode = 'gateway';
              state.selectedNodeId = null;
              showToast(t('nodeDeleted', { id: existing.id }), 'ok');
              await fetchNodesAndGateway(false);
            },
          }, t('btnDeleteNode'))
        );
      }

      const secConn = el('div', { class: 'form-section' });
      secConn.appendChild(el('div', { class: 'form-section-title' }, t('secConnectionAuth')));
      const grid = el('div', { class: 'form-grid' });
      const mkF = (parentGrid, labelText, inputEl, fullWidth = false) => {
        const f = el('div', { class: 'field' + (fullWidth ? ' field-full' : '') });
        f.appendChild(el('label', {}, labelText));
        f.appendChild(inputEl);
        parentGrid.appendChild(f);
        return inputEl;
      };
      const idInp = mkF(grid, t('lblNodeId'), el('input', { type: 'text', value: existing ? existing.id : '', placeholder: 'gpu-vllm' }));
      if (!isNew) idInp.disabled = true;
      const titleInp = mkF(grid, t('lblNodeTitle'), el('input', { type: 'text', value: existing ? existing.title : '', placeholder: 'Linux NVIDIA GPU Box' }));
      const urlInp = mkF(grid, t('lblNodeUrl'), el('input', { type: 'text', value: existing ? existing.url : '', placeholder: 'https://gpu-box.tailxxxx.ts.net' }), true);
      const tokenInp = mkF(grid, t('lblNodeToken'), el('input', { type: 'text', value: '', placeholder: '\${GPU_NODE_TOKEN}' }), true);
      secConn.appendChild(grid);
      body.appendChild(secConn);

      const secPol = el('div', { class: 'form-section' });
      secPol.appendChild(el('div', { class: 'form-section-title' }, t('secNetworkPolicies')));
      const polGrid = el('div', { class: 'form-grid' });
      const tzSel = el('select');
      tzSel.appendChild(el('option', { value: 'private_lan' }, t('nodeTzPrivate')));
      tzSel.appendChild(el('option', { value: 'public_cloud' }, t('nodeTzPublic')));
      tzSel.value = existing ? existing.trust_zone : 'private_lan';
      mkF(polGrid, t('lblNodeTrustZone'), tzSel);
      const prioInp = mkF(polGrid, t('lblNodePriority'), el('input', { type: 'number', value: String(existing ? existing.priority : 10) }));
      const wsInp = mkF(polGrid, t('lblNodeWorkspace'), el('input', { type: 'text', value: existing && existing.default_workspace ? existing.default_workspace : '', placeholder: '/home/ubuntu/repos' }));
      const tagsInp = mkF(polGrid, t('lblNodeTags'), el('input', { type: 'text', value: existing && existing.tags ? existing.tags.join(', ') : '', placeholder: 'nvidia, vllm, linux' }));
      secPol.appendChild(polGrid);

      const chkRow = el('div', { class: 'form-check-row', style: 'margin-top:12px;margin-bottom:0;' });
      const roChk = el('input', { type: 'checkbox' });
      roChk.checked = Boolean(existing && existing.readonly_only);
      const roLbl = el('label', { class: 'tool-check' });
      roLbl.appendChild(roChk);
      roLbl.appendChild(el('span', {}, t('lblNodeReadOnly')));
      chkRow.appendChild(roLbl);

      const lanChk = el('input', { type: 'checkbox' });
      lanChk.checked = Boolean(existing && existing.allow_private_http);
      const lanLbl = el('label', { class: 'tool-check' });
      lanLbl.appendChild(lanChk);
      lanLbl.appendChild(el('span', {}, t('lblNodePrivateHttp')));
      chkRow.appendChild(lanLbl);
      secPol.appendChild(chkRow);
      body.appendChild(secPol);

      body.appendChild(
        el('button', {
          class: 'primary',
          onclick: async () => {
            const nid = idInp.value.trim();
            if (!nid || !urlInp.value.trim()) {
              state.nodesBanner = { type: 'err', text: t('nodeIdUrlRequired') };
              renderNodesDetail();
              return;
            }
            const payload = {
              title: titleInp.value.trim() || nid,
              url: urlInp.value.trim(),
              trust_zone: tzSel.value,
              priority: Number(prioInp.value) || 0,
              readonly_only: roChk.checked,
              allow_private_http: lanChk.checked,
              default_workspace: wsInp.value.trim() || undefined,
              tags: tagsInp.value.split(',').map((s) => s.trim()).filter(Boolean),
            };
            if (tokenInp.value.trim()) payload.token = tokenInp.value.trim();
            const res = await fetch('/api/nodes/' + encodeURIComponent(nid), {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            });
            const data = await res.json();
            if (!res.ok) {
              state.nodesBanner = { type: 'err', text: (data.error && data.error.message) || t('msgSaveFailed') };
              renderNodesDetail();
              return;
            }
            state.nodesPanelMode = 'edit';
            state.selectedNodeId = nid;
            state.nodesBanner = { type: 'ok', text: t('nodeSaved', { id: nid }) };
            showToast(t('nodeSaved', { id: nid }), 'ok');
            await fetchNodesAndGateway(true);
          },
        }, t('btnSaveNode'))
      );

      if (existing && existing.info) {
        const infoCard = el('div', { class: 'card', style: 'margin-top:16px;' });
        infoCard.appendChild(el('div', { class: 'card-title', style: 'margin-bottom:8px;' }, t('nodeLiveTelemetry')));
        const kv = el('div', { class: 'kv-grid', style: 'margin-bottom:0;' });
        const pairs = [
          [t('nodeProfile'), existing.info.profile],
          [t('nodePressure'), tMap('pressureLabels', existing.info.pressure_level)],
          [t('nodeModelSlots'), existing.info.active_model_workers + ' / ' + existing.info.effective_model_limit],
          [t('nodeQueued'), existing.info.queued_jobs + ' / ' + existing.info.max_queue_size],
          [t('nodeCapabilities'), (existing.info.capabilities || []).join(', ') || '-'],
          [t('nodeEnabledRoles'), String((existing.info.enabled_roles || []).length)],
        ];
        for (const [k, v] of pairs) {
          const b = el('div', { class: 'kv' });
          b.appendChild(el('div', { class: 'kv-label' }, k));
          b.appendChild(el('div', { class: 'kv-val' }, v));
          kv.appendChild(b);
        }
        infoCard.appendChild(kv);
        body.appendChild(infoCard);
      }
    }`;
}
