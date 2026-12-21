import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig, resolveProjectRoot } from '../../dispatcher/core/config.js';
import {
  installClientIntegration,
  uninstallClientIntegration,
} from '../../dispatcher/core/installer.js';

const PROJECT_ROOT = path.resolve(process.cwd());

describe('Multi-client installer & global root resolution', () => {
  let fakeHome: string;

  beforeEach(async () => {
    fakeHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'kestreldock-home-'));
  });

  afterEach(async () => {
    await fsp.rm(fakeHome, { recursive: true, force: true });
  });

  it('resolves KestrelDock package root even when invoked from an unrelated directory', () => {
    const resolved = resolveProjectRoot(os.tmpdir());
    assert.ok(fs.existsSync(path.join(resolved, 'roles', 'registry.yaml')));
    assert.ok(
      fs.existsSync(path.join(resolved, 'dispatcher', 'config', 'system.base.yaml')),
    );
  });

  it('installs and uninstalls Antigravity native plugin bundle cleanly', async () => {
    const config = loadConfig({ projectRoot: PROJECT_ROOT });
    const res = await installClientIntegration({
      target: 'antigravity',
      config,
      homeDir: fakeHome,
    });

    assert.equal(res.target, 'antigravity');
    assert.equal(res.filesWritten.length, 4);

    const pluginDir = path.join(fakeHome, '.gemini', 'config', 'plugins', 'kestreldock');
    const manifest = JSON.parse(
      await fsp.readFile(path.join(pluginDir, 'plugin.json'), 'utf8'),
    ) as Record<string, unknown>;
    assert.equal(manifest['name'], 'kestreldock');
    assert.equal(Array.isArray(manifest['suggestedPrompts']), true);
    assert.equal((manifest['suggestedPrompts'] as unknown[]).length, 3);

    const mcp = JSON.parse(
      await fsp.readFile(path.join(pluginDir, 'mcp_config.json'), 'utf8'),
    ) as { mcpServers: Record<string, { command: string; args: string[] }> };
    assert.ok(mcp.mcpServers['kestreldock']);
    assert.ok(mcp.mcpServers['kestreldock']!.args.includes('mcp'));

    const rulesText = await fsp.readFile(
      path.join(pluginDir, 'rules', 'AGENTS.md'),
      'utf8',
    );
    assert.equal(rulesText.startsWith('---'), false, 'Plugin rules/AGENTS.md must not have frontmatter');

    const skillText = await fsp.readFile(
      path.join(pluginDir, 'skills', 'kestreldock', 'SKILL.md'),
      'utf8',
    );
    assert.ok(skillText.includes('name: kestreldock'));

    const un = await uninstallClientIntegration({
      target: 'antigravity',
      homeDir: fakeHome,
    });
    assert.equal(un.removed, true);
    assert.equal(fs.existsSync(pluginDir), false);
  });

  it('safely merges and uninstalls MCP config for gemini/claude/cursor/kimi without clobbering existing entries', async () => {
    const config = loadConfig({ projectRoot: PROJECT_ROOT });
    const geminiPath = path.join(fakeHome, '.gemini', 'settings.json');
    await fsp.mkdir(path.dirname(geminiPath), { recursive: true });
    await fsp.writeFile(
      geminiPath,
      JSON.stringify(
        {
          theme: 'dark',
          mcpServers: {
            existing_tool: { command: 'echo', args: ['hello'] },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    await installClientIntegration({ target: 'gemini', config, homeDir: fakeHome });
    const afterInstall = JSON.parse(await fsp.readFile(geminiPath, 'utf8')) as {
      theme: string;
      mcpServers: Record<string, unknown>;
    };
    assert.equal(afterInstall.theme, 'dark');
    assert.ok(afterInstall.mcpServers['existing_tool']);
    assert.ok(afterInstall.mcpServers['kestreldock']);

    await uninstallClientIntegration({ target: 'gemini', homeDir: fakeHome });
    const afterUninstall = JSON.parse(await fsp.readFile(geminiPath, 'utf8')) as {
      theme: string;
      mcpServers: Record<string, unknown>;
    };
    assert.equal(afterUninstall.theme, 'dark');
    assert.ok(afterUninstall.mcpServers['existing_tool']);
    assert.equal('kestreldock' in afterUninstall.mcpServers, false);

    // Also verify claude, cursor, kimi, kimi-code, mcp dry-run and write
    for (const target of ['claude', 'cursor', 'kimi', 'kimi-code', 'mcp'] as const) {
      const dry = await installClientIntegration({
        target,
        config,
        homeDir: fakeHome,
        dryRun: true,
      });
      assert.equal(dry.dryRun, true);
      assert.equal(fs.existsSync(dry.filesWritten[0]!), false);

      const real = await installClientIntegration({
        target,
        config,
        homeDir: fakeHome,
      });
      assert.equal(fs.existsSync(real.filesWritten[0]!), true);
    }

    // Verify kimi and kimi-code resolve to distinct config paths (.kimi vs .kimi-code)
    const kimiPath = path.join(fakeHome, '.kimi', 'mcp.json');
    const kimiCodePath = path.join(fakeHome, '.kimi-code', 'mcp.json');
    assert.equal(fs.existsSync(kimiPath), true);
    assert.equal(fs.existsSync(kimiCodePath), true);

    const unKimiCode = await uninstallClientIntegration({
      target: 'kimi-code',
      homeDir: fakeHome,
    });
    assert.equal(unKimiCode.removed, true);
    assert.deepEqual(unKimiCode.pathsAffected, [kimiCodePath]);
    const kimiAfter = JSON.parse(await fsp.readFile(kimiPath, 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    assert.ok(kimiAfter.mcpServers['kestreldock']);
    const kimiCodeAfter = JSON.parse(await fsp.readFile(kimiCodePath, 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    assert.equal('kestreldock' in kimiCodeAfter.mcpServers, false);
  });
});
