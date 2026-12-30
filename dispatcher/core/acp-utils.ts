export function extractAcpSessionUpdateText(upd: Record<string, unknown>): string {
  const kind = upd['sessionUpdate'];
  if (typeof kind === 'string' && kind !== 'agent_message_chunk') {
    return '';
  }
  const content = upd['content'];
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    const t = (content as Record<string, unknown>)['text'];
    if (typeof t === 'string') return t;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === 'object' && typeof (part as Record<string, unknown>)['text'] === 'string'
          ? String((part as Record<string, unknown>)['text'])
          : '',
      )
      .join('');
  }
  if (typeof upd['text'] === 'string') return upd['text'];
  if (typeof upd['delta'] === 'string') return upd['delta'];
  return '';
}


export function extractAcpToolProgress(upd: Record<string, unknown>): {
  toolCallId?: string;
  title?: string;
  kind?: string;
  status?: string;
} | null {
  const kind = upd['sessionUpdate'];
  if (kind !== 'tool_call' && kind !== 'tool_call_update') return null;
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const toolCallId = str(upd['toolCallId']);
  const rawTitle = str(upd['title']) || str(upd['name']) || str(upd['toolName']);
  return {
    ...(toolCallId ? { toolCallId } : {}),
    ...(rawTitle ? { title: rawTitle.slice(0, 160) } : {}),
    ...(str(upd['kind']) ? { kind: str(upd['kind']) } : {}),
    ...(str(upd['status']) ? { status: str(upd['status']) } : {}),
  };
}
