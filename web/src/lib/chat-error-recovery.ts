export interface ChatErrorRecoveryAdvice {
  category: 'local_unreachable' | 'auth_failed' | 'rate_limited' | 'model_not_found' | 'no_model' | 'generic';
  title: string;
  explanation: string;
  primaryActionLabel?: string;
  primaryActionKind?: 'setup_wizard' | 'open_models';
  secondaryActionLabel?: string;
  secondaryActionKind?: 'setup_wizard' | 'open_models';
}

export function diagnoseChatError(rawError: string | null | undefined, zh: boolean): ChatErrorRecoveryAdvice | null {
  const text = (rawError ?? '').trim();
  if (!text) return null;
  const lower = text.toLowerCase();

  const isLocalRefused =
    (lower.includes('econnrefused') || lower.includes('fetch failed') || lower.includes('connection refused')) &&
    (lower.includes('127.0.0.1') || lower.includes('localhost') || lower.includes('8080') || lower.includes('8800') || lower.includes('11434'));

  if (isLocalRefused) {
    return {
      category: 'local_unreachable',
      title: zh ? '未检测到正在运行的本机模型服务' : 'Local model server is not running',
      explanation: zh
        ? '当前默认指向本机推理端口，但本机尚未启动对应模型服务。你可以用 1 分钟向导接入 DeepSeek / OpenAI / Gemini 云端 Key，或自动扫描本机 Ollama / oMLX。'
        : 'The default local endpoint is not running. Use the 1-minute wizard to connect a cloud API key or auto-detect Ollama / oMLX.',
      primaryActionLabel: zh ? '⚡ 打开 1 步配置向导' : '⚡ Open Quick Setup Wizard',
      primaryActionKind: 'setup_wizard',
      secondaryActionLabel: zh ? '前往模型设置' : 'Model Settings',
      secondaryActionKind: 'open_models',
    };
  }

  if (
    lower.includes('401') ||
    lower.includes('403') ||
    lower.includes('unauthorized') ||
    lower.includes('invalid_api_key') ||
    lower.includes('incorrect api key') ||
    lower.includes('authentication')
  ) {
    return {
      category: 'auth_failed',
      title: zh ? '模型 API 密钥鉴权失败' : 'Model API key authentication failed',
      explanation: zh
        ? '上游模型服务拒绝了当前 API Key（可能密钥复制不完整、已过期或无权限）。重新填入有效 Key 即可恢复对话。'
        : 'The upstream provider rejected the API key. Re-enter a valid key or switch providers to resume.',
      primaryActionLabel: zh ? '🔑 重新配置密钥' : '🔑 Reconfigure API Key',
      primaryActionKind: 'setup_wizard',
      secondaryActionLabel: zh ? '管理模型后端' : 'Manage Backends',
      secondaryActionKind: 'open_models',
    };
  }

  if (lower.includes('429') || lower.includes('rate limit') || lower.includes('rate_limit') || lower.includes('quota') || lower.includes('insufficient_quota')) {
    return {
      category: 'rate_limited',
      title: zh ? '模型额度不足或触发限流 (429)' : 'Model quota exceeded or rate-limited (429)',
      explanation: zh
        ? '当前模型密钥配额已用尽或请求频率受限。可切换至另一个厂商/本地模型，或在后端设置中添加备用 Key。'
        : 'The current key hit a rate limit or quota cap. Switch to another backend or add a fallback key.',
      primaryActionLabel: zh ? '⚙ 切换默认模型' : '⚙ Switch Default Model',
      primaryActionKind: 'open_models',
      secondaryActionLabel: zh ? '接入新厂商' : 'Add Provider',
      secondaryActionKind: 'setup_wizard',
    };
  }

  if (lower.includes('model_not_found') || (lower.includes('model') && lower.includes('not found')) || lower.includes('does not exist')) {
    return {
      category: 'model_not_found',
      title: zh ? '当前绑定的模型 ID 不可用' : 'Configured model ID was not found',
      explanation: zh
        ? '服务端未找到当前配置的模型名称（常见于占位模型 local-gguf 或厂商模型更名）。运行一次自动发现即可选中可用模型。'
        : 'The provider does not recognize the configured model ID. Run quick setup to auto-discover valid models.',
      primaryActionLabel: zh ? '⚡ 自动发现并重新绑定' : '⚡ Auto-Discover & Bind Model',
      primaryActionKind: 'setup_wizard',
      secondaryActionLabel: zh ? '手动选择模型' : 'Pick Model Manually',
      secondaryActionKind: 'open_models',
    };
  }

  if (lower.includes('no backend') || lower.includes('no healthy backend') || lower.includes('backend_unavailable') || lower.includes('not configured')) {
    return {
      category: 'no_model',
      title: zh ? '尚未接通可用的大模型' : 'No reachable model backend configured',
      explanation: zh
        ? '请先配置 1 个云端 API Key 或启动本机推理服务，完成后「通用助手」与「运维管家」即可开箱使用。'
        : 'Connect one cloud API key or local runtime to activate the built-in assistants.',
      primaryActionLabel: zh ? '⚡ 1 步接通大模型' : '⚡ Quick Model Setup',
      primaryActionKind: 'setup_wizard',
    };
  }

  return {
    category: 'generic',
    title: zh ? '本次请求未能完成' : 'Request could not be completed',
    explanation: text,
  };
}
