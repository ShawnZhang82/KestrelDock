import { useEffect, useState } from 'preact/hooks';
import { resolveAvatarRenderSpec } from '../lib/domain-normalizers';

const PRESET_AVATARS: Record<string, { emoji: string; bg: string }> = {
  owl: { emoji: '🦉', bg: '#f3e8ff' },
  fox: { emoji: '🦊', bg: '#ffedd5' },
  sparkles: { emoji: '✨', bg: '#fef9c3' },
  shield: { emoji: '🛡️', bg: '#dbeafe' },
  robot: { emoji: '🤖', bg: '#e2e8f0' },
  cat: { emoji: '🐱', bg: '#fce7f3' },
  dog: { emoji: '🐶', bg: '#fef3c7' },
  panda: { emoji: '🐼', bg: '#dcfce7' },
  rocket: { emoji: '🚀', bg: '#e0e7ff' },
  bulb: { emoji: '💡', bg: '#fef08a' },
  book: { emoji: '📚', bg: '#ccfbf1' },
  compass: { emoji: '🧭', bg: '#cffafe' },
};

export function AgentAvatar(props: {
  avatar?: string | null;
  agentId?: string;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}) {
  const agentId = props.agentId ?? '';
  const spec = resolveAvatarRenderSpec(props.avatar, agentId);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  useEffect(() => {
    setFailedUrl(null);
  }, [spec.value]);

  const size = props.size ?? 'md';
  const cls = `agent-avatar agent-avatar-${size}${props.className ? ` ${props.className}` : ''}`;

  if (spec.kind === 'image' && failedUrl !== spec.value) {
    return (
      <span class={`${cls} agent-avatar-preset`} aria-hidden="true">
        <img
          src={spec.value}
          alt=""
          class="agent-avatar-img"
          referrerPolicy="no-referrer"
          onError={() => setFailedUrl(spec.value)}
        />
      </span>
    );
  }
  if (spec.kind === 'preset' && PRESET_AVATARS[spec.value]) {
    const p = PRESET_AVATARS[spec.value]!;
    return (
      <span class={`${cls} agent-avatar-preset`} style={{ background: p.bg }} aria-hidden="true">
        {p.emoji}
      </span>
    );
  }
  return (
    <span class={`${cls} agent-avatar-preset`} aria-hidden="true">
      {spec.kind === 'image' || (spec.kind === 'preset') ? spec.fallbackEmoji : spec.value}
    </span>
  );
}
