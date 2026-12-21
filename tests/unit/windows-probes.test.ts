import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { buildShellExecInvocation } from '../../dispatcher/adapters/tool-worker.js';
import { runBoundedSubprocess } from '../../dispatcher/core/custom-tools.js';
import {
  binaryExistsInPath,
  detectCjkFontAvailable,
  isWindowsAppsStub,
  probeLocalRuntimeDependencies,
  resolveWindowsPathExts,
  runNodeCapabilityProbes,
} from '../../dispatcher/core/node-capability-probes.js';
import {
  aggregateCpuTicks,
  buildNodeResourceProfile,
  computeCpuUtilizationPercent,
} from '../../dispatcher/core/resource-profile.js';
import type { NodeDeviceInfo } from '../../dispatcher/core/types.js';

describe('P23 Windows runtime, shell quoting, capability probes & resource sampling', () => {
  let root = '';

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-win-probes-'));
  });

  afterEach(async () => {
    if (root) {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('builds verbatim UTF-8 cmd.exe invocation on win32 and bash on POSIX', () => {
    const winInv = buildShellExecInvocation(
      'node -e "console.log(\'你好 世界\')"',
      'win32',
      'C:\\Windows\\System32\\cmd.exe',
    );
    assert.equal(winInv.command, 'C:\\Windows\\System32\\cmd.exe');
    assert.equal(winInv.windowsVerbatimArguments, true);
    assert.deepEqual(winInv.args.slice(0, 3), ['/d', '/s', '/c']);
    assert.equal(
      winInv.args[3],
      '"chcp 65001>nul 2>nul & node -e "console.log(\'你好 世界\')""',
    );

    const posixInv = buildShellExecInvocation('echo "hello"', 'linux');
    assert.equal(posixInv.command, 'bash');
    assert.equal(posixInv.windowsVerbatimArguments, undefined);
    assert.deepEqual(posixInv.args, ['--noprofile', '--norc', '-c', 'echo "hello"']);
  });

  it('parses PATHEXT and rejects 0-byte WindowsApps stubs while accepting real binaries', async () => {
    const exts = resolveWindowsPathExts('.COM;.EXE;.BAT;.CMD;.PS1');
    assert.ok(exts.includes('.exe'));
    assert.ok(exts.includes('.cmd'));
    assert.ok(exts.includes('.bat'));
    assert.ok(exts.includes('.ps1'));

    assert.equal(
      isWindowsAppsStub(
        'C:\\Users\\allen\\AppData\\Local\\Microsoft\\WindowsApps\\python3.exe',
        { size: 0, isSymbolicLink: () => false },
        'win32',
      ),
      true,
    );
    assert.equal(
      isWindowsAppsStub(
        'C:\\Python312\\python.exe',
        { size: 98304, isSymbolicLink: () => false },
        'win32',
      ),
      false,
    );

    const fakeWinApps = path.join(root, 'Microsoft', 'WindowsApps');
    const fakeRealBin = path.join(root, 'RealBin');
    await Promise.all([
      fsp.mkdir(fakeWinApps, { recursive: true }),
      fsp.mkdir(fakeRealBin, { recursive: true }),
    ]);

    // 0-byte stub in WindowsApps MUST be ignored
    await fsp.writeFile(path.join(fakeWinApps, 'python3.exe'), Buffer.alloc(0));
    assert.equal(
      binaryExistsInPath('python3', [fakeWinApps], { platform: 'win32' }),
      false,
    );

    // Real .cmd and .exe binaries in quoted PATH dirs MUST be resolved via PATHEXT
    await fsp.writeFile(path.join(fakeRealBin, 'node.exe'), Buffer.from('MZfake-node'));
    await fsp.writeFile(path.join(fakeRealBin, 'uv.cmd'), Buffer.from('@echo off\r\n'));
    assert.equal(
      binaryExistsInPath('node', [`"${fakeRealBin}"`], { platform: 'win32' }),
      true,
    );
    assert.equal(
      binaryExistsInPath('uv', [fakeWinApps, fakeRealBin], { platform: 'win32' }),
      true,
    );
    assert.equal(
      binaryExistsInPath('missing_tool', [fakeWinApps, fakeRealBin], { platform: 'win32' }),
      false,
    );
  });

  it('detects Windows CJK fonts under %WINDIR%\\Fonts', () => {
    assert.equal(
      detectCjkFontAvailable({
        platform: 'win32',
        windir: 'C:\\Windows',
        existsSync: (p) => p.toLowerCase() === 'c:\\windows\\fonts\\msyh.ttc',
      }),
      true,
    );
    assert.equal(
      detectCjkFontAvailable({
        platform: 'win32',
        windir: 'C:\\Windows',
        existsSync: (p) => p.toLowerCase() === 'c:\\windows\\fonts\\deng.ttf',
      }),
      true,
    );
    assert.equal(
      detectCjkFontAvailable({
        platform: 'win32',
        windir: 'C:\\Windows',
        existsSync: () => false,
      }),
      false,
    );
  });

  it('computes non-blocking CPU utilization for Windows without faking load averages', () => {
    const snap1 = aggregateCpuTicks([
      { model: 'i7', speed: 2400, times: { user: 1000, nice: 0, sys: 500, idle: 8500, irq: 0 } },
    ]);
    const snap2 = aggregateCpuTicks([
      { model: 'i7', speed: 2400, times: { user: 1200, nice: 0, sys: 600, idle: 9200, irq: 0 } },
    ]);
    // deltaTotal = 1000, deltaIdle = 700 => 30.0%
    assert.equal(computeCpuUtilizationPercent(snap2, snap1), 30);

    const device = {
      hostname: 'allen-winpad',
      platform: 'win32',
      arch: 'x64',
      os_release: '10.0.26300',
      cpu_model: '11th Gen Intel(R) Core(TM) i7-1180G7',
      cpu_cores: 8,
      memory_total_gb: 16,
      gpu_hint: 'CPU / generic',
      device_fingerprint: 'abcdef12',
      detected_profile: 'windows-generic',
    } as NodeDeviceInfo;

    const profile = buildNodeResourceProfile({
      device,
      scheduler: {
        activeModel: 0,
        activeTool: 0,
        queuedTotal: 0,
        queuedModel: 0,
        queuedTool: 0,
        effectiveModelLimit: 2,
        activeToolLimit: 4,
        maxQueueSize: 16,
      },
      storageCapacity: null,
      backendReady: false,
      system: {
        platform: 'win32',
        arch: 'x64',
        release: '10.0.26300',
        hostname: 'allen-winpad',
        totalMemoryBytes: 16 * 1024 ** 3,
        freeMemoryBytes: 8 * 1024 ** 3,
        loadAverage: [0, 0, 0],
        cpuUtilizationPercent: 30,
      },
    });

    assert.equal(profile.cpu.load_average_1m, null);
    assert.equal(profile.cpu.utilization_percent, 30);
    assert.equal(profile.confidence.cpu, 'measured');
  });

  it('parses Git for Windows and Apple Git version strings into canonical semver', async () => {
    const collectedAt = new Date().toISOString();
    const winGitRun = await runNodeCapabilityProbes(
      { probeIds: ['git_version'], collectedAt },
      async () => ({ stdout: 'git version 2.53.0.windows.1\n', exitCode: 0 }),
    );
    assert.equal(
      winGitRun.facts.find((f) => f.key === 'tool.git.version')?.value,
      '2.53.0',
    );
    const macGitRun = await runNodeCapabilityProbes(
      { probeIds: ['git_version'], collectedAt },
      async () => ({ stdout: 'git version 2.39.5 (Apple Git-154)\n', exitCode: 0 }),
    );
    assert.equal(
      macGitRun.facts.find((f) => f.key === 'tool.git.version')?.value,
      '2.39.5',
    );
  });

  it(
    'runs live Windows capability probes and quoted UTF-8 shell_exec cleanly',
    { skip: process.platform !== 'win32' },
    async () => {
      const facts = probeLocalRuntimeDependencies();
      const factMap = new Map(facts.map((f) => [f.key, f.value]));
      assert.equal(factMap.get('binary.node.available'), true);
      assert.equal(factMap.get('font.cjk.available'), true);

      const inv = buildShellExecInvocation(
        `node -e "console.log(JSON.stringify({ ok: true, msg: '你好 KestrelDock' }))"`,
        'win32',
      );
      const res = await runBoundedSubprocess({
        command: inv.command,
        args: inv.args,
        cwd: root,
        timeoutMs: 10_000,
        windowsVerbatimArguments: inv.windowsVerbatimArguments,
      });
      assert.equal(res.ok, true, `stderr=${res.stderr}`);
      const parsed = JSON.parse(res.stdout.trim()) as { ok: boolean; msg: string };
      assert.equal(parsed.ok, true);
      assert.equal(parsed.msg, '你好 KestrelDock');
    },
  );
});
