import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  runNodeCapabilityProbes,
  NODE_CAPABILITY_PROBE_IDS,
  NODE_CAPABILITY_PROBE_TIMEOUT_MS,
  NODE_CAPABILITY_PROBE_MAX_OUTPUT_BYTES,
  NODE_CAPABILITY_PROBE_CONCURRENCY,
  type FixedProbeExecutionResult,
} from '../../dispatcher/core/node-capability-probes.js';

const collectedAt = new Date().toISOString();

describe('bounded node capability probes', () => {
  it('normalizes allowlisted runtime, executable, GPU and accelerator results', async () => {
    const outputs: Record<string, string> = {
      python3: 'Python 3.12.2\n',
      git: 'git version 2.46.0\n',
      'nvidia-smi': 'NVIDIA GeForce RTX 5090, 32768\n',
      nvcc: 'Cuda compilation tools, release 12.4, V12.4.131\n',
      clinfo: 'Number of platforms: 1\nPlatform #0: Intel OpenCL\n',
      'sycl-ls': '[opencl:gpu:0] Intel GPU\n',
    };
    const calls: Array<{ command: string; args: readonly string[]; options: { timeoutMs: number; maxOutputBytes: number; shell: false } }> = [];
    const run = await runNodeCapabilityProbes({ collectedAt }, async (command, args, options) => {
      calls.push({ command, args, options });
      return { stdout: outputs[command] ?? '', exitCode: 0 };
    });
    const facts = new Map(run.facts.map((fact) => [fact.key, fact]));
    assert.equal(facts.get('runtime.node.version')?.evidence.state, 'probed');
    assert.equal(facts.get('runtime.python.version')?.value, '3.12.2');
    assert.equal(facts.get('tool.git.version')?.value, '2.46.0');
    assert.equal(facts.get('gpu.vendor.nvidia.supported')?.value, true);
    assert.equal(facts.get('gpu.device.nvidia0.name')?.value, 'NVIDIA GeForce RTX 5090');
    assert.equal(facts.get('gpu.device.nvidia0.memory_total_bytes')?.value, 32_768 * 1024 * 1024);
    assert.equal(facts.get('accelerator.api.cuda.available')?.value, true);
    assert.equal(facts.get('accelerator.api.cuda.version')?.value, '12.4');
    assert.equal(facts.get('accelerator.api.opencl.available')?.value, true);
    assert.equal(facts.get('accelerator.api.sycl.available')?.value, true);
    assert.deepEqual(run.failedProbeIds, []);
    assert.equal(calls.length, NODE_CAPABILITY_PROBE_IDS.length);
    for (const call of calls) {
      assert.equal(call.options.shell, false);
      assert.equal(call.options.timeoutMs, NODE_CAPABILITY_PROBE_TIMEOUT_MS);
      assert.equal(call.options.maxOutputBytes, NODE_CAPABILITY_PROBE_MAX_OUTPUT_BYTES);
      assert.ok(Array.isArray(call.args));
    }
  });

  it('maps missing optional commands to unknown rather than unsupported or false', async () => {
    const run = await runNodeCapabilityProbes({ probeIds: ['python_runtime', 'nvidia_devices'], collectedAt }, async () => ({
      stdout: '', exitCode: null, errorCode: 'ENOENT',
    }));
    for (const fact of run.facts.filter((item) => item.key !== 'runtime.node.version')) {
      assert.equal(fact.evidence.state, 'unknown');
      assert.equal(fact.evidence.reasonCode, 'probe_not_installed');
      assert.equal(fact.value, undefined);
    }
    assert.deepEqual(run.failedProbeIds, ['python_runtime', 'nvidia_devices']);
  });

  it('converts timeouts, nonzero exits and output overflows to reason codes only', async () => {
    const run = await runNodeCapabilityProbes({ probeIds: ['python_runtime', 'git_version', 'nvidia_devices'], collectedAt }, async (command) => {
      if (command === 'python3') return { stdout: '', exitCode: null, errorCode: 'ETIMEDOUT' };
      if (command === 'git') return { stdout: 'PRIVATE ERROR TEXT', exitCode: 2 };
      return { stdout: 'x'.repeat(NODE_CAPABILITY_PROBE_MAX_OUTPUT_BYTES + 1), exitCode: 0 };
    });
    assert.deepEqual(run.timedOutProbeIds, ['python_runtime']);
    assert.equal(run.facts.find((fact) => fact.key === 'runtime.python.version')?.evidence.reasonCode, 'probe_timeout');
    assert.equal(run.facts.find((fact) => fact.key === 'tool.git.version')?.evidence.reasonCode, 'probe_exit_nonzero');
    assert.equal(run.facts.find((fact) => fact.key === 'gpu.vendor.nvidia.supported')?.evidence.reasonCode, 'probe_output_limit');
    const serialized = JSON.stringify(run);
    assert.equal(serialized.includes('PRIVATE ERROR TEXT'), false);
    assert.equal(serialized.includes('xxxx'), false);
  });

  it('rejects arbitrary, duplicate and oversized probe selections', async () => {
    const noRun = async (): Promise<FixedProbeExecutionResult> => ({ stdout: '', exitCode: 0 });
    await assert.rejects(() => runNodeCapabilityProbes({ probeIds: ['python_runtime', 'custom_shell' as never] }, noRun), /Invalid or unbounded/);
    await assert.rejects(() => runNodeCapabilityProbes({ probeIds: ['python_runtime', 'python_runtime'] }, noRun), /Invalid or unbounded/);
    await assert.rejects(() => runNodeCapabilityProbes({ probeIds: Array(7).fill('python_runtime') as never }, noRun), /Invalid or unbounded/);
    await assert.rejects(() => runNodeCapabilityProbes({ collectedAt: 'not-a-timestamp' }, noRun), /Invalid node capability probe timestamp/);
  });

  it('keeps concurrency at or below two child processes', async () => {
    let active = 0;
    let maximumActive = 0;
    const run = await runNodeCapabilityProbes({ collectedAt }, async () => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return { stdout: 'Python 3.12.2', exitCode: 0 };
    });
    assert.equal(run.attemptedProbeIds.length, 6);
    assert.ok(maximumActive <= NODE_CAPABILITY_PROBE_CONCURRENCY);
    assert.equal(maximumActive, 2);
  });

  it('does not disclose unsafe GPU names or arbitrary command output', async () => {
    const run = await runNodeCapabilityProbes({ probeIds: ['nvidia_devices'], collectedAt }, async () => ({
      stdout: 'https://private.invalid/device, 16384\n', exitCode: 0,
    }));
    const serialized = JSON.stringify(run);
    assert.equal(serialized.includes('private.invalid'), false);
    assert.equal(serialized.includes('https://'), false);
    assert.equal(run.facts.find((fact) => fact.key === 'gpu.vendor.nvidia.supported')?.evidence.state, 'unknown');
  });

  it('requires explicit negative evidence for unavailable APIs and GPUs', async () => {
    const run = await runNodeCapabilityProbes({ probeIds: ['nvidia_devices', 'opencl_platforms', 'sycl_devices'], collectedAt }, async (command) => ({
      stdout: command === 'nvidia-smi' ? 'No devices were found\n'
        : command === 'clinfo' ? 'Number of platforms: 0\n'
        : 'No devices found\n',
      exitCode: 0,
    }));
    assert.equal(run.facts.find((fact) => fact.key === 'gpu.vendor.nvidia.supported')?.value, false);
    assert.equal(run.facts.find((fact) => fact.key === 'accelerator.api.opencl.available')?.value, false);
    assert.equal(run.facts.find((fact) => fact.key === 'accelerator.api.sycl.available')?.value, false);
    assert.deepEqual(run.failedProbeIds, []);
  });

  it('treats empty/unrecognized optional tool output as unknown, never as unsupported', async () => {
    const run = await runNodeCapabilityProbes({ probeIds: ['opencl_platforms', 'sycl_devices'], collectedAt }, async () => ({
      stdout: '', exitCode: 0,
    }));
    for (const fact of run.facts.filter((item) => item.key !== 'runtime.node.version')) {
      assert.equal(fact.evidence.state, 'unknown');
      assert.equal(fact.evidence.reasonCode, 'probe_output_unrecognized');
    }
  });
});
