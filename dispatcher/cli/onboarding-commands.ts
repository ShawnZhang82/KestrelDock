import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import type { KestrelDockDispatcher } from '../core/dispatcher.js';
import {
  ONBOARDING_PROVIDER_PRESETS,
  detectOnboardingState,
  runOnboardingQuickSetup,
  type OnboardingStatusSnapshot,
} from '../core/onboarding-service.js';

export type DoctorCheckSeverity = 'ok' | 'warn' | 'fail';

export interface DoctorCheckItem {
  id: string;
  label: string;
  status: DoctorCheckSeverity;
  detail: string;
  fixCommand?: string;
}

export interface DoctorReport {
  ok: boolean;
  checkedAt: string;
  profile: string;
  checks: DoctorCheckItem[];
  onboarding: OnboardingStatusSnapshot;
}

function commandExists(cmd: string): boolean {
  try {
    const checker = process.platform === 'win32' ? 'where' : 'which';
    execFileSync(checker, [cmd], { stdio: 'ignore', timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

function isTcpPortListening(port: number, host = '127.0.0.1', timeoutMs = 250): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    const done = (listening: boolean) => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(listening);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function detectInstalledMcpClients(homeDir = os.homedir()): string[] {
  const candidates: Array<{ name: string; filePath: string }> = [
    { name: 'Antigravity', filePath: path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json') },
    { name: 'Gemini CLI', filePath: path.join(homeDir, '.gemini', 'settings.json') },
    { name: 'Claude Code', filePath: path.join(homeDir, '.claude.json') },
    { name: 'Cursor', filePath: path.join(homeDir, '.cursor', 'mcp.json') },
    { name: 'Kimi', filePath: path.join(homeDir, '.kimi', 'mcp.json') },
  ];
  const wired: string[] = [];
  for (const c of candidates) {
    try {
      if (!fs.existsSync(c.filePath)) continue;
      const raw = fs.readFileSync(c.filePath, 'utf8');
      if (raw.includes('kestreldock')) wired.push(c.name);
    } catch {
      // ignore unreadable client config
    }
  }
  return wired;
}

export async function runDoctorCheck(
  dispatcher: KestrelDockDispatcher,
  options: { scanLocalRuntimes?: boolean; probeConfiguredBackends?: boolean; homeDir?: string; checkPorts?: boolean } = {},
): Promise<DoctorReport> {
  const checks: DoctorCheckItem[] = [];

  // 1. Node.js runtime & node:sqlite
  const nodeVer = process.versions.node;
  const [maj, min] = nodeVer.split('.').map((n) => Number.parseInt(n, 10));
  const nodeOk = Number.isFinite(maj) && Number.isFinite(min) && (maj! > 22 || (maj === 22 && min! >= 5));
  checks.push({
    id: 'node_runtime',
    label: 'Node.js runtime (>= 22.5.0)',
    status: nodeOk ? 'ok' : 'fail',
    detail: `Node v${nodeVer} (${process.platform}/${process.arch})`,
    ...(nodeOk ? {} : { fixCommand: 'Install Node.js >= 22.5.0 (required for built-in node:sqlite)' }),
  });

  // 2. Data directory
  const dataDir = dispatcher.config.paths.userDataDir;
  let dataDirOk = false;
  let dataDirDetail = dataDir;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.accessSync(dataDir, fs.constants.R_OK | fs.constants.W_OK);
    dataDirOk = true;
  } catch (err) {
    dataDirDetail = `${dataDir} (${err instanceof Error ? err.message : String(err)})`;
  }
  checks.push({
    id: 'data_dir',
    label: 'User data directory',
    status: dataDirOk ? 'ok' : 'fail',
    detail: dataDirDetail,
  });

  // 3. True model readiness + local runtime discovery
  const onboarding = await detectOnboardingState(dispatcher, {
    scanLocalRuntimes: options.scanLocalRuntimes !== false,
    probeConfiguredBackends: options.probeConfiguredBackends !== false,
  });

  if (onboarding.modelReady) {
    checks.push({
      id: 'model_readiness',
      label: 'Default model backend',
      status: 'ok',
      detail: `Ready: ${onboarding.activeDefaultBackend} :: ${onboarding.activeDefaultModel} (${onboarding.boundCoreSlotsCount}/4 core slots bound)`,
    });
  } else {
    const localHint = onboarding.detectedLocalRuntimes.length > 0
      ? ` Detected local runtime(s): ${onboarding.detectedLocalRuntimes.map((r) => r.label).join(', ')}.`
      : '';
    const envFound = onboarding.detectedEnvKeys.filter((k) => k.present);
    const envHint = envFound.length > 0
      ? ` Detected env key(s): ${envFound.map((k) => k.envVar).join(', ')}.`
      : '';
    const reasonText =
      onboarding.modelStatus === 'profile_placeholder_unreachable'
        ? 'Only default profile placeholder backend exists (not reachable).'
        : onboarding.modelStatus === 'no_binding'
          ? 'Backend exists, but no default capability slots are bound.'
          : 'No usable model backend configured yet.';
    checks.push({
      id: 'model_readiness',
      label: 'Default model backend',
      status: 'warn',
      detail: `${reasonText}${localHint}${envHint}`,
      fixCommand: 'kdk setup   (or open Web Dashboard: kdk web --open)',
    });
  }

  // 4. Local tooling (git / rg / sandbox)
  const hasGit = commandExists('git');
  const hasRg = commandExists('rg');
  const missingTools = [!hasGit ? 'git' : '', !hasRg ? 'ripgrep (rg)' : ''].filter(Boolean);
  checks.push({
    id: 'local_tools',
    label: 'Local tools & sandbox',
    status: hasGit ? 'ok' : 'warn',
    detail: `git=${hasGit ? 'ok' : 'missing'}, rg=${hasRg ? 'ok' : 'missing'}, sandbox=${dispatcher.config.platform.sandbox_provider}`,
    ...(missingTools.length > 0 ? { fixCommand: `Install ${missingTools.join(' and ')} for faster workspace analysis` } : {}),
  });

  // 5. Local ports (8787 Dashboard, 8790 Gateway)
  if (options.checkPorts !== false) {
    const [webUp, gwUp] = await Promise.all([isTcpPortListening(8787), isTcpPortListening(8790)]);
    checks.push({
      id: 'services',
      label: 'Local services (8787 Web / 8790 Gateway)',
      status: 'ok',
      detail: `Web Dashboard :8787=${webUp ? 'listening' : 'stopped'}, HTTP Gateway :8790=${gwUp ? 'listening' : 'stopped'}`,
      ...(!webUp ? { fixCommand: 'kdk web --open' } : {}),
    });
  }

  // 6. Local MCP client wiring
  const wiredClients = detectInstalledMcpClients(options.homeDir);
  checks.push({
    id: 'mcp_clients',
    label: 'Local MCP client integration',
    status: wiredClients.length > 0 ? 'ok' : 'warn',
    detail: wiredClients.length > 0
      ? `Connected: ${wiredClients.join(', ')}`
      : 'Not wired to local MCP clients yet (optional if using Web Dashboard only)',
    ...(wiredClients.length === 0 ? { fixCommand: 'kdk install mcp' } : {}),
  });

  const hasFail = checks.some((c) => c.status === 'fail');
  return {
    ok: !hasFail && onboarding.modelReady,
    checkedAt: new Date().toISOString(),
    profile: dispatcher.config.profileName,
    checks,
    onboarding,
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [
    `KestrelDock Doctor (profile=${report.profile})`,
    '─'.repeat(56),
  ];
  for (const item of report.checks) {
    const icon = item.status === 'ok' ? '✓' : item.status === 'warn' ? '⚠' : '✗';
    lines.push(` ${icon} ${item.label}: ${item.detail}`);
    if (item.fixCommand) {
      lines.push(`     → ${item.fixCommand}`);
    }
  }
  lines.push('─'.repeat(56));
  if (report.ok) {
    lines.push('Status: READY — run `kdk web --open` to launch the Web Dashboard.');
  } else {
    lines.push('Status: NEEDS ATTENTION — run `kdk setup` (60s interactive wizard) or `kdk web --open`.');
  }
  return lines.join('\n');
}

export async function runInteractiveSetup(dispatcher: KestrelDockDispatcher): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.log('Non-interactive terminal detected. Launch the Web Setup Wizard instead:');
    console.log('  kdk web --open');
    console.log('Or inspect readiness with:');
    console.log('  kdk doctor');
    return;
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log('\n╔══════════════════════════════════════════════════════╗');
    console.log('║       KestrelDock 60-Second Quick Setup Wizard       ║');
    console.log('╚══════════════════════════════════════════════════════╝\n');
    console.log('Scanning local inference runtimes and environment variables...');

    const state = await detectOnboardingState(dispatcher, {
      scanLocalRuntimes: true,
      probeConfiguredBackends: true,
    });

    if (state.modelReady) {
      console.log(`\n✓ Default model is already ready: ${state.activeDefaultBackend} :: ${state.activeDefaultModel}`);
      const ans = (await rl.question('Reconfigure default model anyway? [y/N]: ')).trim().toLowerCase();
      if (ans !== 'y' && ans !== 'yes') {
        console.log('\nNext steps:');
        console.log('  kdk web --open     # Open Web Dashboard in your browser');
        console.log('  kdk install mcp    # Connect Claude / Cursor / Antigravity / Gemini');
        console.log('  kdk doctor         # Full health check');
        return;
      }
    }

    type MenuOption = {
      label: string;
      run: () => Promise<boolean>;
    };
    const options: MenuOption[] = [];

    for (const rt of state.detectedLocalRuntimes) {
      options.push({
        label: `[Auto-detected Local] ${rt.label} (${rt.baseUrl}, ${rt.models.length} models)`,
        run: async () => {
          const res = await runOnboardingQuickSetup(dispatcher, {
            provider: rt.presetId,
            name: rt.presetId,
            driver: rt.driver,
            base_url: rt.baseUrl,
            is_local: true,
            model_id: rt.models[0] || undefined,
            overwrite_existing_slots: true,
          });
          if (!res.ok) {
            console.error(`✗ Failed: ${res.error}${res.hintEn ? `\n  ${res.hintEn}` : ''}`);
            return false;
          }
          console.log(`\n✓ Connected ${res.backendName} :: ${res.modelId} (${res.latencyMs ?? 0}ms, bound ${res.boundSlots?.length ?? 0} slots)`);
          return true;
        },
      });
    }

    for (const ek of state.detectedEnvKeys.filter((k) => k.present)) {
      options.push({
        label: `[Auto-detected Env]   ${ek.label} (using $${ek.envVar})`,
        run: async () => {
          const res = await runOnboardingQuickSetup(dispatcher, {
            provider: ek.providerId,
            name: ek.providerId,
            api_key_env: ek.envVar,
            is_local: false,
            overwrite_existing_slots: true,
          });
          if (!res.ok) {
            console.error(`✗ Failed: ${res.error}${res.hintEn ? `\n  ${res.hintEn}` : ''}`);
            return false;
          }
          console.log(`\n✓ Connected ${res.backendName} :: ${res.modelId} (${res.latencyMs ?? 0}ms, bound ${res.boundSlots?.length ?? 0} slots)`);
          return true;
        },
      });
    }

    for (const preset of ONBOARDING_PROVIDER_PRESETS.filter((p) => !p.isLocal)) {
      options.push({
        label: `[Cloud API]           ${preset.label} (${preset.baseUrl})`,
        run: async () => {
          const key = (await rl.question(`Enter API key for ${preset.label}: `)).trim();
          if (!key) {
            console.log('Skipped (no API key entered).');
            return false;
          }
          const defaultModel = preset.recommendedModels[0] ?? '';
          const modelInput = (await rl.question(`Model ID (press Enter for auto/${defaultModel || 'first discovered'}): `)).trim();
          console.log('Testing connection and binding core slots...');
          const res = await runOnboardingQuickSetup(dispatcher, {
            provider: preset.id,
            name: preset.id,
            api_key: key,
            model_id: modelInput || undefined,
            is_local: false,
            overwrite_existing_slots: true,
          });
          if (!res.ok) {
            console.error(`✗ Failed: ${res.error}${res.hintEn ? `\n  ${res.hintEn}` : ''}`);
            return false;
          }
          console.log(`\n✓ Connected ${res.backendName} :: ${res.modelId} (${res.latencyMs ?? 0}ms, bound ${res.boundSlots?.length ?? 0} slots)`);
          return true;
        },
      });
    }

    options.push({
      label: '[Custom URL]          Custom OpenAI-compatible endpoint (local or cloud)',
      run: async () => {
        const name = (await rl.question('Backend name (e.g. my_llm): ')).trim() || 'custom_llm';
        const baseUrl = (await rl.question('API Base URL (e.g. http://127.0.0.1:11434/v1): ')).trim();
        const isLocalAns = (await rl.question('Is this a local/LAN server? [y/N]: ')).trim().toLowerCase();
        const isLocal = isLocalAns === 'y' || isLocalAns === 'yes';
        const key = (await rl.question('API Key (press Enter to leave blank for local): ')).trim();
        const modelInput = (await rl.question('Model ID (optional, auto-discovered if blank): ')).trim();
        const res = await runOnboardingQuickSetup(dispatcher, {
          name,
          base_url: baseUrl,
          is_local: isLocal,
          api_key: key || undefined,
          model_id: modelInput || undefined,
          overwrite_existing_slots: true,
        });
        if (!res.ok) {
          console.error(`✗ Failed: ${res.error}${res.hintEn ? `\n  ${res.hintEn}` : ''}`);
          return false;
        }
        console.log(`\n✓ Connected ${res.backendName} :: ${res.modelId} (${res.latencyMs ?? 0}ms, bound ${res.boundSlots?.length ?? 0} slots)`);
        return true;
      },
    });

    console.log('\nChoose how to connect your first model:\n');
    options.forEach((opt, i) => {
      console.log(`  ${i + 1}. ${opt.label}`);
    });
    console.log('  0. Skip for now (configure later in Web Dashboard)\n');

    const pickRaw = (await rl.question(`Select [0-${options.length}] (default 1): `)).trim();
    const pickIdx = pickRaw === '' ? 1 : Number.parseInt(pickRaw, 10);
    if (Number.isFinite(pickIdx) && pickIdx >= 1 && pickIdx <= options.length) {
      await options[pickIdx - 1]!.run();
    } else {
      console.log('Skipped model setup.');
    }

    console.log('\nRecommended next steps:');
    console.log('  kdk web --open     # Start Web Dashboard and open in browser');
    console.log('  kdk install mcp    # Connect local MCP client (Claude / Cursor / Antigravity)');
    console.log('  kdk doctor         # Re-check environment health');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    const name = err instanceof Error ? err.name : '';
    if (code === 'ERR_USE_AFTER_CLOSE' || name === 'AbortError') {
      console.log('\nSetup cancelled.');
      return;
    }
    throw err;
  } finally {
    rl.close();
  }
}

export function normalizeBrowserUrl(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.hostname === '0.0.0.0' || u.hostname === '::' || u.hostname === '[::]') {
      u.hostname = '127.0.0.1';
    }
    return u.toString();
  } catch {
    return null;
  }
}

export function openBrowserUrl(url: string): boolean {
  const safeUrl = normalizeBrowserUrl(url);
  if (!safeUrl) return false;
  try {
    let cmd: string;
    let args: string[];
    if (process.platform === 'darwin') {
      cmd = 'open';
      args = [safeUrl];
    } else if (process.platform === 'win32') {
      cmd = 'cmd';
      args = ['/c', 'start', '', safeUrl];
    } else {
      cmd = 'xdg-open';
      args = [safeUrl];
    }
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {
      // headless / missing xdg-open: fail silently
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}
