# Chat File Execution Channels (旺财固定通道单选) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让旺财通过扁平结构化工具 `propose_file_write` 提交完整文件内容，由后端组装固定执行通道并在聊天卡片中让用户单选一种方式执行，同时消除坏 `tool_args` 提案入卡、参数错误空转重试和 `.docx` 冒充交付。

**Architecture:** 新增协作工具 `propose_file_write`（挂在现有 `DelegationRuntimeHook` 上，复用 `subagent_proposals` 存储、`decide` 接口与 `executeApproved` 执行器）；提案表增加 `selection_mode`（`single` 为互斥单选、不合并），`direct_write` 源码以私有暂存文件 + SHA-256 校验传递以避免 `items_json` 脱敏改写；后端在提案前硬校验 `tool_worker` 参数并对参数错误抛出非重试的 `PolicyViolationError`。

**Tech Stack:** TypeScript (NodeNext, strict, `node:sqlite`), Node `node:test`, Preact (`web/`), Vite.

**Spec:** `docs/superpowers/specs/2026-12-30-chat-file-execution-channels-design.md`

## Global Constraints

- **未经用户明确授权，禁止执行 `git add` / `git commit` / `git push`。** 下文中的“检查点”只做 `git status --short` 检查变更范围，不做提交。
- `node >= 22.5.0`；不使用新增 npm 依赖。
- TypeScript `strict: true` 且 `noUncheckedIndexedAccess: true`：数组索引访问必须处理 `undefined`（如 `items[0]?.itemId ?? ''`）。
- 修改内置角色权限/新增内置角色必须跑通 `node --test dist/tests/role-policy/policy.test.js`（内置角色加载空用户覆盖目录）。
- 后端编译输出到 `dist/`：所有后端单测先 `npm run build` 再运行 `node --test dist/tests/unit/<file>.test.js`。单独改前端 TS 类型时用 `npm run typecheck:web`。
- 不改现有 `general/kimi_code_chat` 只读角色的 `write_access` / `permission_tier`。
- 每次测试命令必须确认输出 `pass` 且无 `fail`（非 0 退出码即失败）。

## Review Focus

以下 5 类输入最易伤到真实使用者，均已绑定到下方对应任务的测试步骤：

1. **代码 `content` 内含类似密钥文本**（如 `const apiToken = "sk-...";` 或 `token: '...'`）：期望磁盘文件一字不差，不被 `redactSensitiveJson` 改写；卡片 `preview` 允许脱敏 → Task 4 Step 1 与 Task 6 Step 1。
2. **同一回合两次 `propose_file_write`，或随后再调 `delegate_subtask`**：期望各自独立的单选卡，绝不合并或混入非通道 item → Task 5 Step 1。
3. **非 git 聊天目录 / 父级 `data_policy: local_only`**：期望绝不出现 `worktree_writer`；`local_only` 时绝不出现 `kimi_code_write` → Task 4 Step 1。
4. **直接向 `dispatch_task` 或 `delegate_subtask` 传 `fs_write` 缺 `content`**：期望 0 提案、0 子任务或立即非重试失败，而不是 1.5 秒后重跑一次 → Task 1 Step 1、Task 2 Step 1。
5. **单选卡 API 调用方提交 0 个或 2 个 `selectedItemIds`**：期望返回 400 且提案仍保持 `pending`（不能被提前 claim 成 `running`），暂存文件不被误删 → Task 6 Step 1。

---

### Task 1: 工具参数校验器与参数缺失不重试

**Files:**
- Create: `dispatcher/core/tool-args-validation.ts`
- Modify: `dispatcher/adapters/tool-worker.ts`（`runFsWrite` 行 1189-1190、`runFsEdit` 行 1223、`runFsMkdir` 行 1253、`runFsRead` 行 1090、`shell_exec` 缺参抛错行约 1313 附近）
- Test: `tests/unit/tool-args-validation.test.ts`（新建）

**Interfaces:**
- Produces: `export function validateToolWorkerToolArgs(tool: string, toolArgs: unknown): string | null` —— 已知工具参数合法返回 `null`，否则返回人类可读错误说明（以 `tool-worker.ts` 原报错文本为基础）；未知工具返回 `null`（交由原分发表处理）。

- [ ] **Step 1: 编写失败测试**

`tests/unit/tool-args-validation.test.ts`：
```ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { validateToolWorkerToolArgs } from '../../dispatcher/core/tool-args-validation.js';
import { PolicyViolationError } from '../../dispatcher/core/policy.js';
import { classifyTaskFailure } from '../../dispatcher/core/task-recovery.js';

test('validateToolWorkerToolArgs checks required tool arguments', () => {
  assert.equal(validateToolWorkerToolArgs('fs_write', { path: 'a.html', content: '' }), null); // 空字符串也是合法 string
  assert.match(validateToolWorkerToolArgs('fs_write', { path: 'a.html' }) ?? '', /fs_write requires string tool_args\.content/);
  assert.match(validateToolWorkerToolArgs('fs_write', { content: '<html/>' }) ?? '', /fs_write requires tool_args\.path/);
  assert.equal(validateToolWorkerToolArgs('fs_edit', { path: 'a', target: 'x', replacement: '' }), null);
  assert.match(validateToolWorkerToolArgs('fs_edit', { path: 'a' }) ?? '', /fs_edit requires/);
  assert.match(validateToolWorkerToolArgs('shell_exec', {}) ?? '', /shell_exec/);
  assert.match(validateToolWorkerToolArgs('fs_read', {}) ?? '', /fs_read requires/);
  assert.match(validateToolWorkerToolArgs('fs_mkdir', {}) ?? '', /fs_mkdir requires/);
  assert.match(validateToolWorkerToolArgs('rg_search', {}) ?? '', /rg_search requires/);
  assert.equal(validateToolWorkerToolArgs('custom_tool_run', undefined), null);
});
```
另外验证 `PolicyViolationError('invalid_request', ...)` 传给 `classifyTaskFailure({ errorCode: 'policy_violation', cancelled: false, timedOut: false, policyViolation: true, idempotent: true, attempt: 1, maxRetries: 1, dispatcherClosed: false })` 时返回 `{ decision: 'fail', reasonCode: 'policy_violation' }`（在测试中一并断言）。

再写一个直接执行 `ToolWorkerAdapter` 的断言（参照 `dispatcher/adapters/tool-worker.ts` 导出的 adapter 类或 `runToolWorker` 入口；若私有函数不便直调，用 `ToolWorkerAdapter.prototype.execute` 配最小 `ctx`，或导出 `runFsWrite` 不必——优先用 adapter 公共入口 `execute`）：对临时目录 workspace 执行 `inputs: { tool: 'fs_write', tool_args: { path: 'x.html' } }`，断言 reject 为 `PolicyViolationError` 且 `code === 'invalid_request'`。

- [ ] **Step 2: 运行测试确认失败**

Run: `npm run build && node --test dist/tests/unit/tool-args-validation.test.js`
Expected: FAIL（模块 `tool-args-validation.js` 不存在）。

- [ ] **Step 3: 实现校验器并让 `tool-worker.ts` 缺参抛 `PolicyViolationError`**

- 新建 `dispatcher/core/tool-args-validation.ts`，导出 `validateToolWorkerToolArgs`；内部把非对象/数组 `toolArgs` 视为 `{}`，各 case 的报错字符串与 `tool-worker.ts` 中一致。
- 将 `tool-worker.ts` 中上述 6 处“缺参 throw new Error(...)”改为 `throw new PolicyViolationError('invalid_request', '<原错误文本>')`（`PolicyViolationError` 已在该文件导入，不要改动“Target text not found”等运行期错误）。

- [ ] **Step 4: 运行测试确认通过**

Run: `npm run build && node --test dist/tests/unit/tool-args-validation.test.js dist/tests/unit/task-recovery.test.js`
Expected: 全部 PASS。

- [ ] **Step 5: 检查点（不 commit）**

Run: `git status --short`

---

### Task 2: 委派 `tool_runner` 前置拦截与提示词/schema 说明

**Files:**
- Modify: `dispatcher/core/dispatcher/delegation-runtime.ts`（`effectiveInputs` 组装后，行 230-233 附近）
- Modify: `dispatcher/adapters/generic-agent.ts`（行 346 `inputs` 的 `description`）
- Modify: `roles/general/tool_runner/role.yaml`（行 2 `description`）
- Test: `tests/unit/tool-worker-delegation-precheck.test.ts`（新建，夹具参照 `tests/unit/subagent-delegation-spec.test.ts` 行 20-85 的 `makeHookEnv`）

**Interfaces:**
- Consumes: Task 1 的 `validateToolWorkerToolArgs`；现有 `resolveEffectiveToolWorkerTool`（来自 `../subagent-instance.js`）。
- Produces: 当 `childRole.adapter === 'tool_worker'` 且参数校验失败时，`delegateSubtask` 立即返回 `{ ok: false, decision: 'denied', errorCode: 'invalid_tool_args', errorMessage }`（`errorMessage` 含缺失原因与“创建新文件请改用 propose_file_write”提示），不创建提案、不调用 `dispatchChildTaskFn`。

- [ ] **Step 1: 编写失败测试**

用 `RoleRegistry.load`（`userRolesDir` 指向临时空目录）+ `StateStore` 临时库 + `AgentRegistry` 搭建 `createRuntimeDelegationHook`，`subagentPolicy: 'auto_all'`（确保不是因为审批策略挡住才没跑）：
1. `delegateSubtask({ targetAgentId: 'builtin:general/tool_runner', task: '写一个html', inputs: { tool: 'fs_write', tool_args: { path: 'pelican-biking.html' } } })` → 断言 `ok === false`、`errorCode === 'invalid_tool_args'`，`createProposal` 调用次数为 0，`dispatchChildTaskFn` 调用次数为 0。
2. 同样目标传齐 `tool_args: { path: 'pelican-biking.html', content: '<html></html>' }` → 断言走到 `dispatchChildTaskFn` 一次（证明前置校验没有误伤合法调用）。
3. 纯文本断言：`roles/general/tool_runner/role.yaml` 文本包含 `does not read task` 和 `tool_args.content`；`dispatcher/adapters/generic-agent.ts` 源文本中 `inputs` 描述包含 `zero-model` 与 `propose_file_write`。

- [ ] **Step 2: 运行测试确认失败**

Run: `npm run build && node --test dist/tests/unit/tool-worker-delegation-precheck.test.js`
Expected: FAIL（当前会创建提案或进入 dispatch）。

- [ ] **Step 3: 实现拦截与文案更新**

- `delegation-runtime.ts` 在 `const effectiveInputs = childRole.adapter === 'tool_worker' ? ...` 之后加入：若 `childRole.adapter === 'tool_worker'`，取 `tool = resolveEffectiveToolWorkerTool(effectiveInputs)`，`err = validateToolWorkerToolArgs(tool, effectiveInputs?.['tool_args'])`；若 `err` 非空返回 `denied('invalid_tool_args', `${err}。tool_runner 是零模型执行器，不读取 task 自动编写参数，请在 inputs.tool_args 中直接提供完整参数；创建新文件请改用 propose_file_write。`)`（注意此位置在 `allowedSubagents`/`data_policy` 检查之后、提案与派发之前，避免泄露策略细节）。
- `generic-agent.ts:346` 把 `inputs` 描述改为：
  `'Optional structured inputs. tool_worker Roles (e.g. general/tool_runner) are zero-model executors: they never read task to write code. Pass inputs.tool plus complete inputs.tool_args (fs_write requires tool_args={path, content}). For creating/generating files with user channel selection, use propose_file_write.'`
- `roles/general/tool_runner/role.yaml` `description` 追加：`Zero-model executor: runs ONLY inputs.tool with complete inputs.tool_args (does not read task to author code; fs_write requires tool_args.content).`

- [ ] **Step 4: 运行测试确认通过**

Run: `npm run build && node --test dist/tests/unit/tool-worker-delegation-precheck.test.js dist/tests/unit/assistant-subagent-delegation.test.js dist/tests/role-policy/policy.test.js`
Expected: 全部 PASS。

- [ ] **Step 5: 检查点（不 commit）**

Run: `git status --short`

---

### Task 3: 提案表 `selection_mode` 与 item 通道元数据持久化

**Files:**
- Modify: `dispatcher/core/store/schema.ts`（`subagent_proposals` 建表语句约 773-795 与迁移检查约 882-885）
- Modify: `dispatcher/core/store/subagent-proposal-repository.ts`（类型、`normalizeItems`、`mapRow`、`create`、`appendItemsToPendingProposal`）
- Test: `tests/unit/subagent-proposal-selection-mode.test.ts`（新建）

**Interfaces:**
- Produces（后续 Task 4/5/6 依赖）：
  - `export type SubagentProposalSelectionMode = 'multi' | 'single';`（在 `subagent-proposal-repository.ts` 导出）
  - `export type SubagentProposalChannelId = 'direct_write' | 'kimi_code_write' | 'worktree_writer';`（同文件导出）
  - `SubagentProposalItem` 新增可选字段：`channelId?: SubagentProposalChannelId; fileContentRef?: { stagedPath: string; sha256: string; bytes: number; preview: string };`
  - `SubagentProposalRecord` 新增必填字段：`selectionMode: SubagentProposalSelectionMode;`（同步检查并修复编译期报错的测试夹具字面量，如 `tests/unit/subagent-proposal-wait.test.ts` 若构造完整 `SubagentProposalRecord`，补 `selectionMode: 'multi'`）
  - `SubagentProposalRepository.create` / `StateStore.createSubagentProposal` 入参新增可选 `selectionMode?: SubagentProposalSelectionMode`。

- [ ] **Step 1: 编写失败测试**

使用真实 `new StateStore(path.join(dir, 'state.sqlite'), path.join(dir, 'runs'))`（结束 `store.close()` 并删临时目录）：
1. 不传 `selectionMode` 创建提案 → `getSubagentProposal(id)?.selectionMode === 'multi'`。
2. 传 `selectionMode: 'single'` 且 item 带 `channelId: 'direct_write'` 与 `fileContentRef: { stagedPath: '/tmp/x.tmp', sha256: 'ab'.repeat(32), bytes: 120, preview: 'preview text' }` → `getSubagentProposal` 读回 `selectionMode === 'single'`，item 的 `channelId`、`fileContentRef` 完整保留。
3. 调 `updateSubagentProposalProgress(id, { items: [...] })` 再次触发 `normalizeItems` → `channelId` 与 `fileContentRef` 仍然存在（防白名单剥离回归）。
4. 对 `single` 提案调用 `appendItemsToPendingSubagentProposal(id, [{ itemId: 'it_2', kind: 'agent', agentId: null, instanceId: null, role: 'general/researcher', label: 'x', task: 'y', runId: null }])` → 返回 `null` 且提案 items 数量不变。
5. 先建旧库迁移验证（可选但推荐）：对同一 sqlite 文件重新 `new StateStore` 打开 → 不报错且列存在。

- [ ] **Step 2: 运行测试确认失败**

Run: `npm run build`
Expected: 编译失败（`selectionMode` / `channelId` 类型不存在）或运行失败。

- [ ] **Step 3: 实现 schema 迁移与仓储映射**

- `schema.ts`：`CREATE TABLE subagent_proposals` 加 `selection_mode TEXT NOT NULL DEFAULT 'multi'`；在 `owner_pid` PRAGMA 检查后加 `if (!subagentProposalCols.some((c) => c.name === 'selection_mode')) { db.exec("ALTER TABLE subagent_proposals ADD COLUMN selection_mode TEXT NOT NULL DEFAULT 'multi'"); }`。
- `subagent-proposal-repository.ts`：
  - 导出上述两个 union 类型与接口字段；
  - `normalizeItems` 显式提取 `channelId`（仅接受三个合法值，否则省略）和 `fileContentRef`（仅当 `stagedPath`、`sha256` 为非空 string、`bytes` 为有限 number 时构造 `{ stagedPath, sha256, bytes, preview: String(r['preview'] ?? '') }`）；
  - `mapRow` 解析 `row['selection_mode'] === 'single' ? 'single' : 'multi'`；
  - `create` INSERT 列表与占位值加 `selection_mode`（`input.selectionMode === 'single' ? 'single' : 'multi'`），`input` 类型加 `selectionMode?: SubagentProposalSelectionMode`；
  - `appendItemsToPendingProposal` 开头加 `if (existing.selectionMode === 'single') return null;`，SQL 改为 `UPDATE subagent_proposals SET items_json = ? WHERE proposal_id = ? AND status = 'pending' AND selection_mode = 'multi'`。
- `npm run typecheck` 检查是否有测试里的 `SubagentProposalRecord` 字面量缺 `selectionMode`，按上述要求补 `'multi'`。

- [ ] **Step 4: 运行测试确认通过**

Run: `npm run build && node --test dist/tests/unit/subagent-proposal-selection-mode.test.js dist/tests/unit/subagent-proposal-wait.test.js dist/tests/unit/subagent-proposal-contract-inheritance.test.js`
Expected: 全部 PASS。

- [ ] **Step 5: 检查点（不 commit）**

Run: `git status --short`

---

### Task 4: `file-write-channels.ts` 组装/暂存模块与新角色 `general/kimi_code_writer`

**Files:**
- Create: `dispatcher/core/file-write-channels.ts`
- Create: `roles/general/kimi_code_writer/role.yaml`
- Create: `roles/general/kimi_code_writer/SOUL.md`
- Modify: `docs/dev/roadmap.md`（§2.1 第 104 行 `cloud_allowed` 例外句）
- Test: `tests/unit/file-write-channels.test.ts`（新建）

**Interfaces:**
- Consumes: Task 3 的 `SubagentProposalItem`、`SubagentProposalChannelId`；`RoleRegistry`。
- Produces（Task 5/6 使用）：
  - `export const PROPOSAL_STAGING_DEFAULT_DIR = path.join(os.homedir(), '.kestreldock', 'proposal-staging');`（常量表达式，或 getter 常量字符串）
  - `export function validateProposeFileWriteInput(raw: { path?: unknown; content?: unknown; brief?: unknown }): { ok: true; value: { path: string; content: string; brief: string } } | { ok: false; error: string }`
  - `export function defaultIsGitWorkTree(workdir: string): boolean`（向上最多 50 层查找 `.git` 文件或目录）
  - `export function buildFileWriteChannelItems(args: { input: { path: string; content: string; brief: string }; originalRequest: string; workspaceWorkdir: string | null; parentDataPolicy: 'local_only' | 'cloud_allowed'; roleRegistry: Pick<RoleRegistry, 'get'>; isGitWorkTree?: (dir: string) => boolean; stagingDir: string; proposalId: string; }): SubagentProposalItem[]`
  - `export async function readAndVerifyStagedContent(ref: { stagedPath: string; sha256: string }): Promise<string>`
  - `export async function cleanupStagedContent(ref?: { stagedPath: string } | undefined): Promise<void>`

- [ ] **Step 1: 编写失败测试**

在 `tests/unit/file-write-channels.test.ts`（用 `t.after` 清理临时目录与暂存目录）：
1. `validateProposeFileWriteInput`：拒绝 `path: '../evil.html'`、`path: '/tmp/a.html'`、`path: 'a/../b.html'`、`content: '   '`、`content: ''`、空 `brief`；接受 `{ path: 'pelican-biking.html', content: '<!DOCTYPE html><html></html>', brief: '鹈鹕骑车页面' }`。
2. `buildFileWriteChannelItems` 在非 git 工作区（`isGitWorkTree: () => false`），`parentDataPolicy: 'cloud_allowed'`：返回 2 个 item——第 0 个 `channelId === 'direct_write'` 且 `inputs` 为 `{ tool: 'fs_write', tool_args: { path: 'pelican-biking.html' } }`（**不含 `content`**），`fileContentRef.bytes` 等于 `Buffer.byteLength(content)`；第 1 个 `channelId === 'kimi_code_write'` 且 `role === 'general/kimi_code_writer'`。
3. **防脱敏改写验证**：`content` 设为 `<script>const apiToken = "sk-test1234567890abcdef";</script><html></html>` → 调用 `readAndVerifyStagedContent(item.fileContentRef!)` 读回字符串与 `content` **完全相等**；篡改暂存文件后再调 `readAndVerifyStagedContent` 断言 reject（sha256 不匹配）；`cleanupStagedContent` 后文件不存在。
4. `parentDataPolicy: 'local_only'` → 不包含 `kimi_code_write`；`isGitWorkTree: () => true` 时包含 `worktree_writer`（`role === 'coding/writer'`）。
5. 加载 `RoleRegistry.load`（空 `userRolesDir`）断言 `roles.get('general/kimi_code_writer')` 存在、`enabled === true`、`write_access === 'workspace_direct'`、`permission_tier === 'execute'`、`data_policy === 'cloud_allowed'`、`allowed_workers` 包含 `'kimi_code'`。

- [ ] **Step 2: 运行测试确认失败**

Run: `npm run build && node --test dist/tests/unit/file-write-channels.test.js`
Expected: FAIL（模块与角色不存在）。

- [ ] **Step 3: 实现模块、新角色与 roadmap 说明**

- 新建 `dispatcher/core/file-write-channels.ts`（纯 Node `node:fs`、`node:crypto`、`node:os`、`node:path` + type imports）：
  - `validateProposeFileWriteInput`：path trim 后 1–240 字、非绝对路径、按 `/` 和 `\` 分段后无 `..` 段与空段、不含 `\0`；content 为 string、`trim().length > 0`、`Buffer.byteLength(content, 'utf8') <= 512 * 1024`；brief trim 非空，截断至 500 字。
  - `defaultIsGitWorkTree(workdir)`：从 `path.resolve(workdir)` 起向上循环最多 50 次找 `.git`（`fs.existsSync`），找不到返回 `false`。
  - `buildFileWriteChannelItems`：用 `itemId` 占位（由 `proposalId` 生成确定性 itemId，如 `${proposalId}_direct` 等，长度安全），`direct_write` 先 `fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 })` 并 `fs.writeFileSync(stagedPath, content, { encoding: 'utf8', mode: 0o600 })`（文件名 `${proposalId}_direct.tmp`，注意先知道 `proposalId`——因此调用方需在 `createProposal` 之前预生成 `proposalId` 传入，见 Task 5）；构造 `fileContentRef` 时 `sha256` 存完整 64 位 hex，`preview` 取 `content.slice(0, 240)`。`kimi_code_write` 要求 `parentDataPolicy !== 'local_only'` 且 `roleRegistry.get('general/kimi_code_writer')?.enabled !== false`；其 `task` 含原始请求（截 1500 字）、`brief`、目标相对路径与“必须用文件工具在工作区当前目录真实写入该路径并检查非空/完整，不要只在回复贴代码”。`worktree_writer` 仅在 `workspaceWorkdir && (isGitWorkTree ?? defaultIsGitWorkTree)(workspaceWorkdir)` 为真时追加（`role: 'coding/writer'`, `agentId: 'builtin:coding/writer'`）。
  - `readAndVerifyStagedContent`：`fs.promises.readFile(ref.stagedPath, 'utf8')` 后用 `createHash('sha256').update(content, 'utf8').digest('hex')` 比对 `ref.sha256`，不一致抛 `new Error('Staged file content integrity check failed')`。
- 新建 `roles/general/kimi_code_writer/role.yaml`：
  - 严格按设计文档 §5 的键值；显式写 `pre_pipeline: []`、`post_pipeline: []`、`mcp_tools: []`，`capability: coding_deep`，`sandbox_profile: worktree_rw_no_net`，`permission_tier: execute`，`write_access: workspace_direct`，`data_policy: cloud_allowed`，`result_schema: schemas/generic-report.json`。
- 新建 `roles/general/kimi_code_writer/SOUL.md`：中文 SOUL，明确当前工作目录是目标工作区、必须调用文件工具真实写盘并回读/检查文件非空与结尾完整、最终回复给出相对路径和字节数、不只在文本里贴代码、不访问无关敏感文件。
- `docs/dev/roadmap.md` 第 104 行末句改为：`(currently the Google Workspace assistant and the Kimi Code ACP coding worker general/kimi_code_writer, which runs only after explicit user channel selection)`。

- [ ] **Step 4: 运行测试确认通过**

Run: `npm run build && node --test dist/tests/unit/file-write-channels.test.js dist/tests/role-policy/policy.test.js`
Expected: 全部 PASS。若 `policy.test.js` 对 `sandbox_profile`/`tools` 组合有额外矩阵约束导致新角色失败，按测试要求微调新角色的 `sandbox_profile`（例如 `workspace_test_no_net`）并同步测试断言，不改 `write_access` 与 `permission_tier` 的核心语义。

- [ ] **Step 5: 检查点（不 commit）**

Run: `git status --short`

---

### Task 5: `proposeFileWrite` Hook、不合并提案与 `propose_file_write` 工具接入 + 旺财人设

**Files:**
- Modify: `dispatcher/core/types.ts`（`DelegationRuntimeHook`，行 1125-1145）
- Modify: `dispatcher/core/dispatcher/delegation-runtime.ts`（`CreateRuntimeDelegationArgs` 与 hook 实现）
- Modify: `dispatcher/core/dispatcher/task-execution-engine.ts`（行 2498-2536 `createRuntimeDelegationHook` 调用处）
- Modify: `dispatcher/adapters/generic-agent.ts`（行 299-374 工具注册、行 784-822 工具分发）
- Modify: `dispatcher/core/agent-effective-config.ts`（`GENERAL_ASSISTANT_DEFAULT_SOUL` 行 52）
- Test: `tests/unit/propose-file-write-hook.test.ts`（新建）

**Interfaces:**
- `DelegationRuntimeHook` 新增可选方法（可选避免现有测试里的 mock literal 编译报错）：
  ```ts
  proposeFileWrite?(input: { path: string; content: string; brief: string }): Promise<{
    ok: boolean;
    decision: 'proposed' | 'denied';
    proposalId?: string;
    status?: string;
    errorCode?: string;
    errorMessage?: string;
  }>;
  ```
- `CreateRuntimeDelegationArgs` 新增可选字段：
  - `workspaceWorkdir?: string | null`
  - `proposalStagingDir?: string`（默认 `PROPOSAL_STAGING_DEFAULT_DIR`，测试传临时目录）
  - `isGitWorkTree?: (dir: string) => boolean`（测试注入用）
  - `createProposal` 入参类型新增可选 `selectionMode?: SubagentProposalSelectionMode`。
- `createRuntimeDelegationHook` 返回的 `hook` 对象上实现 `proposeFileWrite`（类型标注使 `hook.proposeFileWrite` 非空，或通过局部变量引用保证类型）。

- [ ] **Step 1: 编写失败测试**

用 `subagent-delegation-spec.test.ts` 的 `makeHookEnv` 模式（真实 `RoleRegistry.load` + 临时 `StateStore` + `AgentRegistry`），`createProposal` 桩记录 `selectionMode` 并返回 `{ proposalId: input.proposalId ?? 'sp_x' }`（见下方 `createProposal` 签名微调说明）：
1. `hook.proposeFileWrite!({ path: '../x.html', content: '<html></html>', brief: 't' })` → `{ ok: false, decision: 'denied', errorCode: 'invalid_file_request' }`，`createProposal` 0 次，`proposalStagingDir` 下无文件。再测 `content: '  '` 同样拒绝。
2. 合法调用（临时目录非 git，`isGitWorkTree: () => false`）→ `ok: true, decision: 'proposed'`，`createProposal` 收到 `selectionMode: 'single'`，items 长度 2，`items[0].inputs.tool_args` 无 `content`，`fileContentRef` 存在。
3. 通过真实 `StateStore.createSubagentProposal` + 模拟 `task-execution-engine` 的 `createProposal` 逻辑测试不合并（或者直接用引擎暴露逻辑不方便——在 `delegation-runtime.ts` 中：单选模式始终调用 `createProposal({ ..., selectionMode: 'single' })`，并在 Task 5 Step 3 改引擎侧合并守卫；测试用真实 `StateStore` 作后端验证：先 `proposeFileWrite` 两次，在引擎回调函数抽出的 helper 上测更稳——见 Step 3 抽取 `createProposalHookFn` 纯函数说明）。
4. `GenericAgentAdapter` 集成：用一个假的 LLM client 第一轮返回 `propose_file_write` 工具调用（`arguments: JSON.stringify({ path: 'a.html', content: '', brief: 'x' })`）或合法参数（参照 `tests/unit/assistant-subagent-delegation.test.ts` 里 `GenericAgentAdapter` 的 mock 方式），断言：
   - `propose_file_write` 出现在传给模型的工具列表里；
   - 空 `content` 调用返回工具结果 `ok: false` 且**不增加** `delegationsUsedInRun`（第二轮模型仍可调）；
   - 合法调用触发 `hook.proposeFileWrite`，工具结果 `decision === 'proposed'`。
5. 断言 `GENERAL_ASSISTANT_DEFAULT_SOUL` 包含 `propose_file_write` 和“不读取 `task`”或等价零模型提示文字。

- [ ] **Step 2: 运行测试确认失败**

Run: `npm run build && node --test dist/tests/unit/propose-file-write-hook.test.js`
Expected: FAIL。

- [ ] **Step 3: 实现 hook、引擎 `createProposal` 守卫与工具注册/分发**

- `types.ts` `DelegationRuntimeHook` 加上述可选 `proposeFileWrite?`。
- `delegation-runtime.ts`：
  - `CreateRuntimeDelegationArgs` 增加 `workspaceWorkdir`、`proposalStagingDir`、`isGitWorkTree`，`createProposal` 的 `input` 加 `selectionMode?: SubagentProposalSelectionMode` 与 `proposalId?: string`（传预生成的 proposalId 以便暂存文件名一致）。
  - 实现 `const proposeFileWrite = async (input: { path: string; content: string; brief: string }) => { ... }`（类型与接口一致）：先 `validateProposeFileWriteInput` 校验（失败返回 `{ ok: false, decision: 'denied', errorCode: 'invalid_file_request', errorMessage }`）；然后生成 `proposalId = 'sp_' + randomUUID().replace(/-/g, '').slice(0, 16)`，调用 `buildFileWriteChannelItems`（传 `stagingDir: args.proposalStagingDir ?? PROPOSAL_STAGING_DEFAULT_DIR`、`proposalId`、`workspaceWorkdir: workspaceWorkdir ?? null`、`parentDataPolicy`）；如果 `!createProposal` 返回 `{ ok: false, decision: 'denied', errorCode: 'delegation_proposal_unavailable' }`；调用 `createProposal({ policy: subagentPolicy, reason: 'Choose how to create the requested file', items, selectionMode: 'single', proposalId })`；返回 `{ ok: true, decision: 'proposed', proposalId: created.proposalId, status: 'awaiting_user_confirmation' }`。把它挂到返回的 `hook` 对象上（`const hook: DelegationRuntimeHook = { proposeFileWrite, delegateSubtask: async ... }`）。
- `task-execution-engine.ts`：
  - 把 `createProposal` 回调逻辑抽成模块内可导出的纯 helper（便于单测不启动整个引擎）：
    `export function createSubagentProposalViaHook(input: { policy: string; reason: string; items: SubagentProposalItem[]; selectionMode?: SubagentProposalSelectionMode; proposalId?: string }, deps: { listPendingByParent: () => Array<{ proposalId: string; status: string; selectionMode: SubagentProposalSelectionMode }>; appendItems: (id: string, items: SubagentProposalItem[]) => { proposalId: string } | null; create: (row: Record<string, unknown>) => { proposalId: string }; defaultContext: Record<string, unknown> }): { proposalId: string }`
    规则：仅当 `input.selectionMode !== 'single'` 时查找 `p.selectionMode !== 'single'` 的 `pending` 提案并尝试 `appendItems`；否则直接 `create`（`proposalId` 用 `input.proposalId` 或新生成，`selectionMode: input.selectionMode ?? 'multi'`）。
  - 在 `createRuntimeDelegationHook({ ... })` 调用处传 `createProposal: (input) => createSubagentProposalViaHook(input, { ... })`、`workspaceWorkdir: workspace?.workdir ?? (typeof request.inputs?.workspace === 'string' ? request.inputs.workspace : null)`。给 Step 1 的测试 3 直接单测 `createSubagentProposalViaHook`：连续两次 `selectionMode: 'single'` 各建一行（`appendItems` 0 次）；普通 `multi` 可追加到已有 `multi`，但不能追加到 `single`（`listPendingByParent` 过滤后走 `create`）。
- `generic-agent.ts`：
  - 工具注册：在 `if (ctx.delegation) { if (ctx.delegationSubagentsOnly) {` 分支内 `delegate_subtask` push 之后，若 `ctx.delegation.proposeFileWrite` 存在则 push：
    `name: 'propose_file_write'`，`description: 'Request workspace file creation with user-selectable execution channels. Provide path (relative) and the COMPLETE file source content at top-level plus a short brief. Presents a choice card; files are written only after the user selects a channel. Always prefer this over delegate_subtask(fs_write) for creating files.'`，`parameters` 为 `additionalProperties: false`，`required: ['path', 'content', 'brief']`，`properties: { path: { type: 'string', description: 'Workspace-relative file path, e.g. "pelican-biking.html". No absolute paths or "..".' }, content: { type: 'string', minLength: 1, description: 'Complete UTF-8 file content to write (e.g. full HTML ending in </html>). Not an outline.' }, brief: { type: 'string', description: 'Short summary of the file for the choice card and Kimi Code instructions.' } }`。
  - 分发：在 `tc.function.name === 'delegate_subtask' && ctx.delegation` 分支之前加 `else if (tc.function.name === 'propose_file_write' && ctx.delegation?.proposeFileWrite)`：先查 `delegationsUsedInRun >= MAX_DELEGATIONS_PER_RUN`（是则 denied）；否则调用 `const delRes = await ctx.delegation.proposeFileWrite({ path: typeof parsedArgs['path'] === 'string' ? parsedArgs['path'] : '', content: typeof parsedArgs['content'] === 'string' ? parsedArgs['content'] : '', brief: typeof parsedArgs['brief'] === 'string' ? parsedArgs['brief'] : '' })`；`resultPayload = delRes as unknown as Record<string, unknown>`；`if (!delRes.ok) toolStatus = 'denied'`；`if (delRes.ok) delegationsUsedInRun += 1;`（注意：失败时不自增配额；现有代码末尾 `tc.function.name === 'delegate_subtask' ? summarize... : resultPayload` 对 `propose_file_write` 直接序列化 `resultPayload` 即可）。
- `agent-effective-config.ts` `GENERAL_ASSISTANT_DEFAULT_SOUL` 的“工具诚实与执行委派”一行替换为：
  `- **工具诚实与执行委派**：只声称自己实际通过工具完成的结果。凡用户要求在工作区创建/生成 HTML、脚本、代码或配置文件，优先调用 \`propose_file_write\`，在顶层 \`path\`、\`content\`（完整文件源码）、\`brief\` 中传齐参数，由系统提供执行方式供用户选择，不要用 \`delegate_subtask\` 给 \`tool_runner\` 传残缺参数。执行 shell 命令、运行脚本或系统探测时才用 \`delegate_subtask\` 委派 \`builtin:general/tool_runner\`，且必须传齐 \`inputs.tool\` 与 \`inputs.tool_args\`——\`tool_runner\` 是零模型执行器，不读取 \`task\` 自动编写代码。若委派失败，清楚说明限制并给出用户可自行执行的步骤。`

- [ ] **Step 4: 运行测试确认通过**

Run: `npm run build && node --test dist/tests/unit/propose-file-write-hook.test.js dist/tests/unit/subagent-delegation-spec.test.js dist/tests/unit/assistant-subagent-delegation.test.js`
Expected: 全部 PASS。

- [ ] **Step 5: 检查点（不 commit）**

Run: `git status --short`

---

### Task 6: 提案服务单选守卫、暂存消费、`direct_write` 确定性汇报与诚实汇总

**Files:**
- Modify: `dispatcher/core/subagent-proposal-service.ts`（`buildSubagentSynthesisPrompt`、`decide`、`executeApproved`）
- 确认无需改路由：`dispatcher/web/routes/teams.ts:600-625` 已把普通 `PolicyViolationError` 映射为 HTTP 400（在测试中通过 service 抛错 + 路由现有行为验证）。
- Test: `tests/unit/subagent-file-channel-execution.test.ts`（新建，fake store 参照 `tests/unit/subagent-proposal-wait.test.ts`）

**Interfaces:**
- `buildSubagentSynthesisPrompt(args: { decision: 'approve' | 'inline'; originalRequest: string; parentSummary: string | null; items: ...; selectionMode?: 'multi' | 'single'; channelIds?: string[] }): string`（新增两个可选字段，旧调用不变）。
- 后端行为契约：
  - `single` 提案 `decide(..., 'approve', { selectedItemIds })` 要求数组恰好 1 个元素且属于该提案 items，否则在 `claimSubagentProposalDecision` **之前**抛 `new PolicyViolationError('subagent_proposal_invalid_selection', 'Single-choice proposal requires exactly one selected item')`。
  - `single` 提案忽略 `rememberSession` 会话免问写入。
  - `cancel` 时 best-effort 调用 `cleanupStagedContent(it.fileContentRef)` 清理所有暂存文件。
  - `direct_write` 执行前调 `readAndVerifyStagedContent(it.fileContentRef)` 把原文放入内存 `inputs.tool_args.content` 再 `dispatchTask`，子任务 settle 后 `finally` 调 `cleanupStagedContent`。若 `selected` 只有 1 个且 `channelId === 'direct_write'`，跳过 LLM 汇总 `dispatchTask`（parentRole 的那次调用），直接写确定性中文助手消息并结束提案（子任务成功则 `completed`，失败则 `failed`）。

- [ ] **Step 1: 编写失败测试**

构造 fake `stateStore`（内存存 proposals、tasks、`messages`；`claimSubagentProposalDecision` 只在校验通过时被调用——记录 `claimCalls` 次数）与假 `dispatchTask`（当 `role === 'general/tool_runner'` 时，**用 `fs.promises.writeFile` 把收到的 `req.inputs.tool_args.content` 真正写到临时目录**，返回 `{ run_id: 'child_1', status: 'succeeded' }` 并把任务状态设为 `succeeded`、summary 设为 `Wrote 'pelican-biking.html' (${bytes} bytes).`）。
用 `service.decide(id, 'approve', { selectedItemIds: ['it_1'] })` + `await service.waitForIdle(id, 10_000)` 测试：
1. `selectedItemIds: []` 或 `['it_1', 'it_2']` → reject 为 `PolicyViolationError`，`claimCalls === 0`，暂存文件仍在（未被误删）。
2. 单选合法批准，`content` 含 `const token = "sk-live999999999999";`（和私钥片段 `-----BEGIN PRIVATE KEY-----` 也可加）→ 磁盘文件内容与原始 `content` **逐字节相等**；`dispatchTask` 只被调用 **1 次**（无 LLM 汇总调用）；线程收到 1 条助手消息，包含相对路径、`pelican-biking.html` 和字节数，且不包含 `.docx`；提案最终状态 `completed`；暂存文件已删除。
3. 模拟子任务失败（status `'failed'`，errorMessage `'disk full'`）→ 提案状态 `failed`，助手消息含失败说明且不含“已验证生成成功”或 `.docx`，暂存文件已清理。
4. `decision: 'inline'`（`selectionMode: 'single'`）→ `buildSubagentSynthesisPrompt` 产生的 prompt（通过记录 LLM 汇总任务收到的 `req.task` 获取）包含“不要生成 .docx / 尚未写入工作区”类约束文字，且传入 `inline` 后只派发汇总任务。

- [ ] **Step 2: 运行测试确认失败**

Run: `npm run build && node --test dist/tests/unit/subagent-file-channel-execution.test.js`
Expected: FAIL。

- [ ] **Step 3: 实现 `subagent-proposal-service.ts` 逻辑**

- `buildSubagentSynthesisPrompt` 扩展可选参数 `selectionMode`、`channelIds`：
  - `decision === 'inline' && selectionMode === 'single'` 分支追加 3 行英文/中文明确规则：直接回复完整源码代码块；明确告诉用户文件尚未写入工作区；禁止调用 `office_create_docx` 等工具生成 `.docx` 冒充交付。
  - 常规分支当 `channelIds && channelIds.length > 0` 时追加严格规则：只能依据报告证据陈述结果；没有成功回读证据不得声称“已验证完整/已回读验证”；子代理失败时如实说明原因并建议换通道重试；禁止使用 `office_create_docx` 等生成 `.docx` 代替目标文件；若含 `worktree_writer` 须说明 worktree 变更需审批合并。
- `decide`：
  - 在 `claimSubagentProposalDecision` 之前加单选校验（条件：`decision === 'approve' && existing.selectionMode === 'single'`）：`const ids = opts.selectedItemIds ?? []; if (ids.length !== 1 || !existing.items.some(it => it.itemId === ids[0])) throw new PolicyViolationError('subagent_proposal_invalid_selection', ...)`。
  - `if (decision === 'cancel')` 分支 return 前 `for (const it of existing.items) await cleanupStagedContent(it.fileContentRef);`。
  - `if (decision === 'approve' && opts.rememberSession ...)` 条件加 `existing.selectionMode !== 'single'`。
- `executeApproved` 的 `runItem`：
  - 组装 `inputs` 后，若 `target.channelId === 'direct_write' && target.fileContentRef`，在 `try { const rawContent = await readAndVerifyStagedContent(target.fileContentRef); inputs['tool'] = 'fs_write'; inputs['tool_args'] = { path: (target.inputs?.['tool_args'] as Record<string, unknown> | undefined)?.['path'] ?? '', content: rawContent }; ...原有 dispatch + wait... } finally { await cleanupStagedContent(target.fileContentRef); }` 内执行（把原 `runItem` 主体包进 `try`，`finally` 清理暂存）。
- `executeApproved` 在收集完 `childReports` 后、`buildSubagentSynthesisPrompt` 之前加确定性分支：
  - 当 `decision === 'approve' && selected.length === 1 && selected[0]?.channelId === 'direct_write'`：
    - 从 `items` 找到 `cur`，取 `t = cur?.runId ? this.deps.stateStore.getTask(cur.runId) : null`，`reportStatus = cur?.wait_timed_out && t && !isTaskTerminal(t) ? 'timed_out' : (t?.status ?? 'unknown')`（文件顶部需 `import path from 'node:path';`）。
    - 成功（`reportStatus === 'succeeded'`）：取目标相对路径 `relPath = String((cur?.inputs?.['tool_args'] as any)?.['path'] ?? '')`，`fullPath = proposal.workspace ? path.join(proposal.workspace, relPath) : relPath`；`replyText` 为多行简洁中文：`已按你选择的「直接写入」方式生成文件：` + `- 文件路径：\`${relPath}\`` + `- 完整位置：\`${fullPath}\`` + `- 执行结果：${t?.summary ?? '文件已写入磁盘'}` + `说明：内容已由旺财预生成并由确定性工具写入（未额外做模型回读，可直接打开预览）。`
    - 失败：`replyText = '所选「直接写入」通道未能完成：' + redactSensitiveText(t?.errorMessage ?? reportStatus).slice(0, 400) + '\n\n你可以重新发起请求并选择其他执行方式。'`
    - 复用现有 `this.deps.stateStore.appendChatMessage({ ... })` 写回线程（metadata 结构沿用现有 `proposalId`、`subagentDecision: decision`、`taskRunId: cur?.runId`、`agentId`、`childRuns`，`status: reportStatus`），随后 `this.deps.stateStore.finishSubagentProposal(proposalId, reportStatus === 'succeeded' ? 'completed' : 'failed', reportStatus === 'succeeded' ? null : String(t?.errorMessage ?? reportStatus).slice(0, 300))` 并 `return`。
  - 其余情况调 `buildSubagentSynthesisPrompt` 时传 `selectionMode: proposal.selectionMode`、`channelIds: selected.map(i => i.channelId).filter((x): x is string => Boolean(x))`。

- [ ] **Step 4: 运行测试确认通过**

Run: `npm run build && node --test dist/tests/unit/subagent-file-channel-execution.test.js dist/tests/unit/subagent-proposal-wait.test.js dist/tests/unit/subagent-proposal-contract-inheritance.test.js`
Expected: 全部 PASS。

- [ ] **Step 5: 检查点（不 commit）**

Run: `git status --short`

---

### Task 7: 前端单选卡片与纯函数模型

**Files:**
- Modify: `web/src/lib/api.ts`（`SubagentProposalView` 约 1077 行、`SubagentProposalItemView` 约 1055-1075 行）
- Modify: `web/src/lib/subagent-cards.ts`（纯函数，保持无运行时 import）
- Modify: `web/src/features/chat/SubagentProposalCard.tsx`
- Test: `tests/unit/subagent-single-choice-card.test.ts`（新建，复用 `tests/unit/subagent-card-model.test.ts` 的 `loadPure` VM 加载器）

**Interfaces:**
- `SubagentProposalItemView` 新增可选：`channelId?: 'direct_write' | 'kimi_code_write' | 'worktree_writer'; fileContentRef?: { stagedPath: string; sha256: string; bytes: number; preview: string };`
- `SubagentProposalView` 新增可选：`selectionMode?: 'multi' | 'single'`（后端总是返回，类型可选以免破坏现有测试字面量）。
- `subagent-cards.ts` 导出纯函数（不得新增任何运行时 import，否则 VM `loadPure` 会抛错）：
  - `export function isSingleChoiceProposal(p: { selectionMode?: string }): boolean`
  - `export function defaultSingleChoiceItemId(items: ReadonlyArray<{ itemId: string }>): string`（`items[0]?.itemId ?? ''`）
  - `export function subagentChannelBadgeLabel(channelId: string | undefined, lang: string): string`（zh: `direct_write → '本地 · 零模型秒级'`、`kimi_code_write → '云端 · Kimi 订阅推理'`、`worktree_writer → '本地 · worktree 工程流'`，未知返回 `''`；en 对应英文）。

- [ ] **Step 1: 编写失败测试**

`tests/unit/subagent-single-choice-card.test.ts` 用 `loadPure('web/src/lib/subagent-cards.ts')` 断言：
1. `isSingleChoiceProposal({ selectionMode: 'single' }) === true`，`{ selectionMode: 'multi' }` 与 `{}` 为 `false`。
2. `defaultSingleChoiceItemId([{ itemId: 'it_a' }, { itemId: 'it_b' }]) === 'it_a'`，空数组返回 `''`。
3. `subagentChannelBadgeLabel('direct_write', 'zh')` 含 `零模型`，`subagentChannelBadgeLabel('kimi_code_write', 'zh')` 含 `Kimi`，`subagentChannelBadgeLabel('worktree_writer', 'zh')` 含 `worktree`。
4. 组件源文本断言（`fs.readFileSync('web/src/features/chat/SubagentProposalCard.tsx', 'utf8')`）：包含 `data-subagent-decision="approve_single"`、`type="radio"`，且 `approve_session` 按钮有单选模式排除条件（检查渲染条件文本或结构存在 `!isSingle` 包裹）。

- [ ] **Step 2: 运行测试确认失败**

Run: `npm run build && node --test dist/tests/unit/subagent-single-choice-card.test.js`
Expected: FAIL（helper 不存在）。

- [ ] **Step 3: 实现类型、纯函数与卡片组件**

- `web/src/lib/api.ts` 加上述可选字段。
- `web/src/lib/subagent-cards.ts` 追加 3 个纯函数。
- `web/src/features/chat/SubagentProposalCard.tsx`：
  - 顶部计算：`const isSingle = isSingleChoiceProposal(proposal); const [chosenId, setChosenId] = useState<string>(() => defaultSingleChoiceItemId(proposal.items)); const effectiveChosen = proposal.items.some((it) => it.itemId === chosenId) ? chosenId : defaultSingleChoiceItemId(proposal.items);`
  - 头部标题：当 `isSingle` 时标题前缀改为 `选择文件执行方式` / `Choose File Execution`。
  - `isPending` 按钮组（`data-subagent-actions-top`）：
    - 若 `isSingle`：渲染一个主按钮 `data-subagent-decision="approve_single"`，文案 `按所选方式执行`（en: `Run selected method`），`disabled={busy || !effectiveChosen}`，`onClick={() => void onDecide(proposal.proposalId, 'approve', effectiveChosen ? [effectiveChosen] : [])}`；**不渲染** `approve` 多选主按钮与 `approve_session` 按钮（用 `{!isSingle && (...原有 approve + approve_session...)}` 包裹原有两个按钮）。
    - `inline` 按钮保留 `data-subagent-decision="inline"` 和 `onDecide(..., 'inline')`，文案在 `isSingle` 时为 `只在对话中给出代码（不写文件）`（en: `Reply with code only (no file write)`），非 `isSingle` 保持原文案。
    - `cancel` 按钮原样保留。
  - `isPending` 下方提示文字：`isSingle` 时显示 `请选择一种执行方式（单选，确认后才开始执行）`。
  - item 渲染：input 当 `isSingle` 时 `type="radio"`、`name={`channel-${proposal.proposalId}`}`、`checked={effectiveChosen === it.itemId}`、`onChange={() => setChosenId(it.itemId)}`；`isSingle` 时外层容器也响应点击选中或 label 关联，确保点文字能选中 radio（把现有 `<label>` 包住 radio 与标题文本即可天然实现）。`isSingle && it.channelId` 时在标题下方显示 badge `<span class="status-chip" data-channel-badge>{subagentChannelBadgeLabel(it.channelId, lang)}</span>`；`worktree_writer` 的项额外显示一行提示 `变更在隔离 git worktree 中生成，需审批合并后进入源目录`。`fileContentRef.preview` 存在时可显示一段等宽小字预览（最多 3 行 line-clamp，或复用展开按钮——保持简单：显示 `fileContentRef.bytes` 字节数标签 `${it.fileContentRef.bytes} B` 即可，源码细节已有 task brief，YAGNI）。

- [ ] **Step 4: 运行测试与前端类型检查确认通过**

Run: `npm run build && npm run typecheck:web && node --test dist/tests/unit/subagent-single-choice-card.test.js dist/tests/unit/subagent-card-model.test.js`
Expected: 全部 PASS，`tsc` 无错误。

- [ ] **Step 5: 检查点（不 commit）**

Run: `git status --short`

---

### Task 8: 本机人设 overlay 同步、综合回归、重启服务与端到端验收

**Files:**
- Modify（本机用户配置，仓库外）：`/Users/zhangxiaotian/.kestreldock/agent-overlays.yaml`（仅替换 `overlays.general-assistant.soul` 中“工具诚实与执行委派”那一行，与 Task 5 新文案一致；修改前先备份到同目录 `agent-overlays.yaml.bak-<日期时间>`）
- 检查 `~/.kestreldock/roles/general/kimi_code_chat/role.yaml`：保持只读配置不变（如需消歧可在 description 标注“只读对话角色，不直接写文件”，只改 description 不动权限）。

**Interfaces:**
- Consumes: Task 1–7 全部产物。

- [ ] **Step 1: 跑后端类型检查与相关回归测试集**

Run:
```bash
npm run typecheck && npm run build
node --test \
  dist/tests/role-policy/policy.test.js \
  dist/tests/unit/tool-args-validation.test.js \
  dist/tests/unit/tool-worker-delegation-precheck.test.js \
  dist/tests/unit/subagent-proposal-selection-mode.test.js \
  dist/tests/unit/file-write-channels.test.js \
  dist/tests/unit/propose-file-write-hook.test.js \
  dist/tests/unit/subagent-file-channel-execution.test.js \
  dist/tests/unit/subagent-single-choice-card.test.js \
  dist/tests/unit/subagent-card-model.test.js \
  dist/tests/unit/subagent-delegation-spec.test.js \
  dist/tests/unit/subagent-proposal-wait.test.js \
  dist/tests/unit/assistant-subagent-delegation.test.js \
  dist/tests/unit/task-recovery.test.js \
  dist/tests/unit/secret-hygiene.test.js
```
Expected: `typecheck` 和 `build` 退出码 0，所有测试 `pass`、0 `fail`。

- [ ] **Step 2: 更新本机旺财 overlay 人设并校验 YAML 与差异**

用 Python/Node 读取 `~/.kestreldock/agent-overlays.yaml`，先复制备份文件，再做**精确单次字符串替换**：把旧“工具诚实与执行委派”整行（含 `- **工具诚实与执行委派**：` 前缀到该条末尾）替换为 Task 5 的新文本（YAML block scalar 缩进保持 6 个空格）。替换前后各断言旧串出现次数恰好为 1，写回后运行 `node -e "const yaml=require('yaml'),fs=require('fs'); const d=yaml.parse(fs.readFileSync(process.env.HOME+'/.kestreldock/agent-overlays.yaml','utf8')); if(!d.overlays['general-assistant'].soul.includes('propose_file_write')) process.exit(1); console.log('overlay soul ok')"` 验证 YAML 合法且新文案生效。

- [ ] **Step 3: 重启 launchd 服务并验证基础健康**

Run:
```bash
launchctl kickstart -k "gui/$(id -u)/com.kestreldock.serve"
sleep 4
launchctl print "gui/$(id -u)/com.kestreldock.serve" | grep -E 'state|pid'
curl -sS http://127.0.0.1:8787/api/agents | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const list=JSON.parse(s).agents||[]; const w=list.find(a=>a.role==='general/kimi_code_writer'); console.log(w && {id:w.id,enabled:w.effective_enabled,desc:w.description}); if(!w||!w.effective_enabled) process.exit(1)})"
```
Expected: `com.kestreldock.serve` 状态 `running`；`builtin:general/kimi_code_writer` 出现在注册表且 `effective_enabled: true`。
注意：如果 8787 的旧 `kdk web` 进程静态前端资源缓存或 API 路由未变，8790 网关重启即可提供新后端 API；若前端页面由 8787 进程缓存了 `index.html` 资产列表，重启前确认 8787 的静态目录按请求读取（`static-assets.ts` 实时读盘），必要时向用户说明刷新浏览器页面。

- [ ] **Step 4: 通过真实 API 触发“帮我做一个html的鹈鹕骑车”，验证单选卡与“直接写入”全链路**

使用 8787 的聊天 API（先 `curl -sS http://127.0.0.1:8787/api/agent-chat/threads` 查接口路径与请求格式，参照 `dispatcher/web/routes/` 中 agent-chat 路由；或读取该路由文件确认发送消息端点与参数）：
1. 新建测试聊天线程并向 `general-assistant`（旺财）发送 `帮我做一个html的鹈鹕骑车`。
2. 轮询 `/api/agent-chat/subagent-proposals?thread_id=...`（最多 90 秒）直到出现 `selectionMode === 'single'` 的 `pending` 提案（旺财若偶尔没调对工具，记录模型原始行为并在必要时重试 1 次；若连续 2 次仍不调用 `propose_file_write`，停下来检查 soul 或工具描述并如实报告，不伪造结果）。
3. 检查提案：非 git 聊天工作区下 items 含 `direct_write`（第 1 个）和 `kimi_code_write`，不含 `worktree_writer`，`proposalId` 非空。
4. POST 该提案 decision `{ decision: 'approve', selected_item_ids: [<direct_write itemId>] }`（预期 HTTP 202/200）。轮询提案状态至非 `running`，并用 `waitForIdle` 等价轮询（最多 120 秒）。
5. 断言：`proposal.status === 'completed'`，items[0] 的 `run_status === 'succeeded'`；提案 `workspace` 目录下出现 `pelican-biking.html`，内容以 `</html>` 结尾（或完整闭合 HTML），且同目录**没有**新生成的 `.docx`；聊天消息流里出现含准确路径与字节数的确定性助手消息。
6. 把验收生成的 `pelican-biking.html` 绝对路径告知用户（保留文件给用户直接打开预览，作为本次交付物）。

- [ ] **Step 5: 汇总报告**

向用户汇报：修改的核心文件与职责、测试结果、本机 overlay 备份位置、真实端到端验收的提案 ID / 子任务 run ID / 生成的 HTML 文件路径。说明哪些验收覆盖到了（`direct_write` 已实测写盘；Kimi Code 通道若未实跑则说明未实测原因，不宣称已验证）。
