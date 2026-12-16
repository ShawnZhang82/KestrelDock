import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function resolvePackageVersion(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(thisDir, '..', '..', 'package.json'),
    path.resolve(thisDir, '..', '..', '..', 'package.json'),
  ];

  for (const pkgPath of candidates) {
    try {
      if (!fs.existsSync(pkgPath)) continue;
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        name?: string;
        version?: string;
      };
      if (
        pkg.name === 'kestreldock' &&
        typeof pkg.version === 'string' &&
        pkg.version.trim().length > 0
      ) {
        return pkg.version.trim();
      }
    } catch {
      // Ignore unreadable candidate and fall through to next path
    }
  }

  return '0.0.0';
}

export const KESTRELDOCK_VERSION: string = resolvePackageVersion();
