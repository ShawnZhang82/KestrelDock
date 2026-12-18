import type { WorkerExecutionContext } from './types.js';
import type { LogStructuredOutputCallback } from './log-manager.js';

export const MAX_STRUCTURED_WORKER_LOG_BYTES = 4096;

/**
 * Mirrors already-redacted worker.log output into the task event stream.
 * The raw worker.log write must succeed before this callback is invoked.
 */
export function buildWorkerLogCallback(ctx: WorkerExecutionContext): LogStructuredOutputCallback {
  return (redactedText) => {
    if (!redactedText) return;
    let message = '';
    let messageBytes = 0;
    let truncated = false;
    for (const character of redactedText) {
      const characterBytes = Buffer.byteLength(character, 'utf8');
      if (messageBytes + characterBytes > MAX_STRUCTURED_WORKER_LOG_BYTES) {
        truncated = true;
        break;
      }
      message += character;
      messageBytes += characterBytes;
    }
    const agentId = ctx.request.agent_id;
    ctx.onEvent({
      type: 'worker_log',
      source: agentId ? 'agent' : 'worker',
      component: ctx.role.adapter,
      level: 'info',
      message,
      ...(truncated ? { truncated: true } : {}),
      ...(agentId ? { agent_id: agentId } : {}),
      ...(ctx.request.agent_version ? { agent_version: ctx.request.agent_version } : {}),
    });
  };
}
