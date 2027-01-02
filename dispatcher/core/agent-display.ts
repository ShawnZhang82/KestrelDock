export const AGENT_NICKNAME_MAX = 32;
export const AGENT_AVATAR_MAX = 512;

export const BUILTIN_SYSTEM_ASSISTANT_IDS = [
  'general-assistant',
  'coding-assistant',
  'office-assistant',
  'ops-assistant',
] as const;

export type BuiltinSystemAssistantId = (typeof BUILTIN_SYSTEM_ASSISTANT_IDS)[number];

const BUILTIN_SYSTEM_ASSISTANT_ID_SET: ReadonlySet<string> = new Set(BUILTIN_SYSTEM_ASSISTANT_IDS);

export function isBuiltinSystemAssistantId(id: string): id is BuiltinSystemAssistantId {
  return BUILTIN_SYSTEM_ASSISTANT_ID_SET.has(id);
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function validateNickname(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') throw new Error('Invalid agent nickname: must be a string');
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > AGENT_NICKNAME_MAX || CONTROL_CHAR_RE.test(raw)) {
    throw new Error(`Invalid agent nickname: must be <= ${AGENT_NICKNAME_MAX} characters without control characters`);
  }
  return trimmed;
}

export function validateAvatarValue(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') throw new Error('Invalid agent avatar: must be a string');
  const s = raw.trim();
  if (!s) return undefined;
  if (s.length > AGENT_AVATAR_MAX) throw new Error('Invalid agent avatar: exceeds maximum length');
  if (s.startsWith('preset:')) {
    if (!/^preset:[a-z0-9_-]{1,32}$/.test(s)) throw new Error(`Invalid agent avatar preset id: ${s}`);
    return s;
  }
  if (s.startsWith('https://') || s.startsWith('http://')) {
    try {
      const u = new URL(s);
      if (!u.hostname || CONTROL_CHAR_RE.test(s)) throw new Error('bad url');
    } catch {
      throw new Error(`Invalid agent avatar URL: ${s}`);
    }
    return s;
  }
  if (
    [...s].length > 16 ||
    CONTROL_CHAR_RE.test(s) ||
    s.includes('<') ||
    s.includes('>')
  ) {
    throw new Error('Invalid agent avatar: emoji must be short and contain no markup or control characters');
  }
  return s;
}

export function computeAgentDisplayName(input: {
  id: string;
  nickname?: string | null;
  description?: string | null;
  chat_exposure?: 'assistant' | 'subagent';
}): string {
  const nickname = input.nickname?.trim();
  if (nickname) return nickname;
  if (input.chat_exposure === 'assistant') return input.description?.trim() || input.id;
  return input.id;
}

export function defaultAvatarForAgent(id: string): string {
  if (id === 'general-assistant') return '✦';
  if (id === 'coding-assistant') return '💻';
  if (id === 'office-assistant') return '📄';
  if (id === 'ops-assistant') return '🛡';
  return '🤖';
}

export function hasRuntimeOverlayFields(ov: Record<string, unknown> | undefined): boolean {
  if (!ov) return false;
  return Object.keys(ov).some((k) => k !== 'hidden' && k !== 'nickname' && k !== 'avatar' && k !== 'chat_pinned');
}
