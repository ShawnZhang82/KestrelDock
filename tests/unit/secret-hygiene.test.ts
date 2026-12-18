import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { CustomToolRegistry, runBoundedSubprocess, sanitizeUserEnv } from '../../dispatcher/core/custom-tools.js';
import { runDeterministicTool } from '../../dispatcher/adapters/tool-worker.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { sanitizeWorkerEnv } from '../../dispatcher/platforms/generic.js';
import {
  buildSafeSubprocessEnv,
  isSensitiveEnvKey,
  redactSensitiveJson,
  redactSensitiveText,
  registerSecretForRedaction,
} from '../../dispatcher/core/secret-hygiene.js';

const TEST_SECRET = 'kdk-test-known-secret-value-92751';

describe('P10.3 secret hygiene', () => {
  it('keeps large non-sensitive text intact without expensive credential scans', () => {
    const largeText = 'ordinary-compiler-output-'.repeat(220_000);
    assert.equal(redactSensitiveText(largeText), largeText);
  });

  it('redacts credential-shaped key/value fields without changing the field name', () => {
    const source = '{"apiKey":"api-value-12345","access_token":"access-value-12345","client_secret":"client-value-12345","password":"password-value-12345"}\napi_key: yaml-value-12345';
    const safe = redactSensitiveText(source);
    for (const secret of ['api-value-12345', 'access-value-12345', 'client-value-12345', 'password-value-12345', 'yaml-value-12345']) {
      assert.ok(!safe.includes(secret));
    }
    assert.ok(safe.includes('apiKey'));
    assert.ok(safe.includes('[REDACTED]'));
  });

  it('redacts authorization headers, CLI secret flags, JWTs, provider keys, and URL userinfo', () => {
    const source = [
      'Authorization: Bearer bearer-value-123456789',
      'curl --token cli-token-value-123456',
      'jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0LXVzZXIifQ.signaturevalue123456',
      'openai=sk-proj-abcdefghijklmnopQRSTUV',
      'github=ghp_abcdefghijklmnopqrstuvwxyz1234',
      'aws=AKIA1234567890ABCDEF',
      'url=https://user-name:url-password@example.invalid/path',
    ].join('\n');
    const safe = redactSensitiveText(source);
    for (const secret of [
      'bearer-value-123456789', 'cli-token-value-123456', 'eyJhbGci',
      'sk-proj-abcdefghijklmnopQRSTUV', 'ghp_abcdefghijklmnopqrstuvwxyz1234',
      'AKIA1234567890ABCDEF', 'url-password',
    ]) assert.ok(!safe.includes(secret), `secret remained in ${secret}`);
    assert.ok(safe.includes('[REDACTED'));
  });

  it('redacts AWS/session/cookie credentials, provider tokens, and database connection URLs', () => {
    const slackToken = ['xoxb', '123456789012', '123456789012', 'abcdefghijklmnopqrstuvwxyz123456'].join('-');
    const source = [
      'aws_access_key_id=AKIA1234567890ABCDEF',
      'aws_secret_access_key: aws-secret-value-123456',
      'session_token: session-value-123456',
      'Cookie: session_id=cookie-session-value-123456',
      'postgres://db-user:db-password-value-123456@db.example.invalid/app',
      'redis://cache-user:redis-password-value-123456@cache.example.invalid/0',
      'slack=' + slackToken,
      'gitlab=glpat-abcdefghijklmnopqrstuvwx',
    ].join(String.fromCharCode(10));
    const safe = redactSensitiveText(source);
    for (const secret of [
      'AKIA1234567890ABCDEF', 'aws-secret-value-123456', 'session-value-123456',
      'cookie-session-value-123456', 'db-password-value-123456',
      slackToken,
      'glpat-abcdefghijklmnopqrstuvwx',
    ]) assert.ok(!safe.includes(secret), `secret remained in ${secret}`);
  });

  it('redacts multi-line PEM private key blocks', () => {
    const source = 'start\n-----BEGIN PRIVATE KEY-----\nMIIE-test-private-material-1\nMIIE-test-private-material-2\n-----END PRIVATE KEY-----\nend';
    const safe = redactSensitiveText(source);
    assert.ok(!safe.includes('MIIE-test-private-material'));
    assert.ok(safe.includes('-----BEGIN PRIVATE KEY-----'));
    assert.ok(safe.includes('[REDACTED]'));
  });

  it('redacts structured JSON fields while keeping the JSON valid', () => {
    const source = JSON.stringify({
      api_key: 'structured-api-secret-123456',
      nested: { client_secret: 'structured-client-secret-123456', prompt_tokens: 12 },
      safe: 'visible',
    });
    const safe = JSON.parse(redactSensitiveJson(source)) as { api_key: string; nested: { client_secret: string; prompt_tokens: number }; safe: string };
    assert.equal(safe.api_key, '[REDACTED]');
    assert.equal(safe.nested.client_secret, '[REDACTED]');
    assert.equal(safe.nested.prompt_tokens, 12);
    assert.equal(safe.safe, 'visible');
  });

  it('redacts credential suffix variants in nested JSON and free text without hiding token metrics', () => {
    const marker = String.fromCharCode(117, 110, 105, 116, 45, 114, 101, 100, 97, 99, 116, 45, 109, 97, 114, 107, 101, 114, 45, 49, 50, 51);
    const source = JSON.stringify({
      nested: {
        service_secret: marker,
        oauth_token: marker,
        api_key_value: marker,
        client_secret_value: marker,
        db_password_hash: marker,
        db_connection_string: marker,
        jwt: marker,
        prompt_tokens: 17,
        token_count: 9,
      },
      details: `service_secret_value=${marker}; oauth_token=${marker}; api_key_value=${marker}; prompt_tokens=17; token_count=9`,
    });
    const safe = JSON.parse(redactSensitiveJson(source)) as {
      nested: Record<string, unknown>; details: string;
    };
    for (const field of ['service_secret', 'oauth_token', 'api_key_value', 'client_secret_value', 'db_password_hash', 'db_connection_string', 'jwt']) {
      assert.equal(safe.nested[field], '[REDACTED]', `${field} should be redacted`);
    }
    assert.equal(safe.nested['prompt_tokens'], 17);
    assert.equal(safe.nested['token_count'], 9);
    assert.ok(!JSON.stringify(safe).includes(marker));
    const textSafe = redactSensitiveText(`service_secret_value=${marker}; oauth_token=${marker}; api_key_value=${marker}; prompt_tokens=17; token_count=9`);
    assert.ok(!textSafe.includes(marker));
    assert.ok(textSafe.includes('prompt_tokens=17'));
    assert.ok(textSafe.includes('token_count=9'));
  });

  it('redacts registered exact runtime credentials everywhere in text', () => {
    registerSecretForRedaction(TEST_SECRET);
    assert.equal(redactSensitiveText(`token in output: ${TEST_SECRET}`), 'token in output: [REDACTED]');
    registerSecretForRedaction('local');
    assert.equal(redactSensitiveText('backend=local'), 'backend=local');
  });

  it('classifies sensitive env names and builds a minimal subprocess environment', () => {
    assert.equal(isSensitiveEnvKey('OPENAI_API_KEY'), true);
    assert.equal(isSensitiveEnvKey('KESTRELDOCK_GATEWAY_TOKEN'), true);
    assert.equal(isSensitiveEnvKey('AWS_SECRET_ACCESS_KEY'), true);
    assert.equal(isSensitiveEnvKey('DATABASE_URL'), true);
    assert.equal(isSensitiveEnvKey('MONGO_URI'), true);
    assert.equal(isSensitiveEnvKey('PGPASSWORD'), true);
    assert.equal(isSensitiveEnvKey('MYSQL_PWD'), true);
    assert.equal(isSensitiveEnvKey('DOCKER_AUTH_CONFIG'), true);
    assert.equal(isSensitiveEnvKey('KUBECONFIG'), true);
    assert.equal(isSensitiveEnvKey('KDK_WORKSPACE'), false);

    const old = {
      path: process.env.PATH,
      openai: process.env.OPENAI_API_KEY,
      gateway: process.env.KESTRELDOCK_GATEWAY_TOKEN,
      custom: process.env.CI,
    };
    try {
      process.env.PATH = '/safe/bin';
      process.env.OPENAI_API_KEY = 'host-openai-test-secret-abc';
      process.env.KESTRELDOCK_GATEWAY_TOKEN = 'host-gateway-test-secret-def';
      process.env.CI = '1';
      const env = buildSafeSubprocessEnv({
        PATH: '/attacker/path',
        KDK_WORKSPACE: '/tmp/workspace',
        CI: '1',
        OPENAI_API_KEY: 'override-secret-abc',
        DEPLOY_TOKEN: 'override-token-abc',
        NODE_OPTIONS: '--require attacker.js',
        LD_PRELOAD: '/tmp/evil.so',
      });
      assert.equal(env.PATH, '/safe/bin');
      assert.equal(env.KDK_WORKSPACE, '/tmp/workspace');
      assert.equal(env.CI, '1');
      assert.equal(env.OPENAI_API_KEY, undefined);
      assert.equal(env.KESTRELDOCK_GATEWAY_TOKEN, undefined);
      assert.equal(env.DEPLOY_TOKEN, undefined);
      assert.equal(env.NODE_OPTIONS, undefined);
      assert.equal(env.LD_PRELOAD, undefined);
    } finally {
      if (old.path === undefined) delete process.env.PATH; else process.env.PATH = old.path;
      if (old.openai === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = old.openai;
      if (old.gateway === undefined) delete process.env.KESTRELDOCK_GATEWAY_TOKEN; else process.env.KESTRELDOCK_GATEWAY_TOKEN = old.gateway;
      if (old.custom === undefined) delete process.env.CI; else process.env.CI = old.custom;
    }
  });

  it('filters user-supplied credential and runtime-loader environment overrides', () => {
    const safe = sanitizeUserEnv({
      OPENAI_API_KEY: 'do-not-forward-this',
      MY_ACCESS_TOKEN: 'do-not-forward-this-either',
      CUSTOM_SECRET: 'blocked',
      NODE_OPTIONS: '--require attacker.js',
      LD_PRELOAD: '/tmp/evil.so',
      KDK_WORKSPACE: '/tmp/workspace',
      BUILD_MODE: 'test',
    });
    assert.deepEqual(safe, { KDK_WORKSPACE: '/tmp/workspace', BUILD_MODE: 'test' });
  });

  it('applies the central environment filter to platform worker overrides', () => {
    const safe = sanitizeWorkerEnv({
      OPENAI_API_KEY: 'blocked-platform-secret',
      CUSTOM_ACCESS_TOKEN: 'blocked-platform-token',
      NODE_OPTIONS: '--require injected.js',
      DYLD_INSERT_LIBRARIES: '/tmp/injected.dylib',
      PATH: '/attacker/bin',
      PI_OFFLINE: '1',
      KDK_WORKSPACE: '/tmp/workspace',
    });
    assert.equal(safe.OPENAI_API_KEY, undefined);
    assert.equal(safe.CUSTOM_ACCESS_TOKEN, undefined);
    assert.equal(safe.NODE_OPTIONS, undefined);
    assert.equal(safe.DYLD_INSERT_LIBRARIES, undefined);
    assert.notEqual(safe.PATH, '/attacker/bin');
    assert.equal(safe.PI_OFFLINE, '1');
    assert.equal(safe.KDK_WORKSPACE, '/tmp/workspace');
    assert.equal(safe.NO_COLOR, '1');
    assert.equal(safe.CI, '1');
  });

  it('does not pass ambient process secrets to bounded child processes', async () => {
    const old = process.env.OPENAI_API_KEY;
    try {
      process.env.OPENAI_API_KEY = 'host-secret-never-inherit-456';
      const result = await runBoundedSubprocess({
        command: process.execPath,
        args: ['-e', "process.stdout.write(JSON.stringify({hasHostSecret: Object.hasOwn(process.env, 'OPENAI_API_KEY'), safeOverride: process.env.KDK_TEST_SAFE}))"],
        cwd: process.cwd(),
        env: { KDK_TEST_SAFE: 'visible' },
        timeoutMs: 5000,
      });
      assert.equal(result.exitCode, 0);
      assert.deepEqual(JSON.parse(result.stdout), { hasHostSecret: false, safeOverride: 'visible' });
    } finally {
      if (old === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = old;
    }
  });

  it('redacts shell_exec command and output before returning or storing them', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kdk-secret-shell-exec-'));
    const stateStore = new StateStore(path.join(root, 'state.sqlite'), path.join(root, 'runs'));
    const runId = 'run_shell_secret_redaction';
    const bearerSecret = 'shell-exec-bearer-token-123456';
    const apiSecret = 'shell-exec-api-key-value-123456';
    try {
      const command = `printf 'Authorization: Bearer ${bearerSecret}\\napi_key=${apiSecret}\\n'`;
      const result = await runDeterministicTool('shell_exec', {
        workdir: root,
        runId,
        stateStore,
        permissionTier: 'execute',
        toolArgs: { command, timeout_seconds: 5 },
      });
      const serialized = JSON.stringify({ summary: result.summary, contextMarkdown: result.contextMarkdown, stats: result.stats });
      assert.ok(!serialized.includes(bearerSecret));
      assert.ok(!serialized.includes(apiSecret));
      const artifact = await stateStore.readArtifactChunk(runId, 'shell-output.log');
      assert.ok(!artifact.content.includes(bearerSecret));
      assert.ok(!artifact.content.includes(apiSecret));
      assert.ok(artifact.content.includes('[REDACTED]'));
    } finally {
      stateStore.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('redacts custom-tool stdout, stderr, and text artifacts before returning or storing them', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kdk-secret-custom-tool-'));
    const toolsDir = path.join(root, 'tools');
    const runsDir = path.join(root, 'runs');
    const stateStore = new StateStore(path.join(root, 'state.sqlite'), runsDir);
    const runId = 'run_custom_secret_redaction';
    const stdoutSecret = 'custom-tool-stdout-token-123456';
    const stderrSecret = 'custom-tool-stderr-secret-123456';
    const textSecret = 'custom-tool-text-token-123456';
    const jsonSecret = 'custom-tool-json-secret-123456';
    const pemSecret = 'custom-tool-pem-material-123456';
    try {
      const registry = new CustomToolRegistry(toolsDir);
      await registry.createTool({
        name: 'secret_probe',
        description: 'Local secret hygiene test tool',
        runtime: 'node',
        timeout_seconds: 10,
        code: [
          "import fs from 'node:fs';",
          "const dir = process.env.KDK_ARTIFACTS_DIR;",
          `fs.writeFileSync(dir + '/probe.txt', 'Authorization: Bearer ${textSecret}');`,
          `fs.writeFileSync(dir + '/probe.json', JSON.stringify({ api_key: '${jsonSecret}', safe: 'ok' }));`,
          `fs.writeFileSync(dir + '/probe.pem', ['-----BEGIN PRIVATE KEY-----', '${pemSecret}', '-----END PRIVATE KEY-----', ''].join(String.fromCharCode(10)));`,
          `console.log('Authorization: Bearer ${stdoutSecret}');`,
          `console.error('client_secret=${stderrSecret}');`,
        ].join('\n'),
      });

      const result = await runDeterministicTool('custom_tool_run', {
        workdir: root,
        runId,
        stateStore,
        permissionTier: 'deploy',
        customToolsDir: toolsDir,
        toolArgs: { name: 'secret_probe' },
      });

      const serializedResult = JSON.stringify({ contextMarkdown: result.contextMarkdown, stats: result.stats });
      for (const secret of [stdoutSecret, stderrSecret, textSecret, jsonSecret, pemSecret]) {
        assert.ok(!serializedResult.includes(secret));
      }
      assert.equal(typeof result.stats?.['stdout_preview'], 'string');
      assert.ok(!(result.stats?.['stdout_preview'] as string).includes(stdoutSecret));
      assert.ok(!(result.stats?.['stderr_preview'] as string).includes(stderrSecret));

      const textArtifact = await stateStore.readArtifactChunk(runId, 'probe.txt');
      const jsonArtifact = await stateStore.readArtifactChunk(runId, 'probe.json');
      const pemArtifact = await stateStore.readArtifactChunk(runId, 'probe.pem');
      assert.ok(!textArtifact.content.includes(textSecret));
      assert.ok(!jsonArtifact.content.includes(jsonSecret));
      assert.ok(!pemArtifact.content.includes(pemSecret));
      const parsedJson = JSON.parse(jsonArtifact.content) as { api_key: string; safe: string };
      assert.equal(parsedJson.api_key, '[REDACTED]');
      assert.equal(parsedJson.safe, 'ok');
      assert.ok(pemArtifact.content.includes('[REDACTED]'));
    } finally {
      stateStore.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

});
