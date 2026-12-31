import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import { assertWorkspaceAllowed, PolicyViolationError, resolveRealPathOrAncestor } from './policy.js';
import {
  loadProjectVerificationSpec,
  saveProjectVerificationSpec,
  scaffoldVerificationSpecFromWorkspace,
  validateVerificationSpec,
  type ProjectVerificationSpec,
  type VerificationSpecAuditResult,
} from './project-verification.js';
import { isValidTenantId } from './tenant-scope.js';
import type { StateStore } from './state-store.js';
import type { ArtifactEntry, ProjectMode, ProjectRecord, TaskRecord } from './types.js';

const execFileAsync = promisify(execFile);

const PROJECT_ID_RE = /^[a-z][a-z0-9_-]{1,47}$/;

const ProjectEntrySchema = z.object({
  id: z.string().regex(PROJECT_ID_RE).optional(),
  title: z.string().min(1),
  description: z.string().default(''),
  mode: z.enum(['managed', 'attached']).default('managed'),
  root_path: z.string().min(1),
  node_id: z.string().min(1).default('local'),
  archived: z.boolean().default(false),
  created_at: z.string().min(1),
  last_active_at: z.string().min(1),
  tenant_id: z.string().refine(isValidTenantId).nullable().optional(),
});

const ProjectsFileSchema = z.object({
  version: z.literal(1).default(1),
  projects: z.record(z.string(), ProjectEntrySchema).default({}),
});

export function sanitizeProjectId(raw: string): string {
  let cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (!cleaned || !/^[a-z]/.test(cleaned)) {
    cleaned = `proj-${cleaned || Date.now().toString(36)}`.slice(0, 48);
  }
  if (cleaned.length < 2) {
    cleaned = `p-${cleaned}`;
  }
  return cleaned;
}

export function assertValidProjectId(id: string): string {
  const cleaned = id.trim().toLowerCase();
  if (!PROJECT_ID_RE.test(cleaned)) {
    throw new PolicyViolationError(
      'invalid_project_id',
      `Invalid project id '${id}': must match ${PROJECT_ID_RE.source}`,
    );
  }
  return cleaned;
}

function expandHome(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.resolve(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

function getDateBucket(isoTimestamp?: string | null): string {
  const raw = (isoTimestamp ?? new Date().toISOString()).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : new Date().toISOString().slice(0, 10);
}

/**
 * Manages KestrelDock's dual-mode Project Registry (`~/.kestreldock/projects.yaml`)
 * and default managed projects directory (`~/.kestreldock/projects/<id>/`).
 *
 * - Daily Sessions (`work_mode: "session"`, default): outputs & conversations live in
 *   `~/.kestreldock/outputs/` and `~/.kestreldock/conversations/`.
 * - Projects (`work_mode: "project"`): users either let KestrelDock create a managed
 *   directory under `~/.kestreldock/projects/<id>` (or a user-specified custom directory),
 *   or attach an existing local/remote workspace directory. Deliverables and project
 *   conversations are archived directly inside `<project_dir>/outputs/` and
 *   `<project_dir>/.kdk/conversations/`, alongside a shared `.kdk/PROJECT.md` context file.
 */
export class ProjectManager {
  public readonly configPath: string;
  public readonly projectsDir: string;
  public readonly localNodeId: string;

  constructor(
    configPath: string,
    projectsDir: string,
    options: { localNodeId?: string } = {},
  ) {
    this.configPath = path.resolve(configPath);
    this.projectsDir = path.resolve(projectsDir);
    this.localNodeId = options.localNodeId ?? 'local';
  }

  private loadFileSync(): Map<string, ProjectRecord> {
    const map = new Map<string, ProjectRecord>();
    if (!fs.existsSync(this.configPath)) return map;
    const raw = fs.readFileSync(this.configPath, 'utf8');
    const parsed = ProjectsFileSchema.parse(parseYaml(raw) ?? {});
    for (const [id, entry] of Object.entries(parsed.projects)) {
      const cleanId = assertValidProjectId(id);
      map.set(cleanId, {
        id: cleanId,
        title: entry.title,
        description: entry.description,
        mode: entry.mode,
        root_path: entry.root_path,
        node_id: entry.node_id,
        archived: entry.archived,
        created_at: entry.created_at,
        last_active_at: entry.last_active_at,
        ...(entry.tenant_id !== undefined ? { tenant_id: entry.tenant_id } : {}),
      });
    }
    return map;
  }

  private buildYamlText(map: Map<string, ProjectRecord>): string {
    const obj: Record<string, Omit<ProjectRecord, 'id'>> = {};
    for (const [id, rec] of Array.from(map.entries()).sort(([a], [b]) => a.localeCompare(b))) {
      obj[id] = {
        title: rec.title,
        description: rec.description,
        mode: rec.mode,
        root_path: rec.root_path,
        node_id: rec.node_id,
        archived: rec.archived,
        created_at: rec.created_at,
        last_active_at: rec.last_active_at,
        ...(rec.tenant_id ? { tenant_id: rec.tenant_id } : {}),
      };
    }
    return stringifyYaml({ version: 1, projects: obj });
  }

  private saveFileSync(map: Map<string, ProjectRecord>): void {
    fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
    const tmpPath = `${this.configPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmpPath, this.buildYamlText(map), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      fs.renameSync(tmpPath, this.configPath);
    } finally {
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* already renamed */ }
    }
  }

  private async saveFile(map: Map<string, ProjectRecord>): Promise<void> {
    // Runs synchronously so loadFileSync -> saveFile callers have zero await interleaving window.
    this.saveFileSync(map);
  }

  private updateMapSync(mutate: (map: Map<string, ProjectRecord>) => void): void {
    const fresh = this.loadFileSync();
    mutate(fresh);
    this.saveFileSync(fresh);
  }

  public isLocalProject(project: ProjectRecord): boolean {
    return (
      !project.node_id ||
      project.node_id === 'local' ||
      project.node_id === this.localNodeId
    );
  }

  private validateTenantId(tenantId?: string): void {
    if (tenantId !== undefined && !isValidTenantId(tenantId)) {
      throw new PolicyViolationError('invalid_tenant_id', 'Invalid project tenant scope');
    }
  }

  private assertTenantOwner(project: ProjectRecord, tenantId?: string): void {
    this.validateTenantId(tenantId);
    // Undefined scope is reserved for trusted platform-wide callers. A tenant
    // caller cannot read or mutate legacy/unowned projects.
    if (tenantId !== undefined && project.tenant_id !== tenantId) {
      throw new PolicyViolationError('project_not_found', `Project '${project.id}' not found`);
    }
  }

  private assertProjectPathTenant(
    rootPath: string,
    nodeId: string,
    tenantId?: string,
    ignoreProjectId?: string,
  ): void {
    this.validateTenantId(tenantId);
    if (tenantId === undefined) return;
    const local = !nodeId || nodeId === 'local' || nodeId === this.localNodeId;
    const nodeKey = local ? this.localNodeId : nodeId;
    const normalizeRemotePath = (value: string): string => {
      const normalized = value.trim().replace(/\\/g, '/').replace(/\/+/g, '/');
      return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
    };
    const pathKey = local ? resolveRealPathOrAncestor(rootPath) : normalizeRemotePath(rootPath);
    const containsPath = (parent: string, candidate: string): boolean => {
      if (parent === candidate) return true;
      if (local) {
        const relative = path.relative(parent, candidate);
        return relative !== '..'
          && !relative.startsWith('..' + path.sep)
          && !path.isAbsolute(relative);
      }
      const prefix = parent.endsWith('/') ? parent : parent + '/';
      return candidate.startsWith(prefix);
    };
    for (const project of this.loadFileSync().values()) {
      if (project.id === ignoreProjectId) continue;
      const projectLocal = this.isLocalProject(project);
      const projectNodeKey = projectLocal ? this.localNodeId : project.node_id;
      const projectPathKey = projectLocal
        ? resolveRealPathOrAncestor(project.root_path)
        : normalizeRemotePath(project.root_path);
      const overlaps = containsPath(pathKey, projectPathKey) || containsPath(projectPathKey, pathKey);
      if (projectNodeKey === nodeKey && overlaps && project.tenant_id !== tenantId) {
        throw new PolicyViolationError('project_not_found', 'Project location is not available');
      }
    }
  }

  public listProjects(options: { includeArchived?: boolean; nodeId?: string; tenantId?: string } = {}): ProjectRecord[] {
    this.validateTenantId(options.tenantId);
    const all = Array.from(this.loadFileSync().values());
    return all
      .filter((p) => options.tenantId === undefined || p.tenant_id === options.tenantId)
      .filter((p) => (options.includeArchived ? true : !p.archived))
      .filter((p) => (!options.nodeId ? true : p.node_id === options.nodeId))
      .sort((a, b) => b.last_active_at.localeCompare(a.last_active_at));
  }

  public getProject(id: string, options: { tenantId?: string } = {}): (ProjectRecord & {
    exists_locally: boolean;
    context_markdown?: string;
    output_files?: Array<{ name: string; path: string; size: number; mtime: string }>;
  }) | null {
    const cleanId = assertValidProjectId(id);
    const rec = this.loadFileSync().get(cleanId);
    if (!rec) return null;
    this.assertTenantOwner(rec, options.tenantId);
    const isLocal = this.isLocalProject(rec);
    const existsLocally = isLocal && fs.existsSync(rec.root_path);
    let contextMarkdown: string | undefined;
    const outputFiles: Array<{ name: string; path: string; size: number; mtime: string }> = [];
    if (existsLocally) {
      const ctxPath = path.join(rec.root_path, '.kdk', 'PROJECT.md');
      if (fs.existsSync(ctxPath)) {
        try {
          contextMarkdown = fs.readFileSync(ctxPath, 'utf8').slice(0, 8000);
        } catch {
          // ignore
        }
      }
      const outputsDir = path.join(rec.root_path, 'outputs');
      if (fs.existsSync(outputsDir)) {
        try {
          for (const entry of fs.readdirSync(outputsDir, { withFileTypes: true })) {
            if (!entry.isFile()) continue;
            const full = path.join(outputsDir, entry.name);
            const stat = fs.statSync(full);
            outputFiles.push({
              name: entry.name,
              path: full,
              size: stat.size,
              mtime: stat.mtime.toISOString(),
            });
          }
          outputFiles.sort((a, b) => b.mtime.localeCompare(a.mtime));
        } catch {
          // ignore
        }
      }
    }
    return {
      ...rec,
      exists_locally: existsLocally,
      ...(contextMarkdown ? { context_markdown: contextMarkdown } : {}),
      output_files: outputFiles.slice(0, 50),
    };
  }

  public requireProject(id: string, options: { tenantId?: string } = {}): ProjectRecord {
    const cleanId = assertValidProjectId(id);
    const rec = this.loadFileSync().get(cleanId);
    if (!rec) {
      throw new PolicyViolationError(
        'project_not_found',
        `Project '${cleanId}' is not registered. Use manage_project(action="list"|"create"|"attach") first.`,
      );
    }
    this.assertTenantOwner(rec, options.tenantId);
    if (rec.archived) {
      throw new PolicyViolationError(
        'project_archived',
        `Project '${cleanId}' is archived and cannot receive new tasks.`,
      );
    }
    return rec;
  }

  private async scaffoldProjectMetadata(project: ProjectRecord, initGit = false): Promise<void> {
    await fsp.mkdir(project.root_path, { recursive: true });
    await fsp.mkdir(path.join(project.root_path, 'outputs'), { recursive: true });
    await fsp.mkdir(path.join(project.root_path, '.kdk', 'conversations'), { recursive: true });

    const ctxPath = path.join(project.root_path, '.kdk', 'PROJECT.md');
    if (!fs.existsSync(ctxPath)) {
      const md = [
        `# Project: ${project.title} (\`${project.id}\`)`,
        '',
        `- **Mode**: \`${project.mode}\``,
        `- **Node**: \`${project.node_id}\``,
        `- **Directory**: \`${project.root_path}\``,
        `- **Created**: ${project.created_at}`,
        ...(project.description ? ['', `## Description`, '', project.description] : []),
        '',
        '## Activity Log',
        '',
      ].join('\n');
      await fsp.writeFile(ctxPath, md, 'utf8');
    }

    if (initGit && !fs.existsSync(path.join(project.root_path, '.git'))) {
      try {
        await execFileAsync('git', ['init'], { cwd: project.root_path, timeout: 10000 });
      } catch {
        // Non-fatal if git is not installed
      }
    }
  }

  /**
   * Creates a new project.
   * - If `path` is omitted: creates `~/.kestreldock/projects/<id>` (`mode: "managed"`).
   * - If `path` is provided: creates the specified custom directory (`mode: "attached"`),
   *   validated against `allowedWorkspaces` when confinement is active.
   */
  public async createProject(params: {
    id?: string;
    title: string;
    description?: string;
    path?: string;
    nodeId?: string;
    gitInit?: boolean;
    allowedWorkspaces?: string[];
    tenantId?: string;
  }): Promise<ProjectRecord> {
    const title = params.title.trim();
    if (!title) {
      throw new PolicyViolationError('invalid_request', 'Project "title" is required');
    }
    this.validateTenantId(params.tenantId);
    const id = params.id ? assertValidProjectId(params.id) : sanitizeProjectId(title);
    const map = this.loadFileSync();
    if (map.has(id)) {
      const existing = map.get(id)!;
      if (params.tenantId !== undefined && existing.tenant_id !== params.tenantId) {
        throw new PolicyViolationError('project_not_found', `Project '${id}' not found`);
      }
      throw new PolicyViolationError(
        'project_already_exists',
        `Project '${id}' already exists`,
      );
    }

    const nodeId = params.nodeId?.trim() || this.localNodeId;
    const isLocal = nodeId === 'local' || nodeId === this.localNodeId;
    let mode: ProjectMode = 'managed';
    let rootPath: string;

    if (params.path && params.path.trim()) {
      mode = 'attached';
      rootPath = isLocal ? expandHome(params.path) : params.path.trim();
      if (isLocal && params.allowedWorkspaces && params.allowedWorkspaces.length > 0) {
        assertWorkspaceAllowed(rootPath, [...params.allowedWorkspaces, this.projectsDir]);
      }
    } else {
      mode = 'managed';
      await fsp.mkdir(this.projectsDir, { recursive: true });
      rootPath = path.join(this.projectsDir, id);
    }

    this.assertProjectPathTenant(rootPath, nodeId, params.tenantId, id);
    const now = new Date().toISOString();
    const record: ProjectRecord = {
      id,
      title,
      description: params.description?.trim() ?? '',
      mode,
      root_path: rootPath,
      node_id: nodeId,
      ...(params.tenantId ? { tenant_id: params.tenantId } : {}),
      archived: false,
      created_at: now,
      last_active_at: now,
    };

    if (isLocal) {
      await this.scaffoldProjectMetadata(record, Boolean(params.gitInit));
    }

    this.updateMapSync((fresh) => {
      if (fresh.has(id)) {
        throw new PolicyViolationError('project_already_exists', `Project '${id}' already exists`);
      }
      fresh.set(id, record);
    });
    return record;
  }

  /**
   * Attaches an existing user-selected directory as a registered KestrelDock project.
   */
  public async attachProject(params: {
    id?: string;
    title?: string;
    path: string;
    description?: string;
    nodeId?: string;
    allowedWorkspaces?: string[];
    tenantId?: string;
  }): Promise<ProjectRecord> {
    this.validateTenantId(params.tenantId);
    if (!params.path || !params.path.trim()) {
      throw new PolicyViolationError('invalid_request', 'Project "path" is required for attach');
    }
    const nodeId = params.nodeId?.trim() || this.localNodeId;
    const isLocal = nodeId === 'local' || nodeId === this.localNodeId;
    const rootPath = isLocal ? expandHome(params.path) : params.path.trim();

    if (isLocal) {
      if (params.allowedWorkspaces && params.allowedWorkspaces.length > 0) {
        assertWorkspaceAllowed(rootPath, [...params.allowedWorkspaces, this.projectsDir]);
      }
      if (!fs.existsSync(rootPath) || !fs.statSync(rootPath).isDirectory()) {
        throw new PolicyViolationError(
          'invalid_request',
          `Directory does not exist: ${rootPath} (use action="create" to create a new directory)`,
        );
      }
    }

    const baseName = path.basename(rootPath) || 'project';
    const title = params.title?.trim() || baseName;
    const id = params.id ? assertValidProjectId(params.id) : sanitizeProjectId(title);

    const map = this.loadFileSync();
    const now = new Date().toISOString();
    const existing = map.get(id);
    if (existing) this.assertTenantOwner(existing, params.tenantId);
    this.assertProjectPathTenant(rootPath, nodeId, params.tenantId, id);
    const record: ProjectRecord = {
      id,
      title,
      description: params.description?.trim() ?? existing?.description ?? '',
      mode: 'attached',
      root_path: rootPath,
      node_id: nodeId,
      ...(existing?.tenant_id ? { tenant_id: existing.tenant_id } : (params.tenantId ? { tenant_id: params.tenantId } : {})),
      archived: false,
      created_at: existing?.created_at ?? now,
      last_active_at: now,
    };

    if (isLocal) {
      await this.scaffoldProjectMetadata(record, false);
    }

    this.updateMapSync((fresh) => {
      fresh.set(id, record);
    });
    return record;
  }

  public async archiveProject(id: string, archived = true, options: { tenantId?: string } = {}): Promise<ProjectRecord> {
    const cleanId = assertValidProjectId(id);
    const map = this.loadFileSync();
    const rec = map.get(cleanId);
    if (!rec) {
      throw new PolicyViolationError('project_not_found', `Project '${cleanId}' not found`);
    }
    this.assertTenantOwner(rec, options.tenantId);
    rec.archived = archived;
    rec.last_active_at = new Date().toISOString();
    await this.saveFile(map);
    return rec;
  }

  public async updateProject(
    id: string,
    patch: { title?: string; description?: string; archived?: boolean },
    options: { tenantId?: string } = {},
  ): Promise<ProjectRecord> {
    const cleanId = assertValidProjectId(id);
    const map = this.loadFileSync();
    const rec = map.get(cleanId);
    if (!rec) {
      throw new PolicyViolationError('project_not_found', `Project '${cleanId}' not found`);
    }
    this.assertTenantOwner(rec, options.tenantId);
    if (typeof patch.title === 'string') {
      const trimmed = patch.title.trim();
      if (!trimmed) {
        throw new PolicyViolationError('invalid_request', 'Project "title" cannot be empty');
      }
      rec.title = trimmed;
    }
    if (typeof patch.description === 'string') {
      rec.description = patch.description.trim();
    }
    if (typeof patch.archived === 'boolean') {
      rec.archived = patch.archived;
    }
    rec.last_active_at = new Date().toISOString();
    await this.saveFile(map);
    return rec;
  }

  public async deleteProject(
    id: string,
    options: { deleteFiles?: boolean; tenantId?: string } = {},
  ): Promise<{ deleted: boolean; files_removed: boolean; root_path?: string }> {
    const cleanId = assertValidProjectId(id);
    const map = this.loadFileSync();
    const rec = map.get(cleanId);
    if (!rec) return { deleted: false, files_removed: false };
    this.assertTenantOwner(rec, options.tenantId);

    let filesRemoved = false;
    if (
      options.deleteFiles &&
      rec.mode === 'managed' &&
      this.isLocalProject(rec) &&
      fs.existsSync(this.projectsDir) &&
      fs.existsSync(rec.root_path)
    ) {
      // BUG-137: Verify managed project directory is a real non-symlink directory strictly inside projectsDir.
      try {
        const lstat = fs.lstatSync(rec.root_path);
        const projectsDirReal = fs.realpathSync(this.projectsDir);
        const rootReal = fs.realpathSync(rec.root_path);
        if (!lstat.isSymbolicLink() && lstat.isDirectory() && rootReal.startsWith(projectsDirReal + path.sep)) {
          await fsp.rm(rootReal, { recursive: true, force: true });
          filesRemoved = true;
        }
      } catch {
        // Refuse unsafe/dangling delete targets without removing outside files
      }
    }

    this.updateMapSync((fresh) => {
      fresh.delete(cleanId);
    });
    return { deleted: true, files_removed: filesRemoved, root_path: rec.root_path };
  }

  /**
   * Mirrors a completed local task's artifacts and conversation summary directly into
   * the project's `<project_dir>/outputs/` and `<project_dir>/.kdk/conversations/`,
   * and appends a concise activity line to `<project_dir>/.kdk/PROJECT.md`.
   */
  public mirrorCompletedTaskToProject(
    project: ProjectRecord,
    task: TaskRecord,
    stateStore: StateStore,
  ): { outputFiles: string[]; conversationLog: string | null } {
    if (!this.isLocalProject(project) || !fs.existsSync(project.root_path)) {
      return { outputFiles: [], conversationLog: null };
    }
    try {
      const rootLstat = fs.lstatSync(project.root_path);
      if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
        return { outputFiles: [], conversationLog: null };
      }
      const projectReal = fs.realpathSync(project.root_path);
      const outputsDir = path.join(projectReal, 'outputs');
      const convDayDir = path.join(
        projectReal,
        '.kdk',
        'conversations',
        getDateBucket(task.createdAt),
      );
      fs.mkdirSync(outputsDir, { recursive: true });
      fs.mkdirSync(convDayDir, { recursive: true });
      const outputsDirReal = fs.realpathSync(outputsDir);
      const convDayDirReal = fs.realpathSync(convDayDir);
      if (
        !outputsDirReal.startsWith(projectReal + path.sep)
        || !convDayDirReal.startsWith(projectReal + path.sep)
      ) {
        return { outputFiles: [], conversationLog: null };
      }

      const artifacts: ArtifactEntry[] = task.artifactsJson
        ? (JSON.parse(task.artifactsJson) as ArtifactEntry[])
        : [];
      const runDir = stateStore.getRunDir(task.runId);
      const runDirReal = fs.existsSync(runDir) ? fs.realpathSync(runDir) : null;
      const outputFiles: string[] = [];
      for (const art of artifacts) {
        if (!runDirReal || !art.relativePath || art.relativePath.includes('\0')) continue;
        const src = path.resolve(runDirReal, art.relativePath);
        if (!src.startsWith(runDirReal + path.sep)) continue;
        let srcReal: string;
        try {
          const srcLstat = fs.lstatSync(src);
          if (srcLstat.isSymbolicLink() || !srcLstat.isFile()) continue;
          srcReal = fs.realpathSync(src);
          if (!srcReal.startsWith(runDirReal + path.sep)) continue;
        } catch {
          continue;
        }
        const safeName = path.basename(art.name).replace(/[\0/\\]/g, '_');
        if (!safeName || safeName === '.' || safeName === '..') continue;
        const dst = path.join(outputsDirReal, `${task.runId}_${safeName}`);
        try {
          if (fs.lstatSync(dst).isSymbolicLink()) continue;
        } catch { /* destination does not exist yet */ }
        fs.copyFileSync(srcReal, dst);
        outputFiles.push(dst);
      }

      const convSrc = stateStore.getConversationLogPath(task.runId, task.createdAt);
      const convDst = path.join(convDayDirReal, `${task.runId}.md`);
      let convDstSafe = true;
      try {
        if (fs.lstatSync(convDst).isSymbolicLink()) convDstSafe = false;
      } catch { /* destination does not exist yet */ }
      if (convDstSafe) {
        if (fs.existsSync(convSrc) && !fs.lstatSync(convSrc).isSymbolicLink()) {
          fs.copyFileSync(convSrc, convDst);
        } else {
          const fallbackMd = [
            `# Project Conversation Record (${project.id})`,
            '',
            `- Run ID: \`${task.runId}\``,
            `- Role: \`${task.role}\``,
            `- Status: \`${task.status}\``,
            '',
            `## Task`,
            task.task,
            '',
            `## Summary`,
            task.summary ?? '(no summary)',
          ].join('\n');
          fs.writeFileSync(convDst, `${fallbackMd}\n`, 'utf8');
        }
      }

      // Append concise activity line to .kdk/PROJECT.md
      const ctxPath = path.join(projectReal, '.kdk', 'PROJECT.md');
      if (fs.existsSync(ctxPath) && !fs.lstatSync(ctxPath).isSymbolicLink()) {
        const ctxReal = fs.realpathSync(ctxPath);
        if (ctxReal.startsWith(projectReal + path.sep)) {
          const shortSummary = (task.summary ?? task.task).replace(/\s+/g, ' ').slice(0, 140);
          const filesLabel =
            outputFiles.length > 0
              ? ` · files: ${outputFiles.map((f) => path.basename(f)).join(', ')}`
              : '';
          fs.appendFileSync(
            ctxReal,
            `- [${task.createdAt.slice(0, 16)}] \`${task.runId}\` (${task.role}, **${task.status}**): ${shortSummary}${filesLabel}\n`,
            'utf8',
          );
        }
      }

      // Touch last_active_at
      try {
        this.updateMapSync((fresh) => {
          const entry = fresh.get(project.id);
          if (entry) entry.last_active_at = new Date().toISOString();
        });
      } catch { /* non-fatal touch */ }

      return { outputFiles, conversationLog: convDst };
    } catch {
      return { outputFiles: [], conversationLog: null };
    }
  }

  /**
   * Promotes an existing daily-session run into a registered project (creating it if needed),
   * copying its deliverables and conversation log into the project directory.
   */
  public async promoteRunToProject(params: {
    runId: string;
    projectId?: string;
    title?: string;
    path?: string;
    stateStore: StateStore;
    allowedWorkspaces?: string[];
    tenantId?: string;
  }): Promise<{
    project: ProjectRecord;
    output_files: string[];
    conversation_log: string | null;
  }> {
    const task = params.stateStore.getTask(params.runId);
    if (!task) {
      throw new PolicyViolationError('not_found', `Task not found: ${params.runId}`);
    }
    this.validateTenantId(params.tenantId);
    let project: ProjectRecord | undefined;
    if (params.projectId) {
      const cleanId = assertValidProjectId(params.projectId);
      project = this.loadFileSync().get(cleanId);
      if (project) this.assertTenantOwner(project, params.tenantId);
    }
    if (!project) {
      project = await this.createProject({
        id: params.projectId,
        title: params.title?.trim() || params.projectId || task.task.slice(0, 48),
        description: `Promoted from daily session run ${task.runId}`,
        path: params.path,
        allowedWorkspaces: params.allowedWorkspaces,
        tenantId: params.tenantId,
      });
    }
    const mirrored = this.mirrorCompletedTaskToProject(project, task, params.stateStore);
    return {
      project,
      output_files: mirrored.outputFiles,
      conversation_log: mirrored.conversationLog,
    };
  }

  public getProjectVerificationSpec(
    projectId: string,
    options: { tenantId?: string } = {},
  ): { project: ProjectRecord; spec: ProjectVerificationSpec | null; audit: VerificationSpecAuditResult | null } {
    const project = this.getProject(projectId, options);
    if (!project) {
      throw new PolicyViolationError('project_not_found', `Project not found: ${projectId}`);
    }
    const spec = loadProjectVerificationSpec(project.root_path);
    const audit = spec ? validateVerificationSpec(spec) : null;
    return { project, spec, audit };
  }

  public saveProjectVerificationSpec(
    projectId: string,
    rawSpec: unknown,
    options: { tenantId?: string } = {},
  ): { project: ProjectRecord; spec: ProjectVerificationSpec; audit: VerificationSpecAuditResult; filePath: string } {
    const project = this.getProject(projectId, options);
    if (!project) {
      throw new PolicyViolationError('project_not_found', `Project not found: ${projectId}`);
    }
    const saved = saveProjectVerificationSpec(project.root_path, rawSpec);
    return { project, ...saved };
  }

  public scaffoldProjectVerificationSpec(
    projectId: string,
    options: { tenantId?: string; persist?: boolean } = {},
  ): { project: ProjectRecord; spec: ProjectVerificationSpec; audit: VerificationSpecAuditResult; persisted: boolean } {
    const project = this.getProject(projectId, options);
    if (!project) {
      throw new PolicyViolationError('project_not_found', `Project not found: ${projectId}`);
    }
    const draft = scaffoldVerificationSpecFromWorkspace(project.root_path, project.title);
    if (options.persist) {
      const saved = saveProjectVerificationSpec(project.root_path, draft);
      return { project, spec: saved.spec, audit: saved.audit, persisted: true };
    }
    return {
      project,
      spec: draft,
      audit: validateVerificationSpec(draft),
      persisted: false,
    };
  }
}
