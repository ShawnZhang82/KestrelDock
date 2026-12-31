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

test('P57 workflow submodules stay acyclic and workflow-coordinator stays within Wave 2 size budget', () => {
  const workflowSubdir = path.join(DISPATCHER, 'core', 'workflow');
  const coordinatorPath = path.join(DISPATCHER, 'core', 'workflow-coordinator.ts');
  const subFiles = listTypeScriptFiles(workflowSubdir);
  assert.ok(subFiles.length >= 5, 'expected 5 extracted workflow submodules under dispatcher/core/workflow/');

  // Submodules under dispatcher/core/workflow/ must never import back into workflow-coordinator.ts
  const reverseViolations = subFiles.flatMap((filePath) => {
    const imports = findForbiddenImports(fs.readFileSync(filePath, 'utf8'), filePath, [coordinatorPath]);
    return imports.map((specifier) => path.relative(ROOT, filePath) + ' -> ' + specifier);
  });
  assert.deepEqual(reverseViolations, []);

  // workflow/types.ts must remain a pure leaf with no dependency on sibling workflow services
  const typesPath = path.join(workflowSubdir, 'types.ts');
  const siblingServices = subFiles.filter((f) => f !== typesPath);
  const typesViolations = findForbiddenImports(fs.readFileSync(typesPath, 'utf8'), typesPath, siblingServices);
  assert.deepEqual(typesViolations, []);

  // approval-artifact-service.ts and stage-executors.ts must stay decoupled from each other
  const approvalPath = path.join(workflowSubdir, 'approval-artifact-service.ts');
  const stagePath = path.join(workflowSubdir, 'stage-executors.ts');
  assert.deepEqual(findForbiddenImports(fs.readFileSync(approvalPath, 'utf8'), approvalPath, [stagePath]), []);
  assert.deepEqual(findForbiddenImports(fs.readFileSync(stagePath, 'utf8'), stagePath, [approvalPath]), []);

  // Enforce Wave 2 line-count ceiling on workflow-coordinator.ts (down from 5,518 LOC)
  const coordinatorLines = fs.readFileSync(coordinatorPath, 'utf8').split('\n').length;
  assert.ok(
    coordinatorLines <= 1600,
    `expected workflow-coordinator.ts <= 1600 lines after P57 Wave 2, got ${coordinatorLines}`,
  );
});
