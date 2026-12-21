const SAFE_SUBPROCESS_ENV_KEYS = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'LANG', 'LC_ALL', 'LC_CTYPE',
  'TMPDIR', 'TMP', 'TEMP', 'TZ',
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'HOMEDRIVE', 'HOMEPATH',
  'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'SYSTEMDRIVE', 'PROGRAMFILES', 'PROGRAMDATA', 'OS',
  'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
  // Standard non-sensitive developer toolchain & XDG paths
  'GOPATH', 'GOMODCACHE', 'GOCACHE', 'CARGO_HOME', 'RUSTUP_HOME',
  'VIRTUAL_ENV', 'NVM_DIR', 'FNM_DIR', 'PYENV_ROOT', 'VOLTA_HOME',
  'PNPM_HOME', 'BUN_INSTALL',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR',
  'DOCKER_HOST', 'NO_PROXY', 'no_proxy',
]);

const DANGEROUS_SUBPROCESS_ENV_KEYS = new Set([
  'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'NODE_OPTIONS',
  'BASH_ENV', 'ENV', 'PYTHONPATH', 'PYTHONHOME', 'PYTHONSTARTUP', 'NODE_PATH',
  'RUBYOPT', 'RUBYLIB', 'PERL5OPT', 'PERL5LIB', 'ZDOTDIR', 'GIT_SSH_COMMAND',
  'SSH_AUTH_SOCK', 'SSH_ASKPASS', 'GIT_ASKPASS', 'KRB5CCNAME', 'SSLKEYLOGFILE',
  'DOCKER_AUTH_CONFIG', 'DOCKER_CONFIG', 'KUBECONFIG', 'GOOGLE_APPLICATION_CREDENTIALS',
  'CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE', 'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_CONFIG_FILE', 'NPM_CONFIG_USERCONFIG', 'NETRC', 'OTEL_EXPORTER_OTLP_HEADERS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'FTP_PROXY',
]);

const SENSITIVE_ENV_NAME =
  /(?:^|_)(?:API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|AUTH[_-]?(?:TOKEN|CONFIG|CREDENTIAL)|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|PRIVATE[_-]?KEY|ACCESS[_-]?KEY)(?:_|$)|(?:PASSWORD|PASSWD|_PWD|_TOKEN|_SECRET)$/i;
const SENSITIVE_CONNECTION_ENV_NAME =
  /^(?:DATABASE|DB|REDIS|MONGO(?:DB)?|POSTGRES|MYSQL|AMQP|RABBITMQ)(?:_URL|_URI|_DSN|_CONNECTION_STRING)$/i;
const SENSITIVE_CONFIG_ENV_KEYS = new Set([
  'KUBECONFIG', 'DOCKER_AUTH_CONFIG', 'DOCKER_CONFIG', 'GOOGLE_APPLICATION_CREDENTIALS',
  'CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_CONFIG_FILE',
  'NPM_CONFIG_USERCONFIG', 'NETRC', 'OTEL_EXPORTER_OTLP_HEADERS',
]);

const SENSITIVE_JSON_FIELD_NAMES = new Set([
  'apikey', 'xapikey', 'accesskey', 'accesskeyid', 'secretaccesskey', 'awsaccesskeyid',
  'awssecretaccesskey', 'aws session token'.replace(/ /g, ''), 'awssessiontoken', 'sessiontoken',
  'accesstoken', 'refreshtoken', 'authtoken', 'token', 'clientsecret', 'clientassertion',
  'clientcertificate', 'secret', 'password', 'passwd', 'credential', 'credentials',
  'authorization', 'proxyauthorization', 'cookie', 'setcookie', 'mastertoken', 'gatewaytoken',
  'privatekey', 'privatekeypem', 'databaseurl', 'dburl', 'redisurl', 'mongouri', 'mongodburi',
  'postgresurl', 'mysqlurl', 'connectionstring', 'dsn',
]);

const SENSITIVE_FIELD_VALUE =
  /(["']?(?:api[_-]?key|x-api-key|aws[_-]?access[_-]?key[_-]?id|aws[_-]?secret[_-]?access[_-]?key|secret[_-]?access[_-]?key|aws[_-]?session[_-]?token|session[_-]?token|access[_-]?token|refresh[_-]?token|client[_-]?secret|client[_-]?assertion|client[_-]?certificate|secret|password|passwd|credential|credentials|authorization|proxy-authorization|cookie|set-cookie|auth[_-]?token|master[_-]?token|gateway[_-]?token|private[_-]?key|database[_-]?url|connection[_-]?string|dsn|jwt|token)(?:[_-]?(?:value|text|data|header|param|query|hash|pem|file))?["']?\s*[:=]\s*)("[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}\]]+)/gi;
const CLI_SECRET_ARGUMENT =
  /((?:--?)(?:api[-_]?key|aws[-_]?access[-_]?key[-_]?id|aws[-_]?secret[-_]?access[-_]?key|aws[-_]?session[-_]?token|access[-_]?token|refresh[-_]?token|session[-_]?token|token|password|passwd|secret|client[-_]?secret|cookie|credential)(?:=|\s+))("[^"\r\n]*"|'[^'\r\n]*'|[^\s]+)/gi;
const FAST_REDACTION_HINT = /(?:-----BEGIN|authorization|bearer|basic|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|client[_-]?assertion|client[_-]?certificate|secret|password|passwd|credential|private[_-]?key|https?:\/\/|eyJ[A-Za-z0-9_-]{8,}|sk-|gh[pousr]_|github_pat_|AKIA|ASIA|xox[baprs]-|glpat-|npm_|pypi-|AIza|ya29\.)/i;

const PRIVATE_KEY_BLOCK =
  /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?-----END \1-----/gi;
const KNOWN_SECRET_PLACEHOLDERS = new Set([
  'local', 'kestreldock-local', 'changeme', 'change-me', 'none', 'null', 'undefined',
]);
export const SECRET_REDACTION_STREAM_OVERLAP_CHARS = 16 * 1024;
const knownSecrets = new Set<string>();

/** True when an environment variable name conventionally carries a credential. */
export function isSensitiveEnvKey(name: string): boolean {
  const key = name.trim();
  return SENSITIVE_ENV_NAME.test(key) || SENSITIVE_CONNECTION_ENV_NAME.test(key) || SENSITIVE_CONFIG_ENV_KEYS.has(key.toUpperCase());
}

/**
 * Builds a minimal child-process environment. Host process secrets are never inherited;
 * caller overrides with credential-like names or loader-injection variables are rejected.
 */
export function buildSafeSubprocessEnv(overrides: Record<string, string> = {}): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const key of SAFE_SUBPROCESS_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) safe[key] = value;
  }
  for (const [rawKey, value] of Object.entries(overrides)) {
    const key = rawKey.trim();
    const normalized = key.toUpperCase();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (DANGEROUS_SUBPROCESS_ENV_KEYS.has(normalized) || normalized.startsWith('LD_') || normalized.startsWith('DYLD_') || isSensitiveEnvKey(key)) continue;
    if (SAFE_SUBPROCESS_ENV_KEYS.has(normalized) && !['TMPDIR', 'TMP', 'TEMP'].includes(normalized)) continue;
    safe[key] = String(value ?? '');
  }
  return safe;
}

/** Register an in-memory secret so known credentials are removed even without a key label. */
/** Return the beginning of an unfinished suffix that may be part of a registered secret. */
export function getRegisteredSecretPrefixStart(text: string): number | null {
  let bestLength = 0;
  for (const secret of knownSecrets) {
    const maxLength = Math.min(text.length, secret.length - 1);
    for (let length = maxLength; length > bestLength; length -= 1) {
      if (text.endsWith(secret.slice(0, length))) {
        bestLength = length;
        break;
      }
    }
  }
  return bestLength > 0 ? text.length - bestLength : null;
}

export function registerSecretForRedaction(value: unknown): void {
  if (typeof value !== 'string') return;
  const secret = value.trim();
  if (secret.length < 8 || KNOWN_SECRET_PLACEHOLDERS.has(secret.toLowerCase())) return;
  if (knownSecrets.has(secret)) return;
  if (knownSecrets.size >= 256) {
    const oldest = knownSecrets.values().next().value as string | undefined;
    if (oldest) knownSecrets.delete(oldest);
  }
  knownSecrets.add(secret);
}

function isSensitiveJsonField(name: string): boolean {
  const normalized = name.replace(/[^a-z0-9]/gi, '').toLowerCase();
  if (SENSITIVE_JSON_FIELD_NAMES.has(normalized)) return true;
  return normalized.includes('apikey') ||
    normalized.includes('accesstoken') ||
    normalized.includes('refreshtoken') ||
    normalized.includes('authtoken') ||
    normalized.includes('clientsecret') ||
    normalized.includes('secret') ||
    normalized.includes('privatekey') ||
    normalized.includes('password') ||
    normalized.includes('passwd') ||
    normalized.includes('credential') ||
    normalized.includes('authorization') ||
    normalized.includes('cookie') ||
    normalized.includes('connectionstring') ||
    normalized.endsWith('secretaccesskey') ||
    normalized.endsWith('token') ||
    normalized.startsWith('tokenvalue') ||
    normalized.endsWith('jwt');
}

/** Recursively redacts credential-bearing fields in parsed JSON values. */
export function redactSensitiveValue(value: unknown): unknown {
  if (typeof value === 'string') return redactSensitiveText(value);
  if (Array.isArray(value)) return value.map((item) => redactSensitiveValue(item));
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      result[key] = isSensitiveJsonField(key) ? '[REDACTED]' : redactSensitiveValue(nested);
    }
    return result;
  }
  return value;
}

/** Parses, recursively redacts, and re-serializes JSON without breaking its structure. */
export function redactSensitiveJson(input: string): string {
  try {
    return JSON.stringify(redactSensitiveValue(JSON.parse(input)));
  } catch {
    return redactSensitiveText(input);
  }
}

/** Redacts common credentials in human-readable logs, artifacts, and diagnostic text. */
export function redactSensitiveText(input: string): string {
  if (!input) return input;
  if (!FAST_REDACTION_HINT.test(input)) {
    if (knownSecrets.size === 0) return input;
    let safe = input;
    for (const secret of knownSecrets) {
      if (safe.includes(secret)) safe = safe.split(secret).join('[REDACTED]');
    }
    return safe;
  }
  let text = input;
  text = text.replace(PRIVATE_KEY_BLOCK, (_block, label: string) =>
    '-----BEGIN ' + label + '-----[REDACTED]-----END ' + label + '-----');
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]+/gi, '$1 [REDACTED]');
  text = text.replace(SENSITIVE_FIELD_VALUE, (_match, prefix: string, rawValue: string) => {
    const quote = rawValue.startsWith('"') ? '"' : rawValue.startsWith("'") ? "'" : '';
    return prefix + quote + '[REDACTED]' + quote;
  });
  text = text.replace(CLI_SECRET_ARGUMENT, (_match, prefix: string, rawValue: string) => {
    const quote = rawValue.startsWith('"') ? '"' : rawValue.startsWith("'") ? "'" : '';
    return prefix + quote + '[REDACTED]' + quote;
  });
  text = text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\/@\s:]+:[^\/@\s]+@/gi, '$1[REDACTED]@');
  text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]');
  text = text.replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{30,}|ya29\.[0-9A-Za-z_-]{20,})\b/g, '[REDACTED_KEY]');
  for (const secret of knownSecrets) {
    if (text.includes(secret)) text = text.split(secret).join('[REDACTED]');
  }
  return text;
}
