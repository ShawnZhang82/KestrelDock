export type HashWorkbenchId = 'chat' | 'work' | 'workflows' | 'agents' | 'fleet' | 'settings';

export interface ParsedHashRoute {
  workbench: HashWorkbenchId;
  subTab: string | null;
  threadId: string | null;
}

const VALID_WORKBENCHES = new Set<string>(['chat', 'work', 'workflows', 'agents', 'fleet', 'settings']);

const VALID_SUBTABS: Record<Exclude<HashWorkbenchId, 'chat'>, ReadonlySet<string>> = {
  work: new Set(['tasks', 'sessions', 'projects']),
  workflows: new Set(['catalog', 'runs', 'templates', 'fleet']),
  agents: new Set(['assistants', 'subagents', 'roles', 'teams', 'schedules', 'ops']),
  fleet: new Set(['nodes', 'upgrade', 'incidents', 'storage', 'ops_automation']),
  settings: new Set(['models', 'workers', 'mcp']),
};

export function parseHashRoute(rawHash: string): ParsedHashRoute | null {
  const cleaned = String(rawHash || '').replace(/^#\/?/, '').trim();
  if (!cleaned) return null;
  const parts = cleaned.split('/').filter(Boolean);
  const first = parts[0];
  if (!first || !VALID_WORKBENCHES.has(first)) return null;
  const wb = first as HashWorkbenchId;
  if (wb === 'chat') {
    const rawTid = parts[1];
    if (!rawTid) return { workbench: 'chat', subTab: null, threadId: null };
    try {
      const tid = decodeURIComponent(rawTid).trim();
      return { workbench: 'chat', subTab: null, threadId: tid || null };
    } catch {
      return { workbench: 'chat', subTab: null, threadId: null };
    }
  }
  const candidateSub = parts[1] ?? null;
  const validSub = candidateSub && VALID_SUBTABS[wb].has(candidateSub) ? candidateSub : null;
  return { workbench: wb, subTab: validSub, threadId: null };
}

export function formatHashRoute(route: {
  workbench: HashWorkbenchId;
  subTab?: string | null;
  threadId?: string | null;
}): string {
  if (route.workbench === 'chat') {
    return route.threadId ? `#/chat/${encodeURIComponent(route.threadId)}` : '#/chat';
  }
  const valid = route.subTab && VALID_SUBTABS[route.workbench].has(route.subTab) ? route.subTab : null;
  return valid ? `#/${route.workbench}/${valid}` : `#/${route.workbench}`;
}
