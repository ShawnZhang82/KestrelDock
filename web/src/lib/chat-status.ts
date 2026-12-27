export function getWorkingIndicatorText(lang: 'zh' | 'en', agentLabel: string): { title: string; detail: string } {
  const label = agentLabel.trim() || 'Agent';
  return lang === 'zh'
    ? { title: '消息已发送', detail: `${label} 正在处理，请稍候…` }
    : { title: 'Message sent', detail: `${label} is working on your request…` };
}
