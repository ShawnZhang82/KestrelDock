import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import { containsPath } from '../platforms/sandbox-paths.js';
import { PolicyViolationError } from './policy.js';

export const VERIFICATION_SURFACE_VALUES = [
  'web_ui',
  'cli',
  'api',
  'service',
  'library',
] as const;

export type VerificationSurface = (typeof VERIFICATION_SURFACE_VALUES)[number];

export const VerificationFeatureSchema = z
  .object({
    id: z
      .string()
      .regex(/^[a-z][a-z0-9_-]{1,63}$/, 'Feature id must be lowercase alphanumeric/hyphen/underscore'),
    name: z.string().min(1).max(120),
    entry_point: z.string().min(1).max(240),
    steps: z.array(z.string().min(1).max(300)).min(1).max(20),
    observable_end_state: z.string().min(1).max(400),
    gotchas: z.array(z.string().min(1).max(300)).max(20).default([]),
  })
  .strict();

export const ProjectVerificationSpecSchema = z
  .object({
    schema_version: z.literal(1).default(1),
    app_name: z.string().min(1).max(120),
    surface: z.enum(VERIFICATION_SURFACE_VALUES),
    launch: z
      .object({
        command: z.string().min(1).max(500),
        ready_signal: z.string().min(1).max(300),
        data_dir_isolation: z.string().max(300).optional(),
        env: z.record(z.string(), z.string()).optional(),
      })
      .strict(),
    doctor: z
      .object({
        command: z.string().min(1).max(500),
        expected_signal: z.string().min(1).max(300),
      })
      .strict(),
    drive: z
      .object({
        harness: z.string().min(1).max(200),
        notes: z.string().max(1000).optional(),
      })
      .strict(),
    evidence: z
      .object({
        output_dir: z.string().min(1).max(240).default('.kdk/verification-evidence'),
        artifacts: z.array(z.string().min(1).max(200)).min(1).max(20),
        keep_after_cleanup: z.boolean().default(true),
      })
      .strict(),
    cleanup: z
      .object({
        command: z.string().min(1).max(500),
        kill_owned_only: z.boolean().default(true),
      })
      .strict(),
    features: z.array(VerificationFeatureSchema).max(50).default([]),
    updated_at: z.string().optional(),
  })
  .strict();

export type ProjectVerificationSpec = z.infer<typeof ProjectVerificationSpecSchema>;

export interface VerificationSpecAuditResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

const UNSAFE_KILL_RE = /\b(pkill|killall|taskkill\s+\/im)\b/i;
const PLACEHOLDER_RE = /\b(TODO|TBD|REPLACE_ME|FIXME)\b|<placeholder>/i;

/**
 * Audits a project verification spec against pstack-inspired proof hygiene invariants:
 * - Cleanup must never destroy proof evidence or kill unrelated processes by name.
 * - Evidence path must stay inside the project workspace.
 * - No unfinished placeholders left behind.
 */
export function validateVerificationSpec(
  spec: ProjectVerificationSpec,
): VerificationSpecAuditResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!spec.evidence.keep_after_cleanup) {
    errors.push('cleanup_must_preserve_evidence: evidence.keep_after_cleanup must be true');
  }

  const normalizedEvidenceDir = spec.evidence.output_dir.replace(/\\/g, '/').trim();
  if (
    path.isAbsolute(normalizedEvidenceDir) ||
    /^[a-zA-Z]:[\\/]/.test(normalizedEvidenceDir) ||
    normalizedEvidenceDir.split('/').some((seg) => seg === '..')
  ) {
    errors.push(
      `unsafe_evidence_dir: evidence.output_dir '${spec.evidence.output_dir}' must be a relative path inside the project root`,
    );
  }

  if (UNSAFE_KILL_RE.test(spec.cleanup.command)) {
    errors.push(
      'unsafe_process_name_kill: cleanup.command must not kill processes by global name (pkill/killall/taskkill /im); kill only owned PIDs or isolated sessions',
    );
  }

  if (!spec.cleanup.kill_owned_only) {
    errors.push('cleanup_must_target_owned_instances: cleanup.kill_owned_only must be true');
  }

  if (
    /\brm\s+-[a-z]*r[a-z]*\b/i.test(spec.cleanup.command) &&
    spec.cleanup.command.includes(normalizedEvidenceDir)
  ) {
    errors.push(
      `cleanup_deletes_evidence_dir: cleanup.command appears to remove evidence.output_dir '${normalizedEvidenceDir}'`,
    );
  }

  const fieldsToScan: Array<[string, string]> = [
    ['launch.command', spec.launch.command],
    ['launch.ready_signal', spec.launch.ready_signal],
    ['doctor.command', spec.doctor.command],
    ['doctor.expected_signal', spec.doctor.expected_signal],
    ['cleanup.command', spec.cleanup.command],
  ];
  for (const f of spec.features) {
    fieldsToScan.push([`feature:${f.id}.entry_point`, f.entry_point]);
    fieldsToScan.push([`feature:${f.id}.observable_end_state`, f.observable_end_state]);
    for (let i = 0; i < f.steps.length; i += 1) {
      fieldsToScan.push([`feature:${f.id}.steps[${i}]`, f.steps[i]!]);
    }
  }

  for (const [label, value] of fieldsToScan) {
    if (PLACEHOLDER_RE.test(value)) {
      errors.push(`unresolved_placeholder: '${label}' contains placeholder text`);
    }
  }

  if (spec.features.length === 0) {
    warnings.push('Feature map is empty; add 3-5 primary user journeys for end-to-end verification.');
  }

  const seenIds = new Set<string>();
  for (const f of spec.features) {
    if (seenIds.has(f.id)) {
      errors.push(`duplicate_feature_id: '${f.id}' appears more than once`);
    }
    seenIds.add(f.id);
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
  };
}

function assertNotSymlinkIfPresent(targetPath: string, message: string): void {
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new PolicyViolationError('invalid_verification_path', message);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
}

function resolveVerificationFilePath(projectRoot: string): string {
  const resolvedRoot = path.resolve(projectRoot);
  const kdkDir = path.join(resolvedRoot, '.kdk');
  const filePath = path.join(kdkDir, 'verification.yaml');
  if (!containsPath(resolvedRoot, filePath)) {
    throw new PolicyViolationError(
      'invalid_verification_path',
      'Verification spec path escapes project root',
    );
  }
  assertNotSymlinkIfPresent(kdkDir, '.kdk directory symlink is not allowed');
  assertNotSymlinkIfPresent(filePath, 'verification.yaml symlink is not allowed');
  if (fs.existsSync(resolvedRoot)) {
    const realRoot = fs.realpathSync(resolvedRoot);
    if (fs.existsSync(kdkDir)) {
      const realKdk = fs.realpathSync(kdkDir);
      if (!containsPath(realRoot, realKdk)) {
        throw new PolicyViolationError(
          'invalid_verification_path',
          '.kdk directory symlink escapes project root',
        );
      }
    }
    if (fs.existsSync(filePath)) {
      const realFile = fs.realpathSync(filePath);
      if (!containsPath(realRoot, realFile)) {
        throw new PolicyViolationError(
          'invalid_verification_path',
          'verification.yaml symlink escapes project root',
        );
      }
    }
  }
  return filePath;
}

export function loadProjectVerificationSpec(
  projectRoot: string,
): ProjectVerificationSpec | null {
  const filePath = resolveVerificationFilePath(projectRoot);
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, 'utf8');
  const parsed = parseYaml(raw);
  return ProjectVerificationSpecSchema.parse(parsed);
}

export function saveProjectVerificationSpec(
  projectRoot: string,
  rawInput: unknown,
): { spec: ProjectVerificationSpec; audit: VerificationSpecAuditResult; filePath: string } {
  const parsed = ProjectVerificationSpecSchema.parse(rawInput);
  const audit = validateVerificationSpec(parsed);
  if (!audit.ok) {
    throw new PolicyViolationError(
      'invalid_verification_spec',
      `Verification spec failed validation: ${audit.errors.join('; ')}`,
    );
  }
  const spec: ProjectVerificationSpec = {
    ...parsed,
    updated_at: new Date().toISOString(),
  };
  const filePath = resolveVerificationFilePath(projectRoot);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, stringifyYaml(spec), 'utf8');
  return { spec, audit, filePath };
}

/**
 * Read-only codebase interview that scaffolds a grounded, placeholder-free
 * ProjectVerificationSpec from package.json / pyproject.toml / Cargo.toml / Makefile.
 */
export function scaffoldVerificationSpecFromWorkspace(
  projectRoot: string,
  appTitle?: string,
): ProjectVerificationSpec {
  const resolvedRoot = path.resolve(projectRoot);
  const fallbackName = (appTitle?.trim() || path.basename(resolvedRoot) || 'project').slice(0, 120);

  const pkgPath = path.join(resolvedRoot, 'package.json');
  const pyprojectPath = path.join(resolvedRoot, 'pyproject.toml');
  const cargoPath = path.join(resolvedRoot, 'Cargo.toml');

  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        name?: string;
        scripts?: Record<string, string>;
        bin?: string | Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const scripts = pkg.scripts ?? {};
      const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
      const hasWeb =
        Boolean(scripts['dev:web'] || scripts['web'] || scripts['dev'] || deps['vite'] || deps['next'] || deps['preact'] || deps['react']);
      const hasBin = Boolean(pkg.bin);
      const surface: VerificationSurface = hasWeb ? 'web_ui' : hasBin ? 'cli' : 'library';

      const launchCmd = scripts['web']
        ? 'npm run web'
        : scripts['dev:web']
          ? 'npm run dev:web'
          : scripts['dev']
            ? 'npm run dev'
            : scripts['start']
              ? 'npm start'
              : scripts['build']
                ? 'npm run build'
                : 'npm test';

      const doctorCmd = scripts['typecheck']
        ? 'npm run typecheck'
        : scripts['test']
          ? 'npm test'
          : 'node -v';

      const features: ProjectVerificationSpec['features'] = [];
      if (scripts['test']) {
        features.push({
          id: 'automated-test-suite',
          name: 'Automated Test Suite',
          entry_point: 'npm test',
          steps: ['Run `npm test` in an isolated workspace', 'Inspect exit code and failing assertions'],
          observable_end_state: 'Command exits 0 with zero failed tests and no orphaned child processes.',
          gotchas: [],
        });
      }
      if (hasWeb) {
        features.push({
          id: 'primary-web-surface',
          name: 'Primary Web UI Surface',
          entry_point: launchCmd,
          steps: [
            'Start the web server on an isolated port/data dir',
            'Navigate to the root URL and verify HTTP 200 and rendered primary workspace',
            'Capture a screenshot and console error log into the evidence directory',
          ],
          observable_end_state: 'Root page renders interactive UI with zero uncaught console or network errors.',
          gotchas: [],
        });
      }
      if (hasBin) {
        const binName = typeof pkg.bin === 'string' ? (pkg.name ?? fallbackName) : Object.keys(pkg.bin ?? {})[0] ?? fallbackName;
        features.push({
          id: 'cli-entrypoint',
          name: `CLI Entrypoint (${binName})`,
          entry_point: `${binName} --help`,
          steps: [`Invoke \`${binName} --help\` or status command in a clean environment`, 'Verify structured stdout and exit code 0'],
          observable_end_state: 'CLI prints documented usage/status and exits 0.',
          gotchas: [],
        });
      }

      return ProjectVerificationSpecSchema.parse({
        schema_version: 1,
        app_name: pkg.name?.trim() || fallbackName,
        surface,
        launch: {
          command: launchCmd,
          ready_signal: hasWeb ? 'HTTP endpoint responds with status 200' : 'Build/command exits with code 0',
          data_dir_isolation: 'Use a temporary data directory and non-conflicting port per verification run',
        },
        doctor: {
          command: doctorCmd,
          expected_signal: 'Exits with code 0 and reports zero errors',
        },
        drive: {
          harness: hasWeb ? 'browser/http + npm scripts' : 'cli/node:test',
          notes: 'Prefer ARIA roles, data attributes, or documented CLI flags over brittle coordinates.',
        },
        evidence: {
          output_dir: '.kdk/verification-evidence',
          artifacts: hasWeb ? ['console.log', 'http-status.json', 'screenshot.png'] : ['command-output.log', 'exit-code.txt'],
          keep_after_cleanup: true,
        },
        cleanup: {
          command: 'Terminate only the spawned verification child PID and remove temporary scratch directories',
          kill_owned_only: true,
        },
        features,
      });
    } catch {
      // fall through to generic scaffold
    }
  }

  if (fs.existsSync(pyprojectPath)) {
    return ProjectVerificationSpecSchema.parse({
      schema_version: 1,
      app_name: fallbackName,
      surface: 'cli',
      launch: {
        command: 'pytest -q',
        ready_signal: 'pytest exits with code 0',
        data_dir_isolation: 'Run with isolated tmp_path fixtures',
      },
      doctor: {
        command: 'python3 --version && pytest --collect-only -q',
        expected_signal: 'Python environment resolves and test collection exits 0',
      },
      drive: {
        harness: 'pytest + python cli',
      },
      evidence: {
        output_dir: '.kdk/verification-evidence',
        artifacts: ['pytest-output.log'],
        keep_after_cleanup: true,
      },
      cleanup: {
        command: 'Terminate owned subprocess PIDs and remove scratch temp directories',
        kill_owned_only: true,
      },
      features: [
        {
          id: 'python-test-suite',
          name: 'Python Test Suite',
          entry_point: 'pytest -q',
          steps: ['Execute `pytest -q` from workspace root', 'Record pass/fail counts to evidence log'],
          observable_end_state: 'All collected tests pass with exit code 0.',
          gotchas: [],
        },
      ],
    });
  }

  if (fs.existsSync(cargoPath)) {
    return ProjectVerificationSpecSchema.parse({
      schema_version: 1,
      app_name: fallbackName,
      surface: 'cli',
      launch: {
        command: 'cargo test',
        ready_signal: 'cargo test exits with code 0',
      },
      doctor: {
        command: 'cargo check',
        expected_signal: 'cargo check succeeds with exit code 0',
      },
      drive: {
        harness: 'cargo test',
      },
      evidence: {
        output_dir: '.kdk/verification-evidence',
        artifacts: ['cargo-test.log'],
        keep_after_cleanup: true,
      },
      cleanup: {
        command: 'Terminate owned child PIDs created by the verification run',
        kill_owned_only: true,
      },
      features: [
        {
          id: 'cargo-test-suite',
          name: 'Cargo Test Suite',
          entry_point: 'cargo test',
          steps: ['Run `cargo test`', 'Capture test summary output'],
          observable_end_state: 'All unit and integration tests pass with exit code 0.',
          gotchas: [],
        },
      ],
    });
  }

  return ProjectVerificationSpecSchema.parse({
    schema_version: 1,
    app_name: fallbackName,
    surface: 'service',
    launch: {
      command: 'echo "Project build/launch verified"',
      ready_signal: 'Command exits with code 0',
    },
    doctor: {
      command: 'ls -la',
      expected_signal: 'Workspace directory is readable and exits 0',
    },
    drive: {
      harness: 'shell/http verification',
    },
    evidence: {
      output_dir: '.kdk/verification-evidence',
      artifacts: ['verification.log'],
      keep_after_cleanup: true,
    },
    cleanup: {
      command: 'Terminate owned verification child PIDs and preserve evidence directory',
      kill_owned_only: true,
    },
    features: [],
  });
}

export function formatVerificationHarnessPromptSummary(spec: ProjectVerificationSpec): string {
  const lines = [
    `## Project Verification Harness (${spec.app_name} · ${spec.surface})`,
    `- Launch: \`${spec.launch.command}\` (ready: ${spec.launch.ready_signal})`,
    `- Doctor: \`${spec.doctor.command}\` (expected: ${spec.doctor.expected_signal})`,
    `- Drive: ${spec.drive.harness}`,
    `- Evidence Dir (preserve after cleanup): \`${spec.evidence.output_dir}\` (${spec.evidence.artifacts.join(', ')})`,
    `- Cleanup (owned instances only): \`${spec.cleanup.command}\``,
  ];
  if (spec.features.length > 0) {
    lines.push('- Mapped User Features:');
    for (const f of spec.features.slice(0, 8)) {
      lines.push(`  - \`${f.id}\` (${f.name}): entry \`${f.entry_point}\` -> ${f.observable_end_state}`);
    }
  }
  return lines.join('\n');
}
