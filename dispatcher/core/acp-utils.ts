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
