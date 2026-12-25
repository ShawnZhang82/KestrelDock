import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { containsPath } from '../platforms/sandbox-paths.js';
import type { RoleSkillContent, RoleSkillSource, SkillCatalogEntry } from './types.js';

export const SKILL_ID_RE = /^[a-z][a-z0-9_-]{0,47}\/[a-z][a-z0-9_-]{0,63}$/;
export const SKILL_SEMVER_RE = /^\d+\.\d+\.\d+$/;
export const MAX_SINGLE_SKILL_BYTES = 16 * 1024;
export const MAX_ROLE_SKILLS_TOTAL_BYTES = 32 * 1024;

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

export const SkillFrontmatterSchema = z
  .object({
    id: z.string().regex(SKILL_ID_RE).optional(),
    name: z.string().min(1).max(120),
    description: z.string().min(1).max(400),
    version: z.string().regex(SKILL_SEMVER_RE).default('1.0.0'),
    required_tools: z.array(z.string().min(1)).default([]),
    optional_mcp_servers: z.array(z.string().min(1)).default([]),
    tags: z.array(z.string().min(1)).default([]),
  })
  .strict();

export type SkillFrontmatter = z.infer<typeof SkillFrontmatterSchema>;

export interface ParsedSkillDocument {
  metadata?: SkillFrontmatter;
  body: string;
  sha256: string;
  byteLength: number;
  estimatedTokens: number;
}

export function estimateSkillTokens(text: string): number {
  const bytes = Buffer.byteLength(text, 'utf8');
  return bytes === 0 ? 0 : Math.ceil(bytes / 4);
}

/**
 * Parses and validates a SKILL.md document, stripping YAML frontmatter before
 * prompt injection so models never receive redundant metadata headers.
 */
export function parseSkillMarkdown(
  raw: string,
  options: {
    requireFrontmatter: boolean;
    expectedId?: string;
    sourceLabel: string;
  },
): ParsedSkillDocument {
  const match = FRONTMATTER_RE.exec(raw);
  let metadata: SkillFrontmatter | undefined;
  let body: string;

  if (match) {
    let parsedYaml: unknown;
    try {
      parsedYaml = parseYaml(match[1]!);
    } catch (err) {
      throw new Error(
        `Skill '${options.sourceLabel}' has malformed YAML frontmatter: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const result = SkillFrontmatterSchema.safeParse(parsedYaml);
    if (!result.success) {
      const detail = result.error.issues
        .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
        .join('; ');
      throw new Error(
        `Skill '${options.sourceLabel}' has invalid frontmatter: ${detail}`,
      );
    }
    metadata = result.data;
    if (options.expectedId) {
      if (metadata.id && metadata.id !== options.expectedId) {
        throw new Error(
          `Skill '${options.sourceLabel}' frontmatter id '${metadata.id}' does not match expected '${options.expectedId}'`,
        );
      }
    }
    body = raw.slice(match[0].length).trim();
  } else if (options.requireFrontmatter) {
    throw new Error(
      `Skill '${options.sourceLabel}' is missing required YAML frontmatter (id, name, description, version)`,
    );
  } else {
    body = raw.trim();
  }

  if (options.requireFrontmatter && !metadata?.id) {
    throw new Error(
      `Skill '${options.sourceLabel}' frontmatter must declare a canonical 'id' (domain/skill-name)`,
    );
  }

  if (!body) {
    throw new Error(`Skill '${options.sourceLabel}' body cannot be empty`);
  }

  const byteLength = Buffer.byteLength(body, 'utf8');
  if (byteLength > MAX_SINGLE_SKILL_BYTES) {
    throw new Error(
      `Skill '${options.sourceLabel}' exceeds max size limit (${byteLength} > ${MAX_SINGLE_SKILL_BYTES} bytes)`,
    );
  }

  const hasher = createHash('sha256');
  if (metadata) {
    hasher.update(JSON.stringify(metadata)).update('\n---\n');
  }
  hasher.update(body);

  return {
    metadata,
    body,
    sha256: hasher.digest('hex'),
    byteLength,
    estimatedTokens: estimateSkillTokens(body),
  };
}

function assertSafeRelativeSkillRef(ref: string, roleId: string): void {
  if (!ref || ref.includes('\0')) {
    throw new Error(`Role '${roleId}' skill reference is empty or contains NUL bytes`);
  }
  if (path.isAbsolute(ref) || /^[a-zA-Z]:[\\/]/.test(ref)) {
    throw new Error(
      `Role '${roleId}' skill reference '${ref}' must not be an absolute path`,
    );
  }
  const normalizedSlashes = ref.replace(/\\/g, '/');
  const segments = normalizedSlashes.split('/');
  if (segments.some((seg) => seg === '..')) {
    throw new Error(
      `Role '${roleId}' skill reference '${ref}' must not contain parent traversal ('..')`,
    );
  }
}

export function isCanonicalSkillId(ref: string): boolean {
  const normalized = ref.replace(/\\/g, '/');
  if (
    normalized.startsWith('skills/') ||
    normalized.startsWith('roles/') ||
    normalized.endsWith('.md')
  ) {
    return false;
  }
  return SKILL_ID_RE.test(normalized);
}

function resolveContainedSkillFile(
  rootDir: string,
  relPath: string,
  roleId: string,
): string | null {
  if (!fs.existsSync(rootDir)) return null;
  const resolvedRoot = path.resolve(rootDir);
  const candidate = path.resolve(resolvedRoot, relPath);
  if (!containsPath(resolvedRoot, candidate)) {
    throw new Error(
      `Role '${roleId}' skill path '${relPath}' escapes allowed directory '${resolvedRoot}'`,
    );
  }
  if (!fs.existsSync(candidate)) return null;

  const realRoot = fs.realpathSync(resolvedRoot);
  const realCandidate = fs.realpathSync(candidate);
  if (!containsPath(realRoot, realCandidate)) {
    throw new Error(
      `Role '${roleId}' skill symlink '${relPath}' escapes allowed directory '${realRoot}'`,
    );
  }

  const stat = fs.statSync(realCandidate);
  const skillFile = stat.isDirectory()
    ? path.join(realCandidate, 'SKILL.md')
    : realCandidate;
  if (!fs.existsSync(skillFile)) return null;

  const realSkillFile = fs.realpathSync(skillFile);
  if (!containsPath(realRoot, realSkillFile)) {
    throw new Error(
      `Role '${roleId}' skill file symlink '${relPath}' escapes allowed directory '${realRoot}'`,
    );
  }
  return realSkillFile;
}

export interface ResolveRoleSkillOptions {
  roleId: string;
  ref: string;
  roleDir: string;
  fallbackRoleDir?: string;
  projectRoot: string;
  builtinSharedSkillsDir: string;
  userSkillsDir?: string;
}

export function resolveAndLoadRoleSkill(
  options: ResolveRoleSkillOptions,
): RoleSkillContent {
  const {
    roleId,
    ref,
    roleDir,
    fallbackRoleDir,
    projectRoot,
    builtinSharedSkillsDir,
    userSkillsDir,
  } = options;

  assertSafeRelativeSkillRef(ref, roleId);
  const normalizedRef = ref.replace(/\\/g, '/');

  let found: {
    file: string;
    source: RoleSkillSource;
    expectedId?: string;
    requireFrontmatter: boolean;
  } | null = null;

  if (isCanonicalSkillId(normalizedRef)) {
    if (userSkillsDir) {
      const inUser = resolveContainedSkillFile(userSkillsDir, normalizedRef, roleId);
      if (inUser) {
        found = {
          file: inUser,
          source: 'user_shared',
          expectedId: normalizedRef,
          requireFrontmatter: false,
        };
      }
    }
    if (!found) {
      const inBuiltin = resolveContainedSkillFile(
        builtinSharedSkillsDir,
        normalizedRef,
        roleId,
      );
      if (inBuiltin) {
        found = {
          file: inBuiltin,
          source: 'builtin_shared',
          expectedId: normalizedRef,
          requireFrontmatter: true,
        };
      }
    }
  }

  if (!found) {
    const inRole = resolveContainedSkillFile(roleDir, normalizedRef, roleId);
    if (inRole) {
      found = { file: inRole, source: 'role', requireFrontmatter: false };
    }
  }
  if (!found && fallbackRoleDir && fallbackRoleDir !== roleDir) {
    const inFallback = resolveContainedSkillFile(fallbackRoleDir, normalizedRef, roleId);
    if (inFallback) {
      found = { file: inFallback, source: 'role', requireFrontmatter: false };
    }
  }
  if (!found) {
    const inProject = resolveContainedSkillFile(projectRoot, normalizedRef, roleId);
    if (inProject) {
      found = { file: inProject, source: 'project', requireFrontmatter: false };
    }
  }

  if (!found) {
    throw new Error(`Role '${roleId}' explicit skill not found: ${ref}`);
  }

  const raw = fs.readFileSync(found.file, 'utf8');
  const parsed = parseSkillMarkdown(raw, {
    requireFrontmatter: found.requireFrontmatter,
    expectedId: found.expectedId,
    sourceLabel: `${roleId}:${normalizedRef}`,
  });

  const resolvedId = parsed.metadata?.id ?? (isCanonicalSkillId(normalizedRef) ? normalizedRef : undefined);
  const version = parsed.metadata?.version;

  return {
    path: ref,
    content: parsed.body,
    source: found.source,
    sha256: parsed.sha256,
    estimated_tokens: parsed.estimatedTokens,
    ...(resolvedId ? { id: resolvedId } : {}),
    ...(parsed.metadata?.name ? { name: parsed.metadata.name } : {}),
    ...(parsed.metadata?.description ? { description: parsed.metadata.description } : {}),
    ...(version ? { version } : {}),
    ...(resolvedId && version ? { ref: `${resolvedId}@${version}` } : {}),
    ...(parsed.metadata?.required_tools.length
      ? { required_tools: [...parsed.metadata.required_tools] }
      : {}),
    ...(parsed.metadata?.optional_mcp_servers.length
      ? { optional_mcp_servers: [...parsed.metadata.optional_mcp_servers] }
      : {}),
    ...(parsed.metadata?.tags.length ? { tags: [...parsed.metadata.tags] } : {}),
  };
}

/**
 * Scans shared skill directories (`<root>/<domain>/<skill-name>/SKILL.md`),
 * letting user-layer skills override built-in skills with the same canonical ID.
 */
export function scanSharedSkillsCatalog(options: {
  builtinSharedSkillsDir: string;
  userSkillsDir?: string;
}): SkillCatalogEntry[] {
  const catalog = new Map<string, SkillCatalogEntry>();

  const scanRoot = (
    rootDir: string,
    source: 'builtin_shared' | 'user_shared',
    requireFrontmatter: boolean,
  ): void => {
    if (!fs.existsSync(rootDir)) return;
    const realRoot = fs.realpathSync(rootDir);
    const domainDirs = fs
      .readdirSync(rootDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.') && !d.name.startsWith('_'))
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const domainDir of domainDirs) {
      const domainPath = path.join(rootDir, domainDir.name);
      const skillDirs = fs
        .readdirSync(domainPath, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith('.') && !d.name.startsWith('_'))
        .sort((a, b) => a.name.localeCompare(b.name));

      for (const skillDir of skillDirs) {
        const id = `${domainDir.name}/${skillDir.name}`;
        if (!SKILL_ID_RE.test(id)) continue;
        const skillFile = path.join(domainPath, skillDir.name, 'SKILL.md');
        if (!fs.existsSync(skillFile)) continue;
        const realSkillFile = fs.realpathSync(skillFile);
        if (!containsPath(realRoot, realSkillFile)) {
          throw new Error(
            `Shared skill '${id}' symlink escapes skills directory '${realRoot}'`,
          );
        }
        const raw = fs.readFileSync(realSkillFile, 'utf8');
        const parsed = parseSkillMarkdown(raw, {
          requireFrontmatter,
          expectedId: id,
          sourceLabel: id,
        });
        catalog.set(id, {
          id,
          name: parsed.metadata?.name ?? skillDir.name,
          description: parsed.metadata?.description ?? '',
          version: parsed.metadata?.version ?? '1.0.0',
          ref: `${id}@${parsed.metadata?.version ?? '1.0.0'}`,
          source,
          sha256: parsed.sha256,
          estimated_tokens: parsed.estimatedTokens,
          required_tools: [...(parsed.metadata?.required_tools ?? [])],
          optional_mcp_servers: [...(parsed.metadata?.optional_mcp_servers ?? [])],
          tags: [...(parsed.metadata?.tags ?? [])],
          path: realSkillFile,
        });
      }
    }
  };

  scanRoot(options.builtinSharedSkillsDir, 'builtin_shared', true);
  if (options.userSkillsDir && path.resolve(options.userSkillsDir) !== path.resolve(options.builtinSharedSkillsDir)) {
    scanRoot(options.userSkillsDir, 'user_shared', false);
  }

  return Array.from(catalog.values()).sort((a, b) => a.id.localeCompare(b.id));
}
