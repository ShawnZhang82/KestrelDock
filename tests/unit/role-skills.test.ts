import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { buildFrozenPrefixPrompt } from '../../dispatcher/core/prefix.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import { RoleManager } from '../../dispatcher/core/role-manager.js';
import {
  MAX_SINGLE_SKILL_BYTES,
  parseSkillMarkdown,
} from '../../dispatcher/core/skills.js';

const PROJECT_ROOT = process.cwd();
const REGISTRY_PATH = path.join(PROJECT_ROOT, 'roles', 'registry.yaml');

describe('P32 standardized, reusable role skills', () => {
  it('loads all built-in shared skills with v1 frontmatter and no duplicated per-role copies', () => {
    const tmpSkills = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-empty-user-skills-'));
    try {
      const registry = RoleRegistry.load(PROJECT_ROOT, REGISTRY_PATH, {
        userRolesDir: path.join(tmpSkills, 'roles'),
        userSkillsDir: tmpSkills,
      });
      const catalog = registry.listSkills();
      assert.deepEqual(
        catalog.map((s) => s.id),
        [
          'coding/code-review',
          'coding/root-cause-debug',
          'data/csv-log-audit',
          'office/google-workspace',
          'office/presentation-design',
          'office/spreadsheet-modeling',
          'office/word-docs',
          'research/web-fact-check',
          'writing/structured-brief',
        ],
      );
      for (const skill of catalog) {
        assert.equal(skill.source, 'builtin_shared');
        assert.match(skill.version, /^\d+\.\d+\.\d+$/);
        assert.match(skill.sha256, /^[a-f0-9]{64}$/);
        assert.ok(skill.name.length > 0);
        assert.ok(skill.description.length > 0);
        assert.ok(skill.estimated_tokens > 0);
      }

      // Built-in roles should have no legacy per-role skills/ folders left behind.
      for (const role of registry.listAll()) {
        const legacyDir = path.join(PROJECT_ROOT, 'roles', role.group, role.name, 'skills');
        assert.equal(fs.existsSync(legacyDir), false, `unexpected legacy dir ${legacyDir}`);
      }
    } finally {
      fs.rmSync(tmpSkills, { recursive: true, force: true });
    }
  });

  it('reuses shared skills across built-in roles and strips frontmatter and raw paths from L1 prompts', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-role-skills-reuse-'));
    try {
      const registry = RoleRegistry.load(PROJECT_ROOT, REGISTRY_PATH, {
        userRolesDir: path.join(tmpDir, 'roles'),
        userSkillsDir: path.join(tmpDir, 'skills'),
      });

      const analyst = registry.get('data-analysis/analyst');
      assert.ok(analyst);
      assert.deepEqual(analyst.skills, ['office/spreadsheet-modeling']);

      const drafter = registry.get('copywriting/drafter');
      assert.ok(drafter);
      assert.deepEqual(drafter.skills, ['office/word-docs']);

      const copyEditor = registry.get('copywriting/copy_editor');
      assert.ok(copyEditor);
      assert.deepEqual(copyEditor.skills, ['office/word-docs']);

      const gws = registry.get('office/gworkspace_assistant');
      assert.ok(gws);
      assert.deepEqual(gws.skills, [
        'office/google-workspace',
        'office/word-docs',
        'office/spreadsheet-modeling',
        'office/presentation-design',
      ]);

      const reviewer = registry.get('coding/reviewer');
      assert.ok(reviewer);
      assert.equal(reviewer.skillContents[0]?.id, 'coding/code-review');
      assert.equal(reviewer.skillContents[0]?.name, 'Code Review Checklist');

      const prompt = buildFrozenPrefixPrompt({
        role: reviewer,
        request: {
          role: reviewer.id,
          task: 'Review auth.ts',
          inputs: { workspace: PROJECT_ROOT },
        },
        workspace: {
          workdir: PROJECT_ROOT,
          sourcePath: PROJECT_ROOT,
          baseRevision: 'HEAD',
          isDirty: false,
          isIsolatedWorktree: false,
          cleanup: async () => {},
        },
      });
      assert.ok(prompt.systemPrompt.includes('### Skill: Code Review Checklist'));
      assert.equal(prompt.systemPrompt.includes('### Skill: coding/code-review'), false);
      assert.equal(prompt.systemPrompt.includes('### Skill: skills/code-review'), false);
      assert.equal(prompt.systemPrompt.includes('required_tools:'), false);
      assert.equal(prompt.systemPrompt.includes('---\nid: coding/code-review'), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects malformed frontmatter, missing required id, and oversized skills', () => {
    assert.throws(
      () =>
        parseSkillMarkdown('# No Frontmatter\nHello', {
          requireFrontmatter: true,
          sourceLabel: 'test/no-fm',
        }),
      /missing required YAML frontmatter/i,
    );
    assert.throws(
      () =>
        parseSkillMarkdown(
          '---\nname: Bad Skill\ndescription: Missing id\nversion: 1.0.0\n---\nBody',
          {
            requireFrontmatter: true,
            sourceLabel: 'test/no-id',
          },
        ),
      /canonical 'id'/i,
    );
    assert.throws(
      () =>
        parseSkillMarkdown(
          '---\nid: test/bad-ver\nname: Bad\ndescription: Bad ver\nversion: v1\n---\nBody',
          {
            requireFrontmatter: true,
            sourceLabel: 'test/bad-ver',
          },
        ),
      /invalid frontmatter/i,
    );
    assert.throws(
      () =>
        parseSkillMarkdown(
          `---\nid: test/big\nname: Big\ndescription: Too large\nversion: 1.0.0\n---\n${'a'.repeat(MAX_SINGLE_SKILL_BYTES + 1)}`,
          {
            requireFrontmatter: true,
            sourceLabel: 'test/big',
          },
        ),
      /exceeds max size limit/i,
    );
  });

  it('blocks path traversal, absolute paths, and symlink escapes in role skill references', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-skill-traversal-'));
    try {
      const secretFile = path.join(tmpDir, 'secret.md');
      fs.writeFileSync(secretFile, 'TOP_SECRET', 'utf8');

      const userRolesDir = path.join(tmpDir, 'user-roles');
      const roleDir = path.join(userRolesDir, 'custom', 'tester');
      fs.mkdirSync(roleDir, { recursive: true });
      fs.writeFileSync(path.join(roleDir, 'SOUL.md'), '# Tester\n', 'utf8');

      const writeRole = (skillRef: string): void => {
        fs.writeFileSync(
          path.join(roleDir, 'role.yaml'),
          [
            'name: tester',
            'description: security test',
            'adapter: generic_agent',
            'capability: general_research',
            'skill_mode: explicit_only',
            'skills:',
            `  - ${JSON.stringify(skillRef)}`,
            'tools: [read]',
          ].join('\n'),
          'utf8',
        );
      };

      // Parent traversal
      writeRole('../../secret.md');
      assert.throws(
        () => RoleRegistry.load(PROJECT_ROOT, REGISTRY_PATH, { userRolesDir, userSkillsDir: path.join(tmpDir, 'skills') }),
        /parent traversal/i,
      );

      // Absolute path
      writeRole(secretFile);
      assert.throws(
        () => RoleRegistry.load(PROJECT_ROOT, REGISTRY_PATH, { userRolesDir, userSkillsDir: path.join(tmpDir, 'skills') }),
        /absolute path/i,
      );

      // Symlink escape
      const skillsSub = path.join(roleDir, 'skills');
      fs.mkdirSync(skillsSub, { recursive: true });
      const linkPath = path.join(skillsSub, 'escape.md');
      fs.symlinkSync(secretFile, linkPath);
      writeRole('skills/escape.md');
      assert.throws(
        () => RoleRegistry.load(PROJECT_ROOT, REGISTRY_PATH, { userRolesDir, userSkillsDir: path.join(tmpDir, 'skills') }),
        /symlink.*escapes/i,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('fails closed when a bound skill requires tools missing from the role', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-skill-req-tools-'));
    try {
      const userRolesDir = path.join(tmpDir, 'user-roles');
      const roleDir = path.join(userRolesDir, 'custom', 'missing_tool_role');
      fs.mkdirSync(roleDir, { recursive: true });
      fs.writeFileSync(path.join(roleDir, 'SOUL.md'), '# Missing Tool\n', 'utf8');
      fs.writeFileSync(
        path.join(roleDir, 'role.yaml'),
        [
          'name: missing_tool_role',
          'description: missing required tool',
          'adapter: generic_agent',
          'capability: general_research',
          'skill_mode: explicit_only',
          'skills:',
          '  - office/word-docs',
          'tools: [read]',
        ].join('\n'),
        'utf8',
      );

      assert.throws(
        () => RoleRegistry.load(PROJECT_ROOT, REGISTRY_PATH, { userRolesDir, userSkillsDir: path.join(tmpDir, 'skills') }),
        /requires missing tool\(s\): office_create_docx/i,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports legacy relative skills, user shared overrides, and RoleManager skill binding', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-skill-manager-'));
    const prevRoles = process.env['KESTRELDOCK_USER_ROLES_DIR'];
    const prevSkills = process.env['KESTRELDOCK_USER_SKILLS_DIR'];
    try {
      const userRolesDir = path.join(tmpDir, 'roles');
      const userSkillsDir = path.join(tmpDir, 'skills');
      process.env['KESTRELDOCK_USER_ROLES_DIR'] = userRolesDir;
      process.env['KESTRELDOCK_USER_SKILLS_DIR'] = userSkillsDir;

      // User shared skill override for coding/code-review
      const overrideSkillDir = path.join(userSkillsDir, 'coding', 'code-review');
      fs.mkdirSync(overrideSkillDir, { recursive: true });
      fs.writeFileSync(
        path.join(overrideSkillDir, 'SKILL.md'),
        [
          '---',
          'id: coding/code-review',
          'name: Custom Code Review',
          'description: User override review checklist.',
          'version: 2.0.0',
          'required_tools:',
          '  - read',
          '---',
          'Custom review rule.',
        ].join('\n'),
        'utf8',
      );

      // Legacy relative skill without frontmatter inside a custom role
      const legacyRoleDir = path.join(userRolesDir, 'custom', 'legacy_role');
      fs.mkdirSync(path.join(legacyRoleDir, 'skills', 'old-check'), { recursive: true });
      fs.writeFileSync(path.join(legacyRoleDir, 'SOUL.md'), '# Legacy Role\n', 'utf8');
      fs.writeFileSync(
        path.join(legacyRoleDir, 'skills', 'old-check', 'SKILL.md'),
        '# Legacy Checklist\nKeep compatibility.\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(legacyRoleDir, 'role.yaml'),
        [
          'name: legacy_role',
          'description: legacy skill test',
          'adapter: generic_agent',
          'capability: general_research',
          'skill_mode: explicit_only',
          'skills:',
          '  - skills/old-check',
          'tools: [read]',
        ].join('\n'),
        'utf8',
      );

      const cfg = loadConfig({ projectRoot: PROJECT_ROOT });
      const manager = new RoleManager(cfg);

      const catalog = manager.listSkills();
      const reviewEntry = catalog.find((s) => s.id === 'coding/code-review');
      assert.ok(reviewEntry);
      assert.equal(reviewEntry.source, 'user_shared');
      assert.equal(reviewEntry.version, '2.0.0');
      assert.equal(reviewEntry.ref, 'coding/code-review@2.0.0');

      const reg = manager.loadRegistry();
      const legacyRole = reg.get('custom/legacy_role');
      assert.ok(legacyRole);
      assert.equal(legacyRole.skillContents[0]?.source, 'role');
      assert.ok(legacyRole.skillContents[0]?.content.includes('Keep compatibility.'));

      const saved = await manager.saveRole({
        group: 'custom',
        name: 'skill_bound',
        description: 'Role bound via RoleManager',
        adapter: 'generic_agent',
        capability: 'general_research',
        tools: ['read', 'office_create_docx'],
        skills: ['office/word-docs'],
        soulContent: '# Skill Bound\nTest binding.',
      });
      assert.deepEqual(saved.skills, ['office/word-docs']);
      assert.equal(saved.skillContents[0]?.ref, 'office/word-docs@1.0.0');

      // Omitting skills preserves previously bound skills.
      const updated = await manager.saveRole({
        group: 'custom',
        name: 'skill_bound',
        description: 'Updated description',
        adapter: 'generic_agent',
        capability: 'general_research',
        tools: ['read', 'office_create_docx'],
        soulContent: '# Skill Bound\nUpdated.',
      });
      assert.deepEqual(updated.skills, ['office/word-docs']);

      // Explicit empty array clears skills.
      const cleared = await manager.saveRole({
        group: 'custom',
        name: 'skill_bound',
        description: 'Cleared skills',
        adapter: 'generic_agent',
        capability: 'general_research',
        tools: ['read'],
        skills: [],
        soulContent: '# Skill Bound\nCleared.',
      });
      assert.deepEqual(cleared.skills, []);
    } finally {
      if (prevRoles === undefined) delete process.env['KESTRELDOCK_USER_ROLES_DIR'];
      else process.env['KESTRELDOCK_USER_ROLES_DIR'] = prevRoles;
      if (prevSkills === undefined) delete process.env['KESTRELDOCK_USER_SKILLS_DIR'];
      else process.env['KESTRELDOCK_USER_SKILLS_DIR'] = prevSkills;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
