import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  buildBwrapArgs,
  diagnoseLinuxBwrapAvailability,
  LINUX_INFERENCE_BROKER_MOUNT_PATH,
  LinuxBwrapSandboxProvider,
} from '../../dispatcher/platforms/linux.js';
import {
  assertCanonicalBrokerSocket,
  assertLoopbackInferenceUpstream,
  startLinuxInferenceBroker,
  type LinuxInferenceBrokerHandle,
} from '../../dispatcher/platforms/linux-inference-broker.js';

const execFileAsync = promisify(execFile);

function udsRequest(
  socketPath: string,
  method: string,
  reqPath: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe('P13.1 Linux local-inference broker & unprivileged Bubblewrap boundaries', { skip: process.platform !== 'linux' }, () => {
  let root = '';
  let workdir = '';
  let runDir = '';
  let mockUpstream: http.Server | null = null;
  let mockPort = 0;
  let lastUpstreamAuth = '';
  let broker: LinuxInferenceBrokerHandle | null = null;

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-linux-p13-1-'));
    workdir = path.join(root, 'workspace');
    runDir = path.join(root, 'run');
    await Promise.all([fsp.mkdir(workdir), fsp.mkdir(runDir)]);
    await fsp.writeFile(path.join(workdir, 'hello.txt'), 'readonly-fixture\n', 'utf8');

    lastUpstreamAuth = '';
    mockUpstream = http.createServer((req, res) => {
      lastUpstreamAuth = String(req.headers['authorization'] ?? '');
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'local-test-model' }] }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl_broker_test',
              choices: [{ message: { role: 'assistant', content: 'broker-ok' } }],
            }),
          );
        });
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unexpected_upstream_route' }));
    });

    await new Promise<void>((resolve) => {
      mockUpstream!.listen(0, '127.0.0.1', () => {
        mockPort = (mockUpstream!.address() as AddressInfo).port;
        resolve();
      });
    });
  });

  afterEach(async () => {
    if (broker) {
      await broker.close();
      broker = null;
    }
    if (mockUpstream) {
      await new Promise<void>((resolve) => mockUpstream!.close(() => resolve()));
      mockUpstream = null;
    }
    if (root) {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('strictly restricts inference broker upstream to local loopback HTTP endpoints', () => {
    const ok1 = assertLoopbackInferenceUpstream('http://127.0.0.1:8000/v1');
    assert.equal(ok1.hostname, '127.0.0.1');
    assert.equal(ok1.port, 8000);
    assert.equal(ok1.basePath, '/v1');

    const ok2 = assertLoopbackInferenceUpstream('http://localhost:11434');
    assert.equal(ok2.hostname, '127.0.0.1');

    assert.throws(() => assertLoopbackInferenceUpstream('http://1.1.1.1:8000/v1'), /non-loopback/i);
    assert.throws(() => assertLoopbackInferenceUpstream('http://100.84.233.90:8790/v1'), /non-loopback/i);
    assert.throws(() => assertLoopbackInferenceUpstream('https://127.0.0.1:8000/v1'), /loopback http:/i);
    assert.throws(() => assertLoopbackInferenceUpstream('http://user:pass@127.0.0.1:8000/v1'), /embedded credentials/i);
    assert.throws(() => assertLoopbackInferenceUpstream('http://127.0.0.1:8000/v1?x=1'), /query or fragment/i);
  });

  it('allows only authenticated /v1/models and /v1/chat/completions and blocks tunneling/traversal', async () => {
    broker = await startLinuxInferenceBroker({
      upstreamBaseUrl: `http://127.0.0.1:${mockPort}/v1`,
      upstreamApiKey: 'host-side-secret-key',
      socketParentDir: root,
    });

    assert.equal(assertCanonicalBrokerSocket(broker.socketPath), fs.realpathSync(broker.socketPath));

    // Symlink to socket MUST be rejected before bind-mount
    const linkPath = path.join(root, 'broker-link.sock');
    if (process.platform !== 'win32') {
      fs.symlinkSync(broker.socketPath, linkPath);
      assert.throws(() => assertCanonicalBrokerSocket(linkPath), /symbolic link/i);
    }

    // 1. Missing token -> 401
    const unauth = await udsRequest(broker.socketPath, 'GET', '/v1/models');
    assert.equal(unauth.status, 401);

    // 2. Allowed GET /v1/models with valid token -> 200 and server-side upstream key injected
    const modelsRes = await udsRequest(broker.socketPath, 'GET', '/v1/models', {
      Authorization: `Bearer ${broker.token}`,
    });
    assert.equal(modelsRes.status, 200);
    assert.ok(modelsRes.body.includes('local-test-model'));
    assert.equal(lastUpstreamAuth, 'Bearer host-side-secret-key');

    // 3. Allowed POST /v1/chat/completions -> 200
    const chatRes = await udsRequest(
      broker.socketPath,
      'POST',
      '/v1/chat/completions',
      {
        Authorization: `Bearer ${broker.token}`,
        'Content-Type': 'application/json',
      },
      JSON.stringify({ model: 'local-test-model', messages: [{ role: 'user', content: 'hi' }] }),
    );
    assert.equal(chatRes.status, 200);
    assert.ok(chatRes.body.includes('broker-ok'));

    // 4. Forbidden methods & general-purpose tunnel attempts -> 405
    const delRes = await udsRequest(broker.socketPath, 'DELETE', '/v1/models', {
      Authorization: `Bearer ${broker.token}`,
    });
    assert.equal(delRes.status, 405);

    const putRes = await udsRequest(broker.socketPath, 'PUT', '/v1/chat/completions', {
      Authorization: `Bearer ${broker.token}`,
    });
    assert.equal(putRes.status, 405);

    // 5. Forbidden routes, traversal, and proxy absolute URI -> 403
    for (const badPath of [
      '/api/nodes',
      '/mcp',
      '/v1/files',
      '/v1/../api/nodes',
      '/v1/models?host=evil.com',
      'http://1.1.1.1/v1/models',
    ]) {
      const blocked = await udsRequest(broker.socketPath, 'GET', badPath, {
        Authorization: `Bearer ${broker.token}`,
      });
      assert.equal(blocked.status, 403, `Expected 403 for ${badPath}, got ${blocked.status}`);
    }

    // 6. Cleanup removes socket directory completely
    const sockDir = broker.socketDir;
    await broker.close();
    broker = null;
    assert.equal(fs.existsSync(sockDir), false);
  });

  it('wires --unshare-net and broker socket mount in buildBwrapArgs for readonly_local_only', async () => {
    broker = await startLinuxInferenceBroker({
      upstreamBaseUrl: `http://127.0.0.1:${mockPort}/v1`,
      socketParentDir: root,
    });
    const args = buildBwrapArgs('node', ['-v'], {
      profile: 'readonly_local_only',
      workdir,
      runDir,
      inferenceBrokerSocketPath: broker.socketPath,
    });
    assert.ok(args.includes('--unshare-net'));
    assert.ok(args.includes(LINUX_INFERENCE_BROKER_MOUNT_PATH));
    const mountIdx = args.indexOf(LINUX_INFERENCE_BROKER_MOUNT_PATH);
    assert.equal(args[mountIdx - 2], '--bind');
    assert.equal(args[mountIdx - 1], fs.realpathSync(broker.socketPath));
  });

  it(
    'enforces filesystem, PID, network (--unshare-net + broker), and cleanup boundaries under real Linux service account',
    { skip: process.platform !== 'linux' },
    async (t) => {
      const diag = await diagnoseLinuxBwrapAvailability();
      if (!diag.available) {
        t.skip(`bwrap unavailable on this Linux host (${diag.reasonCode}): ${diag.detail}`);
        return;
      }

      broker = await startLinuxInferenceBroker({
        upstreamBaseUrl: `http://127.0.0.1:${mockPort}/v1`,
        socketParentDir: root,
      });

      const authFile = path.join(runDir, 'broker-auth.txt');
      await fsp.writeFile(authFile, broker.token, { encoding: 'utf8', mode: 0o600 });

      const provider = new LinuxBwrapSandboxProvider();
      const wrapped = await provider.wrapCommand(
        process.execPath,
        [
          '-e',
          `
          const fs = require('node:fs');
          const http = require('node:http');
          const path = require('node:path');

          const result = {
            pid: process.pid,
            workdirReadable: fs.readFileSync(path.join(process.cwd(), 'hello.txt'), 'utf8').trim() === 'readonly-fixture',
            workdirWriteBlocked: false,
            runDirWritable: false,
            tmpWritable: false,
            directLoopbackBlocked: false,
            brokerAllowedStatus: 0,
            brokerForbiddenStatus: 0,
          };

          try {
            fs.writeFileSync(path.join(process.cwd(), 'escape.txt'), 'nope');
          } catch (e) {
            result.workdirWriteBlocked = (e && (e.code === 'EROFS' || e.code === 'EACCES' || e.code === 'EPERM'));
          }

          fs.writeFileSync(path.join(${JSON.stringify(fs.realpathSync(runDir))}, 'ok.txt'), 'allowed');
          result.runDirWritable = true;

          fs.writeFileSync('/tmp/sandbox-private-test.txt', 'isolated-tmp');
          result.tmpWritable = true;

          function req(opts, body) {
            return new Promise((resolve) => {
              const r = http.request(opts, (res) => {
                let d = '';
                res.on('data', (c) => d += c);
                res.on('end', () => resolve({ ok: true, status: res.statusCode, body: d }));
              });
              r.on('error', (err) => resolve({ ok: false, code: err.code || err.message }));
              if (body) r.write(body);
              r.end();
            });
          }

          (async () => {
            const direct = await req({ host: '127.0.0.1', port: ${mockPort}, path: '/v1/models', method: 'GET' });
            result.directLoopbackBlocked = !direct.ok;

            const sock = process.env.KDK_INFERENCE_BROKER_SOCKET;
            const tok = fs.readFileSync(${JSON.stringify(fs.realpathSync(authFile))}, 'utf8').trim();
            const okCall = await req({
              socketPath: sock,
              path: '/v1/chat/completions',
              method: 'POST',
              headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
            }, JSON.stringify({ model: 'local-test-model', messages: [] }));
            result.brokerAllowedStatus = okCall.status || 0;

            const badCall = await req({
              socketPath: sock,
              path: '/api/nodes',
              method: 'GET',
              headers: { Authorization: 'Bearer ' + tok },
            });
            result.brokerForbiddenStatus = badCall.status || 0;

            console.log(JSON.stringify(result));
          })();
          `,
        ],
        {
          profile: 'readonly_local_only',
          workdir,
          runDir,
          inferenceBrokerSocketPath: broker.socketPath,
        },
      );

      assert.equal(wrapped.sandboxed, true);
      assert.equal(wrapped.sandboxType, 'linux_bwrap_network_none_broker:readonly_local_only');
      assert.equal(wrapped.env['KDK_INFERENCE_BROKER_SOCKET'], LINUX_INFERENCE_BROKER_MOUNT_PATH);

      const { stdout } = await execFileAsync(wrapped.command, wrapped.args, {
        env: wrapped.env,
        timeout: 15_000,
      });
      const parsed = JSON.parse(stdout.trim()) as {
        pid: number;
        workdirReadable: boolean;
        workdirWriteBlocked: boolean;
        runDirWritable: boolean;
        tmpWritable: boolean;
        directLoopbackBlocked: boolean;
        brokerAllowedStatus: number;
        brokerForbiddenStatus: number;
      };

      assert.ok(parsed.pid <= 4, `Expected isolated PID namespace (pid<=4), got pid=${parsed.pid}`);
      assert.equal(parsed.workdirReadable, true);
      assert.equal(parsed.workdirWriteBlocked, true);
      assert.equal(parsed.runDirWritable, true);
      assert.equal(parsed.tmpWritable, true);
      assert.equal(fs.existsSync('/tmp/sandbox-private-test.txt'), false, 'Sandbox /tmp must not leak to host /tmp');
      assert.equal(parsed.directLoopbackBlocked, true, '--unshare-net must block direct host loopback access');
      assert.equal(parsed.brokerAllowedStatus, 200, 'Allowlisted broker chat completion must succeed');
      assert.equal(parsed.brokerForbiddenStatus, 403, 'Non-allowlisted broker route must be rejected');

      const sockDir = broker.socketDir;
      await broker.close();
      broker = null;
      assert.equal(fs.existsSync(sockDir), false, 'Broker socket dir must be cleaned up');
    },
  );
});
