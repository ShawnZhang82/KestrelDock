export type HashWorkbenchId = 'chat' | 'work' | 'workflows' | 'agents' | 'fleet' | 'settings';

export interface ParsedHashChatTarget {
  kind: 'agent' | 'group';
  id: string;
}

export interface ParsedHashRoute {
  workbench: HashWorkbenchId;
  subTab: string | null;
  threadId: string | null;
  chatTarget?: ParsedHashChatTarget;
}

const VALID_WORKBENCHES = new Set<string>(['chat', 'work', 'workflows', 'agents', 'fleet', 'settings']);

const VALID_SUBTABS: Record<Exclude<HashWorkbenchId, 'chat'>, ReadonlySet<string>> = {
  work: new Set(['tasks', 'sessions', 'projects']),
  workflows: new Set(['catalog', 'runs', 'templates', 'fleet']),
  agents: new Set(['assistants', 'subagents', 'roles', 'teams', 'schedules', 'ops']),
  fleet: new Set(['nodes', 'upgrade', 'incidents', 'storage', 'ops_automation']),
  settings: new Set(['models', 'mcp', 'routing', 'workers', 'roles']),
};

export function parseHashRoute(rawHash: string): ParsedHashRoute | null {
  const cleaned = String(rawHash || '').replace(/^#\/?/, '').trim();
  if (!cleaned) return null;
  const parts = cleaned.split('/').filter(Boolean);
  const first = parts[0];
  if (!first || !VALID_WORKBENCHES.has(first)) return null;
  const wb = first as HashWorkbenchId;
  if (wb === 'chat') {
    const second = parts[1];
    if (!second) return { workbench: 'chat', subTab: null, threadId: null };
    if ((second === 'agent' || second === 'group') && parts[2]) {
      try {
        const id = decodeURIComponent(parts[2]).trim();
        if (id) {
          return { workbench: 'chat', subTab: null, threadId: null, chatTarget: { kind: second, id } };
        }
      } catch {
        return { workbench: 'chat', subTab: null, threadId: null };
      }
      return { workbench: 'chat', subTab: null, threadId: null };
    }
    try {
      const tid = decodeURIComponent(second).trim();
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
  chatTarget?: ParsedHashChatTarget | null;
}): string {
  if (route.workbench === 'chat') {
    if (route.threadId) return `#/chat/${encodeURIComponent(route.threadId)}`;
    if (route.chatTarget?.id) {
      return `#/chat/${route.chatTarget.kind}/${encodeURIComponent(route.chatTarget.id)}`;
    }
    return '#/chat';
  }
  const valid = route.subTab && VALID_SUBTABS[route.workbench].has(route.subTab) ? route.subTab : null;
  return valid ? `#/${route.workbench}/${valid}` : `#/${route.workbench}`;
}
