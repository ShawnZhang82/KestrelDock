import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import { SKILL_SEMVER_RE, parseSkillMarkdown } from './skills.js';

const DOMAIN_RE = /^[a-z][a-z0-9_-]{0,47}$/;
const NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;

const UserSkillInputSchema = z.object({
  description: z.string().trim().min(1).max(400),
  body: z.string().trim().min(1),
  displayName: z.string().trim().min(1).max(120).optional(),
  version: z.string().regex(SKILL_SEMVER_RE).default('1.0.0'),
  required_tools: z.array(z.string().min(1)).default([]),
  optional_mcp_servers: z.array(z.string().min(1)).default([]),
  tags: z.array(z.string().min(1)).default([]),
}).strict();

function assertNotSymlinkIfPresent(p: string): fs.Stats | null {
  try {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) {
      throw new Error(`Skill path '${p}' must not be a symbolic link`);
    }
    return st;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function resolveSafeUserSkillDir(userSkillsDir: string, domain: string, name: string, create: boolean): string {
  if (!DOMAIN_RE.test(domain) || !NAME_RE.test(name)) {
    throw new Error(`Invalid skill identifier '${domain}/${name}'`);
  }
  const rootAbs = path.resolve(userSkillsDir);
  const domainAbs = path.join(rootAbs, domain);
  const skillDir = path.join(domainAbs, name);
  for (const p of [rootAbs, domainAbs, skillDir]) {
    assertNotSymlinkIfPresent(p);
  }
  if (create) fs.mkdirSync(skillDir, { recursive: true });
  return skillDir;
}

export function upsertUserSkill(args: {
  userSkillsDir: string;
  builtinSharedSkillsDir: string;
  domain: string;
  name: string;
  input: unknown;
  builtinSkillIds?: ReadonlySet<string>;
}): { id: string; path: string; overridden_builtin: boolean } {
  const canonicalId = `${args.domain}/${args.name}`;
  const input = UserSkillInputSchema.parse(args.input);
  const frontmatter = {
    id: canonicalId,
    name: input.displayName ?? args.name,
    description: input.description,
    version: input.version,
    required_tools: Array.from(new Set(input.required_tools)),
    optional_mcp_servers: Array.from(new Set(input.optional_mcp_servers)),
    tags: Array.from(new Set(input.tags)),
  };
  const text = `---\n${stringifyYaml(frontmatter)}---\n\n${input.body}\n`;
  parseSkillMarkdown(text, {
    requireFrontmatter: true,
    expectedId: canonicalId,
    sourceLabel: canonicalId,
  });
  const skillDir = resolveSafeUserSkillDir(args.userSkillsDir, args.domain, args.name, true);
  const target = path.join(skillDir, 'SKILL.md');
  assertNotSymlinkIfPresent(target);
  const tmp = path.join(skillDir, `.SKILL.md.tmp-${randomUUID()}`);
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
  return {
    id: canonicalId,
    path: target,
    overridden_builtin: args.builtinSkillIds?.has(canonicalId) ?? false,
  };
}

export function deleteUserSkill(args: {
  userSkillsDir: string;
  domain: string;
  name: string;
  builtinSkillIds?: ReadonlySet<string>;
}): { deleted: boolean; id: string; reverted_to_builtin: boolean } {
  const canonicalId = `${args.domain}/${args.name}`;
  const skillDir = resolveSafeUserSkillDir(args.userSkillsDir, args.domain, args.name, false);
  const skillFileStat = assertNotSymlinkIfPresent(path.join(skillDir, 'SKILL.md'));
  if (!skillFileStat) {
    return { deleted: false, id: canonicalId, reverted_to_builtin: false };
  }
  fs.rmSync(skillDir, { recursive: true, force: true });
  const domainDir = path.dirname(skillDir);
  const rootAbs = path.resolve(args.userSkillsDir);
  if (domainDir.startsWith(rootAbs + path.sep) && fs.existsSync(domainDir) && fs.readdirSync(domainDir).length === 0) {
    fs.rmdirSync(domainDir);
  }
  return {
    deleted: true,
    id: canonicalId,
    reverted_to_builtin: args.builtinSkillIds?.has(canonicalId) ?? false,
  };
}
