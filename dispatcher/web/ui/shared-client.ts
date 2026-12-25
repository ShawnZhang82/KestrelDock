/**
 * Phase 0 — Shared safe DOM, SVG, tablist, and fetch helpers for Dashboard v2 views.
 * Never uses innerHTML with untrusted data; all strings are attached via textContent.
 */
export function renderSharedClientHelpers(): string {
  return `
    // ---- Control Plane v2 Shared Safe Helpers (Phase 0) ----
    function kdkEl(tag, attrs, ...children) {
      const node = document.createElement(tag);
      if (attrs && typeof attrs === 'object') {
        for (const [k, v] of Object.entries(attrs)) {
          if (v === undefined || v === null || v === false) continue;
          if (k === 'class') node.className = String(v);
          else if (k === 'style' && typeof v === 'string') node.setAttribute('style', v);
          else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
          else if (k === 'checked' && 'checked' in node) node.checked = Boolean(v);
          else if (k === 'value' && 'value' in node) node.value = String(v);
          else if (k === 'disabled' && 'disabled' in node) node.disabled = Boolean(v);
          else if (v === true) node.setAttribute(k, '');
          else node.setAttribute(k, String(v));
        }
      }
      for (const child of children) {
        if (child === undefined || child === null || child === false) continue;
        if (Array.isArray(child)) {
          for (const nested of child) {
            if (nested !== undefined && nested !== null && nested !== false) {
              node.appendChild(typeof nested === 'string' || typeof nested === 'number' ? document.createTextNode(String(nested)) : nested);
            }
          }
        } else {
          node.appendChild(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
        }
      }
      return node;
    }

    function kdkSvg(tag, attrs, ...children) {
      const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
      if (attrs && typeof attrs === 'object') {
        for (const [k, v] of Object.entries(attrs)) {
          if (v !== undefined && v !== null) node.setAttribute(k, String(v));
        }
      }
      for (const child of children) {
        if (child === undefined || child === null || child === false) continue;
        node.appendChild(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
      }
      return node;
    }

    async function kdkFetch(url, options) {
      const res = await fetch(url, options);
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
      if (!res.ok) {
        const msg = (data && data.error && (data.error.message || data.error.code)) || (data && data.message) || ('HTTP ' + res.status);
        const err = new Error(String(msg));
        err.status = res.status;
        err.data = data;
        throw err;
      }
      return data;
    }

    function kdkRenderTabs(items, activeId, onSelect, ariaLabel) {
      const bar = kdkEl('div', { class: 'cp-tablist', role: 'tablist', 'aria-label': ariaLabel || 'View Tabs' });
      for (const item of items) {
        const selected = item.id === activeId;
        const btn = kdkEl('button', {
          type: 'button',
          class: 'cp-tab',
          role: 'tab',
          'aria-selected': selected ? 'true' : 'false',
          onclick: () => onSelect(item.id),
        }, item.label);
        bar.appendChild(btn);
      }
      return bar;
    }

    function kdkBanner(kind, message) {
      if (!message) return null;
      return kdkEl('div', { class: 'cp-banner ' + (kind || 'info'), role: 'status', 'aria-live': 'polite' },
        kdkEl('span', {}, String(message)),
      );
    }

    function kdkFmtBytes(bytes) {
      const n = Number(bytes);
      if (!Number.isFinite(n) || n < 0) return '-';
      if (n < 1024) return n + ' B';
      if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
      if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
      return (n / 1073741824).toFixed(2) + ' GB';
    }

    function kdkSafeHref(rawUrl) {
      if (typeof rawUrl !== 'string') return null;
      const trimmed = rawUrl.trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('\\\\')) return null;
      if (trimmed.startsWith('/')) return trimmed;
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          return parsed.href;
        }
      } catch {
        return null;
      }
      return null;
    }

    function kdkSafeSameOriginApiUrl(rawUrl) {
      if (typeof rawUrl !== 'string') return null;
      const trimmed = rawUrl.trim();
      if (!trimmed.startsWith('/api/') || trimmed.startsWith('//')) return null;
      return trimmed;
    }
  `;
}
