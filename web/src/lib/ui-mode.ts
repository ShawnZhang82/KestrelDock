import type { HashWorkbenchId, ParsedHashRoute } from './hash-route';

export type DashboardUiMode = 'simple' | 'pro';

export const UI_MODE_STORAGE_KEY = 'kestreldock_ui_mode';

const PRO_ONLY_WORKBENCHES = new Set<HashWorkbenchId>(['work', 'fleet']);
const PRO_ONLY_AGENTS_TABS = new Set<string>(['subagents', 'roles', 'ops']);
const PRO_ONLY_SETTINGS_TABS = new Set<string>(['routing', 'workers', 'roles']);

export function isProOnlyWorkbench(wb: HashWorkbenchId): boolean {
  return PRO_ONLY_WORKBENCHES.has(wb);
}

export function isProOnlyAgentsTab(tab: string | null | undefined): boolean {
  return Boolean(tab && PRO_ONLY_AGENTS_TABS.has(tab));
}

export function isProOnlySettingsTab(tab: string | null | undefined): boolean {
  return Boolean(tab && PRO_ONLY_SETTINGS_TABS.has(tab));
}

export function visibleWorkbenchesForUiMode(
  mode: DashboardUiMode,
): Array<Exclude<HashWorkbenchId, 'chat'>> {
  if (mode === 'simple') {
    return ['workflows', 'agents', 'settings'];
  }
  return ['work', 'workflows', 'agents', 'fleet', 'settings'];
}

export function shouldAutoElevateUiModeForHash(parsed: ParsedHashRoute | null): boolean {
  if (!parsed) return false;
  if (isProOnlyWorkbench(parsed.workbench)) return true;
  if (parsed.workbench === 'agents' && isProOnlyAgentsTab(parsed.subTab)) return true;
  if (parsed.workbench === 'settings' && isProOnlySettingsTab(parsed.subTab)) return true;
  return false;
}

export function readInitialUiMode(initialHash?: ParsedHashRoute | null): DashboardUiMode {
  if (shouldAutoElevateUiModeForHash(initialHash ?? null)) return 'pro';
  try {
    const raw = localStorage.getItem(UI_MODE_STORAGE_KEY);
    if (raw === 'pro' || raw === 'simple') return raw;
  } catch {
    // ignore storage errors
  }
  return 'simple';
}

export function persistUiMode(mode: DashboardUiMode): void {
  try {
    localStorage.setItem(UI_MODE_STORAGE_KEY, mode);
  } catch {
    // ignore storage errors
  }
}
