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

test('P57 MCP submodules stay acyclic with symmetric definitions/handlers and thin mcp-server facade', () => {
  const mcpSubdir = path.join(DISPATCHER, 'core', 'mcp');
  const mcpServerPath = path.join(DISPATCHER, 'core', 'mcp-server.ts');
  const subFiles = listTypeScriptFiles(mcpSubdir);
  assert.ok(subFiles.length >= 11, 'expected context + definitions/* + handlers/* under dispatcher/core/mcp/');

  // Submodules under dispatcher/core/mcp/ must never import back into mcp-server.ts
  const reverseViolations = subFiles.flatMap((filePath) => {
    const imports = findForbiddenImports(fs.readFileSync(filePath, 'utf8'), filePath, [mcpServerPath]);
    return imports.map((specifier) => path.relative(ROOT, filePath) + ' -> ' + specifier);
  });
  assert.deepEqual(reverseViolations, []);

  // mcp/context.ts must remain a leaf with no imports from definitions/ or handlers/
  const contextPath = path.join(mcpSubdir, 'context.ts');
  const defsDir = path.join(mcpSubdir, 'definitions');
  const handlersDir = path.join(mcpSubdir, 'handlers');
  assert.deepEqual(
    findForbiddenImports(fs.readFileSync(contextPath, 'utf8'), contextPath, [defsDir, handlersDir]),
    [],
  );

  // definitions/ and handlers/ must remain decoupled from each other
  const defFiles = listTypeScriptFiles(defsDir);
  const handlerFiles = listTypeScriptFiles(handlersDir);
  const defToHandler = defFiles.flatMap((f) => findForbiddenImports(fs.readFileSync(f, 'utf8'), f, [handlersDir]));
  const handlerToDef = handlerFiles.flatMap((f) => findForbiddenImports(fs.readFileSync(f, 'utf8'), f, [defsDir]));
  assert.deepEqual(defToHandler, []);
  assert.deepEqual(handlerToDef, []);

  // Enforce symmetric domain filenames across definitions/ and handlers/
  const defNames = defFiles.map((f) => path.basename(f)).sort();
  const handlerNames = handlerFiles.map((f) => path.basename(f)).sort();
  assert.deepEqual(defNames, handlerNames);

  // Enforce Wave 3a line-count ceiling on mcp-server.ts (down from 3,618 LOC)
  const mcpServerLines = fs.readFileSync(mcpServerPath, 'utf8').split('\n').length;
  assert.ok(
    mcpServerLines <= 200,
    `expected mcp-server.ts <= 200 lines after P57 Wave 3a, got ${mcpServerLines}`,
  );
});

test('P57 task execution submodules stay acyclic and task-execution-engine stays within Wave 3b size budget', () => {
  const execSubdir = path.join(DISPATCHER, 'core', 'dispatcher', 'execution');
  const enginePath = path.join(DISPATCHER, 'core', 'dispatcher', 'task-execution-engine.ts');
  const subFiles = listTypeScriptFiles(execSubdir);
  assert.ok(subFiles.length >= 3, 'expected 3 extracted execution submodules under dispatcher/core/dispatcher/execution/');

  // Submodules must never import back into task-execution-engine.ts
  const reverseViolations = subFiles.flatMap((filePath) => {
    const imports = findForbiddenImports(fs.readFileSync(filePath, 'utf8'), filePath, [enginePath]);
    return imports.map((specifier) => path.relative(ROOT, filePath) + ' -> ' + specifier);
  });
  assert.deepEqual(reverseViolations, []);

  // types-and-helpers.ts must remain a pure leaf
  const typesPath = path.join(execSubdir, 'types-and-helpers.ts');
  const plannerPath = path.join(execSubdir, 'dispatch-planner.ts');
  const lifecyclePath = path.join(execSubdir, 'task-lifecycle-runner.ts');
  assert.deepEqual(findForbiddenImports(fs.readFileSync(typesPath, 'utf8'), typesPath, [plannerPath, lifecyclePath]), []);

  // dispatch-planner.ts and task-lifecycle-runner.ts must remain decoupled from each other
  assert.deepEqual(findForbiddenImports(fs.readFileSync(plannerPath, 'utf8'), plannerPath, [lifecyclePath]), []);
  assert.deepEqual(findForbiddenImports(fs.readFileSync(lifecyclePath, 'utf8'), lifecyclePath, [plannerPath]), []);

  // Enforce Wave 3b line-count ceiling on task-execution-engine.ts (down from 3,716 LOC)
  const engineLines = fs.readFileSync(enginePath, 'utf8').split('\n').length;
  assert.ok(
    engineLines <= 1150,
    `expected task-execution-engine.ts <= 1150 lines after P57 Wave 3b, got ${engineLines}`,
  );
});

test('P57 Web App hooks/dialogs stay acyclic and web/src/App.tsx stays within Wave 3c size budget', () => {
  const webSrcDir = path.join(ROOT, 'web', 'src');
  const hooksDir = path.join(webSrcDir, 'hooks');
  const appPath = path.join(webSrcDir, 'App.tsx');
  const hookFiles = listTypeScriptFiles(hooksDir);
  assert.ok(hookFiles.length >= 6, 'expected 6 extracted hooks under web/src/hooks/');

  // Hooks and extracted ThreadDialogs/command-actions must never import back into App.tsx
  const guardedFiles = [
    ...hookFiles,
    path.join(webSrcDir, 'components', 'ThreadDialogs.tsx'),
    path.join(webSrcDir, 'lib', 'command-actions.ts'),
  ];
  const reverseViolations = guardedFiles.flatMap((filePath) => {
    const imports = findForbiddenImports(fs.readFileSync(filePath, 'utf8'), filePath, [appPath]);
    return imports.map((specifier) => path.relative(ROOT, filePath) + ' -> ' + specifier);
  });
  assert.deepEqual(reverseViolations, []);

  // Enforce Wave 3c line-count ceiling on web/src/App.tsx (down from 2,328 LOC)
  const appLines = fs.readFileSync(appPath, 'utf8').split('\n').length;
  assert.ok(
    appLines <= 1550,
    `expected web/src/App.tsx <= 1550 lines after P57 Wave 3c, got ${appLines}`,
  );
});
