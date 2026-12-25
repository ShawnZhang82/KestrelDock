#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_OUT = path.join(ROOT, 'artifacts', 'deploy');
const EXCLUDED_NAMES = new Set(['.env', '.env.local', '.npmrc', '.netrc', 'id_rsa', 'id_ed25519']);
const EXCLUDED_SUFFIXES = ['.pem', '.key', '.p12', '.pfx', '.local.yaml', '.local.yml', '.local.json'];
const NATIVE_BINARY_SUFFIXES = ['.node', '.so', '.dylib', '.dll', '.exe'];

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: ROOT, encoding: 'utf8', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} failed (${result.status}): ${result.stderr || result.stdout}`);
  }
  return result.stdout ?? '';
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out-dir') options.outDir = argv[++i];
    else if (arg === '--allow-dirty') options.allowDirty = true;
    else if (arg === '--platform-specific') options.universal = false;
    else if (arg === '--universal') options.universal = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function isExcluded(relativePath) {
  const parts = relativePath.split('/');
  return parts.some((part) => EXCLUDED_NAMES.has(part) || EXCLUDED_SUFFIXES.some((suffix) => part.endsWith(suffix)));
}

function assertSafeTree(root) {
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, entry.name);
      const relative = path.relative(root, absolute).split(path.sep).join('/');
      if (isExcluded(relative)) throw new Error(`Refusing to package sensitive-looking path: ${relative}`);
      if (entry.isSymbolicLink()) throw new Error(`Refusing to package symlink: ${relative}`);
      if (entry.isDirectory()) visit(absolute);
      else if (!entry.isFile()) throw new Error(`Refusing unsupported filesystem entry: ${relative}`);
    }
  };
  visit(root);
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

// Node.js reports macOS as 'darwin'; keep that runtime identifier in the
// manifest target, but use the user-facing 'macos' slug for published assets.
export function getArtifactPlatform(platform = process.platform) {
  return platform === 'darwin' ? 'macos' : platform;
}

export function getNpmInvocation(platform = process.platform) {
  return platform === 'win32'
    ? { command: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', 'npm'] }
    : { command: 'npm', args: [] };
}

export function getTarArgs(tempRoot, { platform = process.platform, member = 'package' } = {}) {
  const reproducible = platform === 'linux'
    ? ['--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner']
    : [];
  const portable = platform === 'darwin' ? ['--no-xattrs', '--no-mac-metadata'] : [];
  return ['-cf', '-', ...reproducible, ...portable, '-C', tempRoot, member];
}

function getGitState() {
  const commit = run('git', ['rev-parse', 'HEAD']).trim();
  const status = run('git', ['status', '--porcelain', '--untracked-files=all'])
    .split('\n').filter(Boolean)
    .filter((line) => !line.slice(3).startsWith('node-compile-cache/'));
  return { commit, dirtyPaths: status.map((line) => line.slice(3)) };
}

export function findNativeBinaryEntries(root) {
  const found = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, entry.name);
      const relative = path.relative(root, absolute).split(path.sep).join('/');
      if (entry.isDirectory()) {
        visit(absolute);
      } else if (entry.isFile()) {
        const lower = relative.toLowerCase();
        if (NATIVE_BINARY_SUFFIXES.some((suffix) => lower.endsWith(suffix))) {
          found.push(relative);
        }
      }
    }
  };
  visit(root);
  return found;
}

export async function buildArtifact({ outDir = DEFAULT_OUT, allowDirty = false, universal = true } = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const lockPath = path.join(ROOT, 'package-lock.json');
  if (!fs.existsSync(lockPath)) throw new Error('package-lock.json is required to build a deployable artifact');
  if (!fs.existsSync(path.join(ROOT, 'dist', 'dispatcher', 'cli', 'index.js'))) {
    throw new Error('Compiled dist entrypoint is missing; run npm run build first');
  }

  const git = getGitState();
  if (git.dirtyPaths.length && !allowDirty) {
    throw new Error(`Refusing to build from a dirty worktree: ${git.dirtyPaths.join(', ')}. Commit changes or pass --allow-dirty for a non-deployable test artifact.`);
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-artifact-'));
  const packageRoot = path.join(tempRoot, 'package');
  fs.mkdirSync(packageRoot, { recursive: true });
  try {
    if (!Array.isArray(pkg.files) || pkg.files.length === 0) throw new Error('package.json files allowlist is required');
    for (const relative of pkg.files) {
      const source = path.join(ROOT, relative);
      if (!fs.existsSync(source)) throw new Error(`Required runtime path is missing: ${relative}`);
      const destination = path.join(packageRoot, relative);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.cpSync(source, destination, { recursive: true, dereference: false });
    }
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(packageRoot, 'package.json'));
    fs.copyFileSync(lockPath, path.join(packageRoot, 'package-lock.json'));
    fs.writeFileSync(path.join(packageRoot, 'build-info.json'), `${JSON.stringify({ schemaVersion: 1, package: 'kestreldock', version: pkg.version, gitCommit: git.commit }, null, 2)}\n`, { mode: 0o644 });

    const sourceModules = path.join(ROOT, 'node_modules');
    if (!fs.existsSync(sourceModules)) throw new Error('node_modules is missing; install dependencies before packaging');
    fs.cpSync(sourceModules, path.join(packageRoot, 'node_modules'), { recursive: true, dereference: false });
    const npm = getNpmInvocation();
    const prune = spawnSync(npm.command, [...npm.args,'prune', '--omit=dev', '--ignore-scripts', '--offline', '--no-audit', '--no-fund'], {
      cwd: packageRoot, encoding: 'utf8', env: { ...process.env, npm_config_update_notifier: 'false' },
    });
    if (prune.error || prune.status !== 0) {
      throw new Error(`Could not prune development dependencies from staged runtime: ${prune.stderr || prune.error?.message || prune.status}`);
    }
    fs.rmSync(path.join(packageRoot, 'node_modules', '.bin'), { recursive: true, force: true });
    if (process.platform !== 'win32') {
      fs.chmodSync(path.join(packageRoot, 'dist', 'dispatcher', 'cli', 'index.js'), 0o755);
    }
    assertSafeTree(packageRoot);
    if (universal) {
      const nativeBinaries = findNativeBinaryEntries(packageRoot);
      if (nativeBinaries.length > 0) {
        throw new Error(
          `Refusing to build universal artifact containing native binaries: ${nativeBinaries.slice(0, 5).join(', ')}. Re-run with --platform-specific.`,
        );
      }
    }

    const tar = spawnSync('tar', getTarArgs(tempRoot), { encoding: 'buffer', maxBuffer: 512 * 1024 * 1024 });
    if (tar.error || tar.status !== 0) throw new Error(`tar failed: ${tar.stderr?.toString() || tar.error?.message}`);
    const gzip = gzipSync(tar.stdout, { level: 9, mtime: 0 });

    const artifactPlatform = getArtifactPlatform(process.platform);
    const artifactName = universal
      ? `kestreldock-v${pkg.version}-universal.tar.gz`
      : `kestreldock-v${pkg.version}-${artifactPlatform}-${process.arch}.tar.gz`;
    const destination = path.resolve(outDir);
    fs.mkdirSync(destination, { recursive: true });
    const artifactPath = path.join(destination, artifactName);
    const manifestPath = `${artifactPath}.manifest.json`;
    fs.writeFileSync(artifactPath, gzip, { mode: 0o644 });

    const manifest = {
      schemaVersion: 1,
      package: 'kestreldock',
      version: pkg.version,
      gitCommit: git.commit,
      dirty: git.dirtyPaths.length > 0,
      dirtyPaths: git.dirtyPaths,
      deployable: git.dirtyPaths.length === 0,
      builtAt: new Date().toISOString(),
      builder: { platform: process.platform, artifactPlatform, arch: process.arch, node: process.version },
      target: universal
        ? { platform: 'any', artifactPlatform: 'universal', arch: 'any', node: pkg.engines?.node ?? '>=22.5.0' }
        : { platform: process.platform, artifactPlatform, arch: process.arch, node: pkg.engines?.node ?? '>=22.5.0' },
      artifact: artifactName,
      sizeBytes: gzip.length,
      sha256: sha256(gzip),
      entrypoint: 'package/dist/dispatcher/cli/index.js',
    };
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 });
    return { artifactPath, manifestPath, manifest };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function isDirectExecution(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(metaUrl);
  }
}

if (isDirectExecution(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log('Usage: node scripts/deploy/build-artifact.mjs [--out-dir DIR] [--allow-dirty] [--universal | --platform-specific]');
    } else {
      const result = await buildArtifact(options);
      console.log(JSON.stringify(result, null, 2));
      if (!result.manifest.deployable) process.exitCode = 2;
    }
  } catch (error) {
    console.error(`[deploy:build] ${error.message}`);
    process.exitCode = 1;
  }
}
