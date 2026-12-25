/**
 * Modular Dashboard View — Metrics & Telemetry.
 */

export function renderMetricsViewMarkup(): string {
  return `
      <main id="metricsView" class="storage-view metrics-view" style="display:none;">
        <section class="detail metrics-dashboard-panel">
          <div class="detail-header">
            <div>
              <strong id="metricsTitle">Metrics &amp; Telemetry</strong>
              <div class="run-id" id="metricsSubtitle">Recent samples from this node only.</div>
            </div>
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
              <span class="badge metrics-scope" id="metricsScopeBadge">LOCAL NODE ONLY</span>
              <button id="refreshMetricsBtn" type="button">Refresh</button>
            </div>
          </div>
          <div class="detail-body" id="metricsBody"><div class="empty">Open Metrics to load recent samples.</div></div>
        </section>
      </main>`;
}

export function renderMetricsClientScript(): string {
  return `
    function renderMetricsView() {
      const body = document.getElementById('metricsBody');
      if (!body) return;
      body.replaceChildren();
      if (state.metricsError) { body.appendChild(document.createTextNode(t('metricsLoadError') + ' ' + state.metricsError)); return; }
      const data = state.metricsData;
      if (!data) { body.textContent = state.metricsLoading ? t('metricsLoading') : t('metricsNoSamples'); return; }
      const samples = Array.isArray(data.samples) ? data.samples : [];
      const now = Date.now();
      const freshness = (sample) => {
        const ts = Date.parse(sample.sampledAt);
        if (!Number.isFinite(ts) || !Number.isFinite(sample.freshnessTtlMs) || sample.freshnessTtlMs <= 0) return 'unknown';
        return now - ts <= sample.freshnessTtlMs ? 'fresh' : 'stale';
      };
      const fmt = (sample) => {
        const value = Number(sample.value);
        if (!Number.isFinite(value)) return '—';
        if (sample.unit === 'bytes') {
          if (Math.abs(value) >= 1073741824) return (value / 1073741824).toFixed(2) + ' GiB';
          if (Math.abs(value) >= 1048576) return (value / 1048576).toFixed(2) + ' MiB';
          if (Math.abs(value) >= 1024) return (value / 1024).toFixed(1) + ' KiB';
        }
        if (sample.unit === 'percent') return value.toFixed(1) + '%';
        return value.toLocaleString() + ' ' + sample.unit;
      };
      const fresh = samples.filter((item) => freshness(item.sample) === 'fresh').length;
      const stale = samples.filter((item) => freshness(item.sample) === 'stale').length;
      const unknown = samples.length - fresh - stale;
      const series = new Set(samples.map((item) => item.sample.name + '|' + item.sample.subject.kind + '|' + item.sample.subject.id));
      const grid = document.createElement('div'); grid.className = 'metrics-stat-grid';
      const stat = (label, value, note) => {
        const card = document.createElement('div'); card.className = 'metrics-stat-card';
        const l = document.createElement('div'); l.className = 'metrics-stat-label'; l.textContent = label; card.appendChild(l);
        const v = document.createElement('div'); v.className = 'metrics-stat-value'; v.textContent = String(value); card.appendChild(v);
        if (note) { const n = document.createElement('div'); n.className = 'metrics-stat-note'; n.textContent = note; card.appendChild(n); }
        grid.appendChild(card);
      };
      stat(t('metricsSamplesLabel'), samples.length, data.node_id);
      stat(t('metricsSeriesLabel'), series.size, t('metricsScopeLocal'));
      stat(t('metricsFreshLabel'), fresh, t('metricsUnknownFreshnessLabel') + ': ' + unknown);
      stat(t('metricsStaleLabel'), stale, data.sampled_at ? new Date(data.sampled_at).toLocaleTimeString() : '');
      body.appendChild(grid);

      const controls = document.createElement('div'); controls.className = 'metrics-controls';
      const field = document.createElement('div'); field.className = 'field';
      const label = document.createElement('label'); label.textContent = t('metricsFilterLabel'); label.htmlFor = 'metricsMetricFilter'; field.appendChild(label);
      const select = document.createElement('select'); select.id = 'metricsMetricFilter';
      const all = document.createElement('option'); all.value = 'all'; all.textContent = t('metricsAllMetrics'); select.appendChild(all);
      (state.metricDefinitions || []).forEach((def) => { const option = document.createElement('option'); option.value = def.name; option.textContent = def.name + ' · ' + def.unit; select.appendChild(option); });
      if (state.metricsSelectedName !== 'all' && !(state.metricDefinitions || []).some((def) => def.name === state.metricsSelectedName)) state.metricsSelectedName = 'all';
      select.value = state.metricsSelectedName; select.addEventListener('change', () => { state.metricsSelectedName = select.value; renderMetricsView(); });
      field.appendChild(select); controls.appendChild(field); body.appendChild(controls);

      const chartCard = document.createElement('div'); chartCard.className = 'metrics-chart-card';
      const chartTitle = document.createElement('strong'); chartTitle.textContent = t('metricsTrendTitle'); chartCard.appendChild(chartTitle);
      const chartHost = document.createElement('div'); chartCard.appendChild(chartHost); body.appendChild(chartCard);
      const selectedName = state.metricsSelectedName === 'all' ? (samples[0] ? samples[0].sample.name : '') : state.metricsSelectedName;
      const named = samples.filter((item) => item.sample.name === selectedName);
      if (named.length) {
        const subjectKey = named[0].sample.subject.kind + ':' + named[0].sample.subject.id;
        const points = named.filter((item) => item.sample.subject.kind + ':' + item.sample.subject.id === subjectKey)
          .slice(0, 40).sort((a, b) => Date.parse(a.sample.sampledAt) - Date.parse(b.sample.sampledAt));
        if (points.length >= 2) {
          const values = points.map((item) => Number(item.sample.value));
          let min = Math.min.apply(null, values), max = Math.max.apply(null, values);
          if (max === min) { min -= 1; max += 1; }
          const width = 720, height = 190, left = 28, right = 12, top = 12, bottom = 24;
          const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
          svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height); svg.setAttribute('class', 'metrics-chart');
          const xy = values.map((value, i) => ({ x: left + i * (width - left - right) / Math.max(1, values.length - 1), y: top + (max - value) / (max - min) * (height - top - bottom) }));
          const line = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
          line.setAttribute('points', xy.map((point) => point.x + ',' + point.y).join(' '));
          line.setAttribute('fill', 'none'); line.setAttribute('stroke', 'var(--accent)'); line.setAttribute('stroke-width', '3');
          line.setAttribute('stroke-linecap', 'round'); line.setAttribute('stroke-linejoin', 'round'); svg.appendChild(line);
          xy.forEach((point) => { const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle'); dot.setAttribute('cx', String(point.x)); dot.setAttribute('cy', String(point.y)); dot.setAttribute('r', '3'); dot.setAttribute('fill', 'var(--accent)'); svg.appendChild(dot); });
          chartHost.appendChild(document.createTextNode(subjectKey)); chartHost.appendChild(svg);
          const range = document.createElement('div'); range.className = 'metrics-muted'; range.textContent = new Date(points[0].sample.sampledAt).toLocaleString() + ' — ' + new Date(points[points.length - 1].sample.sampledAt).toLocaleString(); chartHost.appendChild(range);
        } else { chartHost.textContent = t('metricsTrendEmpty'); }
      } else { chartHost.textContent = t('metricsTrendEmpty'); }

      const tableCard = document.createElement('div'); tableCard.className = 'metrics-table-card';
      const tableTitle = document.createElement('strong'); tableTitle.textContent = t('metricsRecentTitle'); tableCard.appendChild(tableTitle);
      const wrap = document.createElement('div'); wrap.className = 'metrics-table-wrap';
      const table = document.createElement('table'); table.className = 'metrics-table';
      const thead = document.createElement('thead'), hr = document.createElement('tr');
      [t('metricsColMetric'),t('metricsColSubject'),t('metricsColValue'),t('metricsColTime'),t('metricsColSource'),t('metricsColConfidence'),t('metricsColFreshness')].forEach((text) => { const th=document.createElement('th'); th.textContent=text; hr.appendChild(th); });
      thead.appendChild(hr); table.appendChild(thead);
      const tbody = document.createElement('tbody');
      const visible = state.metricsSelectedName === 'all' ? samples : samples.filter((item) => item.sample.name === state.metricsSelectedName);
      visible.slice(0, 40).forEach((item) => {
        const sample=item.sample, tr=document.createElement('tr'), values=[sample.name,sample.subject.kind+':'+sample.subject.id,fmt(sample),new Date(sample.sampledAt).toLocaleString(),sample.source,sample.confidence+' · '+sample.attribution,freshness(sample) === 'fresh' ? t('metricsFreshLabel') : freshness(sample) === 'stale' ? t('metricsStaleLabel') : t('metricsUnknownFreshnessLabel')];
        values.forEach((text) => { const td=document.createElement('td'); td.textContent=String(text); tr.appendChild(td); }); tbody.appendChild(tr);
      });
      table.appendChild(tbody); wrap.appendChild(table); tableCard.appendChild(wrap); body.appendChild(tableCard);
      if (!samples.length) body.appendChild(document.createTextNode(t('metricsNoSamples')));
      const updated = document.createElement('div'); updated.className='metrics-muted'; updated.textContent=t('metricsLastUpdated')+': '+(state.metricsLastFetchedAt ? new Date(state.metricsLastFetchedAt).toLocaleString() : '—'); body.appendChild(updated);
    }

    async function fetchMetrics() {
      state.metricsLoading = true; state.metricsError = null; renderMetricsView();
      const button = document.getElementById('refreshMetricsBtn'); if (button) button.disabled = true;
      try {
        const responses = await Promise.all([fetch('/api/metrics/definitions'), fetch('/api/metrics/latest?limit=500')]);
        if (!responses[0].ok || !responses[1].ok) throw new Error('HTTP ' + (!responses[0].ok ? responses[0].status : responses[1].status));
        const definitions = await responses[0].json(); state.metricDefinitions = Array.isArray(definitions.definitions) ? definitions.definitions : [];
        state.metricsData = await responses[1].json(); state.metricsLastFetchedAt = new Date().toISOString();
      } catch (error) { state.metricsError = error && error.message ? error.message : String(error); }
      finally { state.metricsLoading = false; if (button) button.disabled = false; renderMetricsView(); }
    }`;
}
