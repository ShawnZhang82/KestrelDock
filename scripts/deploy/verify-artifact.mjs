#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

const NATIVE_BINARY_SUFFIXES = ['.node', '.so', '.dylib', '.dll', '.exe'];

export function isUniversalTarget(target) {
  return target?.platform === 'any' && target?.arch === 'any';
}

export function validateArchiveEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0) throw new Error('Archive is empty');
  for (const raw of entries) {
    const entry = raw.endsWith('/') ? raw.slice(0, -1) : raw;
    if (!entry || entry.startsWith('/') || /^[A-Za-z]:/.test(entry)) {
      throw new Error(`Unsafe archive entry: ${raw}`);
    }
    const normalized = path.posix.normalize(entry);
    if (normalized === '..' || normalized.startsWith('../') || normalized !== entry) {
      throw new Error(`Archive path traversal or non-canonical path: ${raw}`);
    }
    if (normalized !== 'package' && !normalized.startsWith('package/')) {
      throw new Error(`Unexpected path outside package root: ${raw}`);
    }
  }
  return true;
}

export function verifyArtifact(artifactPath, manifestPath = `${artifactPath}.manifest.json`) {
  const archive = fs.readFileSync(artifactPath);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.schemaVersion !== 1 || manifest.package !== 'kestreldock') {
    throw new Error('Unsupported or invalid deployment manifest');
  }
  if (manifest.artifact !== path.basename(artifactPath)) throw new Error('Manifest artifact filename does not match input');
  if (manifest.sizeBytes !== archive.length) throw new Error('Artifact size does not match manifest');
  const actualHash = sha256(archive);
  if (actualHash !== manifest.sha256) throw new Error('Artifact SHA-256 mismatch');
  if (!manifest.gitCommit || !/^[a-f0-9]{40}$/i.test(manifest.gitCommit)) {
    throw new Error('Manifest gitCommit must be a full 40-character commit hash');
  }
  if (!manifest.target?.platform || !manifest.target?.arch || !manifest.target?.node) {
    throw new Error('Manifest target compatibility fields are incomplete');
  }
  const universalTarget = isUniversalTarget(manifest.target);
  if (!universalTarget && (manifest.target.platform !== process.platform || manifest.target.arch !== process.arch)) {
    throw new Error(`Artifact target mismatch: requires ${manifest.target.platform}/${manifest.target.arch}, current host is ${process.platform}/${process.arch}`);
  }
  const minimumNode = String(manifest.target.node).startsWith('>=') ? String(manifest.target.node).slice(2).trim().split('.').map(Number) : [];
  if (minimumNode.length !== 3 || minimumNode.some((part) => !Number.isInteger(part))) throw new Error(`Unsupported Node engine constraint: ${manifest.target.node}`);
  const requiredVersion = minimumNode;
  const currentVersion = process.versions.node.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    if ((currentVersion[index] ?? 0) > requiredVersion[index]) break;
    if ((currentVersion[index] ?? 0) < requiredVersion[index]) {
      throw new Error(`Artifact requires Node.js ${manifest.target.node}; current version is ${process.versions.node}`);
    }
  }

  try {
    zlib.gunzipSync(archive);
  } catch (err) {
    throw new Error(`Artifact gzip integrity check failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  const listing = spawnSync('tar', ['-tzf', artifactPath], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (listing.error || listing.status !== 0) throw new Error(`Artifact tar listing failed: ${listing.stderr || listing.error?.message}`);
  const entries = listing.stdout.split(/\r?\n/).filter(Boolean);
  validateArchiveEntries(entries);
  if (universalTarget) {
    const nativeEntry = entries.find((entry) =>
      NATIVE_BINARY_SUFFIXES.some((suffix) => entry.toLowerCase().endsWith(suffix)),
    );
    if (nativeEntry) {
      throw new Error(`Universal artifact must not contain native binary entry: ${nativeEntry}`);
    }
  }
  const verbose = spawnSync('tar', ['-tvzf', artifactPath], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (verbose.error || verbose.status !== 0) throw new Error(`Artifact tar metadata inspection failed: ${verbose.stderr || verbose.error?.message}`);
  for (const line of verbose.stdout.split(/\r?\n/).filter(Boolean)) {
    if (line[0] !== '-' && line[0] !== 'd') {
      throw new Error(`Artifact contains a symlink, hard link, or special file: ${line}`);
    }
  }
  if (!entries.includes('package/package.json') || !entries.includes('package/dist/dispatcher/cli/index.js') || !entries.includes('package/build-info.json')) {
    throw new Error('Artifact is missing package metadata, build identity, or compiled CLI entrypoint');
  }
  const buildInfoResult = spawnSync('tar', ['-xOzf', artifactPath, 'package/build-info.json'], { encoding: 'utf8', maxBuffer: 64 * 1024 });
  if (buildInfoResult.error || buildInfoResult.status !== 0) throw new Error('Artifact build-info.json could not be read');
  const buildInfo = JSON.parse(buildInfoResult.stdout);
  if (buildInfo.package !== 'kestreldock' || buildInfo.version !== manifest.version || buildInfo.gitCommit !== manifest.gitCommit) {
    throw new Error('Artifact build identity does not match its manifest');
  }
  if (manifest.deployable !== true) throw new Error('Artifact was built from a dirty worktree and is not deployable');
  return { ok: true, artifact: path.resolve(artifactPath), version: manifest.version, gitCommit: manifest.gitCommit, sha256: actualHash, entries: entries.length };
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
    const artifactPath = process.argv[2];
    if (!artifactPath || process.argv.includes('--help') || process.argv.includes('-h')) {
      console.log('Usage: node scripts/deploy/verify-artifact.mjs <artifact.tar.gz> [manifest.json]');
      process.exitCode = artifactPath ? 0 : 2;
    } else {
      console.log(JSON.stringify(verifyArtifact(path.resolve(artifactPath), process.argv[3] ? path.resolve(process.argv[3]) : undefined), null, 2));
    }
  } catch (error) {
    console.error(`[deploy:verify] ${error.message}`);
    process.exitCode = 1;
  }
}
