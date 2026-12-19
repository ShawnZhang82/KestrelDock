import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { PRO_MODULE_CONTRACT } from '../../dispatcher/pro/index.js';

const ROOT = process.cwd();
const DISPATCHER = path.join(ROOT, 'dispatcher');

function listTypeScriptFiles(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const filePath = path.join(directory, entry.name);
    if (entry.isDirectory()) return listTypeScriptFiles(filePath);
    return entry.isFile() && /\.tsx?$/.test(entry.name) ? [filePath] : [];
  });
}

function resolveRelativeImport(importer: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = path.resolve(path.dirname(importer), specifier);
  const sourceBase = base.endsWith('.js') ? base.slice(0, -3) : base;
  return [
    base,
    sourceBase + '.ts',
    sourceBase + '.tsx',
    path.join(sourceBase, 'index.ts'),
  ].find((candidate) => fs.existsSync(candidate)) ?? base;
}

function findRelativeImports(source: string): string[] {
  return source.split('\n').flatMap((line) => {
    const marker = line.indexOf('from ');
    if (marker < 0) return [];
    const suffix = line.slice(marker + 5).trim();
    const quote = suffix[0];
    if (quote !== "'" && quote !== '"') return [];
    const end = suffix.indexOf(quote, 1);
    return end > 1 ? [suffix.slice(1, end)] : [];
  });
}

function findForbiddenImports(source: string, importer: string, forbiddenRoots: string[]): string[] {
  return findRelativeImports(source).flatMap((specifier) => {
    const resolved = resolveRelativeImport(importer, specifier);
    return resolved && forbiddenRoots.some((root) => resolved === root || resolved.startsWith(root + path.sep))
      ? [specifier]
      : [];
  });
}

test('shared Core has no reverse dependency on optional Backends or Pro modules', () => {
  const coreDir = path.join(DISPATCHER, 'core');
  const forbiddenRoots = [path.join(DISPATCHER, 'backends'), path.join(DISPATCHER, 'pro')];
  const violations = listTypeScriptFiles(coreDir).flatMap((filePath) => {
    const imports = findForbiddenImports(fs.readFileSync(filePath, 'utf8'), filePath, forbiddenRoots);
    return imports.map((specifier) => path.relative(ROOT, filePath) + ' -> ' + specifier);
  });
  assert.deepEqual(violations, []);
});

test('optional Backends do not depend on Pro-only modules', () => {
  const backendsDir = path.join(DISPATCHER, 'backends');
  const forbiddenRoots = [path.join(DISPATCHER, 'pro')];
  const violations = listTypeScriptFiles(backendsDir).flatMap((filePath) => {
    const imports = findForbiddenImports(fs.readFileSync(filePath, 'utf8'), filePath, forbiddenRoots);
    return imports.map((specifier) => path.relative(ROOT, filePath) + ' -> ' + specifier);
  });
  assert.deepEqual(violations, []);
});

test('Pro depends only on shared Core/Backends and owns the P14/P15 capability boundary', () => {
  const proDir = path.join(DISPATCHER, 'pro');
  const forbiddenRoots = [
    path.join(DISPATCHER, 'cli'),
    path.join(DISPATCHER, 'web'),
    path.join(DISPATCHER, 'platforms'),
  ];
  const violations = listTypeScriptFiles(proDir).flatMap((filePath) => {
    const imports = findForbiddenImports(fs.readFileSync(filePath, 'utf8'), filePath, forbiddenRoots);
    return imports.map((specifier) => path.relative(ROOT, filePath) + ' -> ' + specifier);
  });
  assert.deepEqual(violations, []);
  assert.equal(PRO_MODULE_CONTRACT.packageId, 'kestreldock/pro');
  assert.ok(PRO_MODULE_CONTRACT.owns.includes('agent_execution'));
  assert.ok(PRO_MODULE_CONTRACT.owns.includes('workflow_orchestration'));
  assert.deepEqual(PRO_MODULE_CONTRACT.allowedDependencies, ['dispatcher/core', 'dispatcher/backends']);
  for (const legacyPath of PRO_MODULE_CONTRACT.compatibilityAdapters) {
    assert.equal(fs.existsSync(path.join(ROOT, legacyPath)), true, legacyPath);
  }
});
