import { useState } from 'preact/hooks';
import { api } from '../lib/api';
import { type Lang, t } from '../lib/i18n';

interface AuthGateProps {
  lang: Lang;
  initialError?: string;
  onAuthenticated: () => void;
}

export function AuthGate({ lang, initialError, onAuthenticated }: AuthGateProps) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(initialError ?? '');

  async function handleSubmit(ev: Event) {
    ev.preventDefault();
    const trimmed = token.trim();
    if (!trimmed) {
      setError('Token is required.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await api.login(trimmed);
      setToken('');
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div id="dashboardAuthGate" class="auth-overlay" role="dialog" aria-modal="true" aria-labelledby="authTitle">
      <form class="auth-card" onSubmit={handleSubmit}>
        <h2 id="authTitle" style={{ margin: 0, fontSize: '18px' }}>{t(lang, 'signInTitle')}</h2>
        <p style={{ margin: 0, color: 'var(--text-muted)', fontSize: '13px' }}>{t(lang, 'signInLead')}</p>
        <input
          class="auth-input"
          type="password"
          autocomplete="current-password"
          maxLength={4096}
          value={token}
          onInput={(e) => setToken((e.currentTarget as HTMLInputElement).value)}
          placeholder="kdk_..."
          required
        />
        {error && (
          <div role="alert" style={{ color: 'var(--err)', fontSize: '12.5px' }}>{error}</div>
        )}
        <button class="pill-btn primary" type="submit" disabled={busy} style={{ justifyContent: 'center', padding: '9px 14px' }}>
          {busy ? t(lang, 'sending') : t(lang, 'signInBtn')}
        </button>
      </form>
    </div>
  );
}
