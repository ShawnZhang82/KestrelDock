import { render } from 'preact';
import './styles/tokens.css';
import './styles/shell.css';
import { App } from './App';

// Apply saved theme synchronously before first paint (zero inline scripts, strict CSP compliant)
try {
  const saved = localStorage.getItem('kestreldock_theme');
  if (saved === 'light' || saved === 'dark') {
    document.documentElement.setAttribute('data-theme', saved);
  }
} catch {
  // ignore storage errors
}

const mount = document.getElementById('root');
if (mount) {
  render(<App />, mount);
}
