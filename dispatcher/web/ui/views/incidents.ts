/**
 * Modular Dashboard View — Operations Incidents.
 */

export function renderIncidentsViewMarkup(): string {
  return `
      <main id="incidentsView" class="storage-view incidents-view" style="display:none;">
        <section class="detail incidents-dashboard-panel">
          <div class="detail-header">
            <div>
              <strong id="incidentsTitle">Operations Incidents</strong>
              <div class="run-id" id="incidentsSubtitle">Inspect active and historical incidents with sanitized evidence.</div>
            </div>
            <button id="refreshIncidentsBtn" type="button">Refresh</button>
          </div>
          <div class="detail-body" id="incidentsBody"><div class="empty">Open Incidents to load the bounded incident history.</div></div>
        </section>
      </main>`;
}

export function renderIncidentsClientScript(): string {
  return `
    function renderIncidentsView() {
      const body = document.getElementById('incidentsBody');
      if (!body) return;
      body.replaceChildren();
      if (state.incidentsError) { body.textContent = t('incidentsLoadError') + ' ' + state.incidentsError; return; }
      const data = state.incidentsData;
      if (!data && state.incidentsLoading) { body.textContent = t('incidentsLoading'); return; }
      const items = data && Array.isArray(data.items) ? data.items : [];
      const controls = document.createElement('div'); controls.className = 'incidents-controls';
      const addSelect = (id, labelText, values, current, onChange) => {
        const field = document.createElement('div'); field.className = 'field';
        const label = document.createElement('label'); label.textContent = labelText; label.htmlFor = id; field.appendChild(label);
        const select = document.createElement('select'); select.id = id;
        values.forEach((item) => { const option = document.createElement('option'); option.value = item.value; option.textContent = item.label; select.appendChild(option); });
        select.value = current; select.addEventListener('change', () => onChange(select.value)); field.appendChild(select); controls.appendChild(field);
      };
      addSelect('incidentStatusFilter', t('incidentsStatusFilter'), [
        { value: 'all', label: t('incidentsAll') }, { value: 'open', label: t('incidentsOpen') },
        { value: 'acknowledged', label: t('incidentsAcknowledged') }, { value: 'resolved', label: t('incidentsResolved') },
      ], state.incidentsFilters.status, (value) => { state.incidentsFilters.status = value; fetchIncidents(true); });
      addSelect('incidentCategoryFilter', t('incidentsCategoryFilter'), [
        { value: 'all', label: t('incidentsAll') }, ...['task','agent','workflow','worker','node','backend','artifact','policy','security','system','approval','review'].map((value) => ({ value, label: value })),
      ], state.incidentsFilters.category, (value) => { state.incidentsFilters.category = value; fetchIncidents(true); });
      addSelect('incidentSeverityFilter', t('incidentsSeverityFilter'), [
        { value: 'all', label: t('incidentsAll') }, ...['debug','info','warning','error','critical'].map((value) => ({ value, label: value })),
      ], state.incidentsFilters.severity, (value) => { state.incidentsFilters.severity = value; fetchIncidents(true); });
      const resourceField = document.createElement('div'); resourceField.className = 'field';
      const resourceLabel = document.createElement('label'); resourceLabel.textContent = t('incidentsResourceFilter'); resourceLabel.htmlFor = 'incidentResourceFilter'; resourceField.appendChild(resourceLabel);
      const resourceInput = document.createElement('input'); resourceInput.id = 'incidentResourceFilter'; resourceInput.value = state.incidentsFilters.resourceId;
      resourceInput.addEventListener('keydown', (event) => { if (event.key === 'Enter') { state.incidentsFilters.resourceId = resourceInput.value.trim(); fetchIncidents(true); } });
      resourceField.appendChild(resourceInput); controls.appendChild(resourceField);
      const applyButton = document.createElement('button'); applyButton.type = 'button'; applyButton.textContent = t('incidentsRefreshText');
      applyButton.addEventListener('click', () => { state.incidentsFilters.resourceId = resourceInput.value.trim(); fetchIncidents(true); }); controls.appendChild(applyButton);
      body.appendChild(controls);

      const layout = document.createElement('div'); layout.className = 'incidents-layout';
      const listCard = document.createElement('div'); listCard.className = 'incidents-list-card';
      const listTitle = document.createElement('strong'); listTitle.textContent = t('incidentsListTitle'); listCard.appendChild(listTitle);
      const tableWrap = document.createElement('div'); tableWrap.className = 'incidents-table-wrap';
      const table = document.createElement('table'); table.className = 'incidents-table';
      const head = document.createElement('thead'); const headRow = document.createElement('tr');
      [t('incidentsColIncident'),t('incidentsColStatus'),t('incidentsColSeverity'),t('incidentsColResource'),t('incidentsColOccurrences'),t('incidentsColLastSeen')].forEach((label) => { const th=document.createElement('th'); th.textContent=label; headRow.appendChild(th); });
      head.appendChild(headRow); table.appendChild(head);
      const tbody = document.createElement('tbody');
      items.forEach((item) => {
        const incident = item.incident; const row = document.createElement('tr');
        const titleCell = document.createElement('td'); const titleButton = document.createElement('button'); titleButton.type='button';
        titleButton.className = 'incident-select' + (state.selectedIncidentId === item.id ? ' selected' : '');
        titleButton.textContent = incident.titleCode; titleButton.addEventListener('click', () => loadIncidentDetail(item.id)); titleCell.appendChild(titleButton); row.appendChild(titleCell);
        const statusCell=document.createElement('td'); const statusPill=document.createElement('span'); statusPill.className='incident-pill '+incident.status; statusPill.textContent=incident.status; statusCell.appendChild(statusPill); row.appendChild(statusCell);
        const severityCell=document.createElement('td'); const severityPill=document.createElement('span'); severityPill.className='incident-pill '+incident.severity; severityPill.textContent=incident.severity; severityCell.appendChild(severityPill); row.appendChild(severityCell);
        [incident.resource.kind+':'+incident.resource.id, String(incident.occurrenceCount), new Date(incident.lastSeenAt).toLocaleString()].forEach((value) => { const td=document.createElement('td'); td.textContent=value; row.appendChild(td); });
        tbody.appendChild(row);
      });
      table.appendChild(tbody); tableWrap.appendChild(table); listCard.appendChild(tableWrap);
      if (!items.length && !state.incidentsLoading) { const empty=document.createElement('div'); empty.className='empty'; empty.textContent=t('incidentsNoItems'); listCard.appendChild(empty); }
      if (data && data.hasMore) { const more=document.createElement('button'); more.type='button'; more.textContent=t('incidentsLoadMore'); more.disabled=state.incidentsLoading; more.addEventListener('click', () => fetchIncidents(false)); listCard.appendChild(more); }
      layout.appendChild(listCard);

      const detailCard = document.createElement('div'); detailCard.className='incidents-detail-card';
      const detailTitle = document.createElement('strong'); detailTitle.textContent=t('incidentsDetailTitle'); detailCard.appendChild(detailTitle);
      const detail = state.incidentDetail;
      if (detail && detail.id === state.selectedIncidentId) {
        const title=document.createElement('h3'); title.textContent=detail.titleCode; detailCard.appendChild(title);
        const meta=document.createElement('div'); meta.className='incident-meta-grid';
        const addMeta=(label,value) => { if (value === undefined || value === null || value === '') return; const item=document.createElement('div'); item.className='incident-meta-item'; const l=document.createElement('div'); l.className='incident-meta-label'; l.textContent=label; const v=document.createElement('div'); v.className='incident-meta-value'; v.textContent=String(value); item.append(l,v); meta.appendChild(item); };
        addMeta(t('incidentsColStatus'),detail.status); addMeta(t('incidentsColSeverity'),detail.severity);
        addMeta(t('incidentsColResource'),detail.resource.kind+':'+detail.resource.id); addMeta(t('incidentsColOccurrences'),detail.occurrenceCount);
        addMeta(t('incidentsFirstSeen'),new Date(detail.firstSeenAt).toLocaleString()); addMeta(t('incidentsLastSeen'),new Date(detail.lastSeenAt).toLocaleString());
        addMeta(t('incidentsRunId'),detail.runId); addMeta(t('incidentsTraceId'),detail.traceId); addMeta(t('incidentsCorrelationId'),detail.correlationId);
        addMeta(t('incidentsResolution'),detail.resolutionCode ? detail.resolutionCode+' · '+(detail.resolvedBy || '') : '');
        detailCard.appendChild(meta);
        const evidenceTitle=document.createElement('h4'); evidenceTitle.textContent=t('incidentsEvidenceTitle'); detailCard.appendChild(evidenceTitle);
        (Array.isArray(detail.evidence) ? detail.evidence : []).forEach((evidence) => {
          const item=document.createElement('div'); item.className='incident-evidence';
          const title=document.createElement('div'); title.className='incident-evidence-title'; title.textContent=evidence.eventType+' · '+evidence.summaryCode; item.appendChild(title);
          const time=document.createElement('div'); time.className='incident-meta-label'; time.textContent=new Date(evidence.occurredAt).toLocaleString()+' · '+evidence.severity; item.appendChild(time);
          const details=document.createElement('div'); details.className='incident-evidence-details';
          details.textContent=Object.entries(evidence.details || {}).map(([key,value]) => key+': '+String(value)).join(' · '); item.appendChild(details);
          detailCard.appendChild(item);
        });
      } else {
        const empty=document.createElement('div'); empty.className='empty'; empty.textContent=state.incidentDetailError || t('incidentsSelectPrompt'); detailCard.appendChild(empty);
      }
      const note=document.createElement('div'); note.className='incidents-readonly-note'; note.textContent=t('incidentsReadonlyNote'); detailCard.appendChild(note);
      layout.appendChild(detailCard); body.appendChild(layout);
      const updated=document.createElement('div'); updated.className='metrics-muted'; updated.textContent=(state.incidentLastFetchedAt ? new Date(state.incidentLastFetchedAt).toLocaleString() : ''); body.appendChild(updated);
    }

    async function loadIncidentDetail(id) {
      state.selectedIncidentId = id; state.incidentDetail = null; state.incidentDetailError = null; renderIncidentsView();
      try {
        const response = await fetch('/api/incidents/' + encodeURIComponent(id));
        if (!response.ok) throw new Error('HTTP ' + response.status);
        state.incidentDetail = await response.json();
      } catch (error) { state.incidentDetailError = error && error.message ? error.message : String(error); }
      renderIncidentsView();
    }

    async function fetchIncidents(reset) {
      if (reset) { state.incidentsData = null; state.selectedIncidentId = null; state.incidentDetail = null; state.incidentDetailError = null; }
      state.incidentsLoading = true; state.incidentsError = null; renderIncidentsView();
      const button=document.getElementById('refreshIncidentsBtn'); if (button) button.disabled=true;
      try {
        const params=new URLSearchParams(); params.set('limit','100');
        const filters=state.incidentsFilters;
        if (filters.status !== 'all') params.set('status',filters.status);
        if (filters.category !== 'all') params.set('category',filters.category);
        if (filters.severity !== 'all') params.set('severity',filters.severity);
        if (filters.resourceId) params.set('resource_id',filters.resourceId);
        if (!reset && state.incidentsData && state.incidentsData.nextAfterId) params.set('after_id',String(state.incidentsData.nextAfterId));
        const response=await fetch('/api/incidents?'+params.toString());
        if (!response.ok) throw new Error('HTTP '+response.status);
        const page=await response.json();
        if (reset || !state.incidentsData) state.incidentsData=page;
        else state.incidentsData={ ...page, items:[...(state.incidentsData.items || []),...(page.items || [])] };
        state.incidentLastFetchedAt=new Date().toISOString();
      } catch (error) { state.incidentsError=error && error.message ? error.message : String(error); }
      finally { state.incidentsLoading=false; if (button) button.disabled=false; renderIncidentsView(); }
    }`;
}
