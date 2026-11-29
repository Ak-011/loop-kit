// Guess a repo's check command and working method, so /loop-kit:go can fill loop.config.json.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, basename, resolve } from 'node:path';
import { homedir } from 'node:os';
import { gitOk } from './exec.mjs';

const read = (f) => {
  try {
    return readFileSync(f, 'utf8');
  } catch {
    return '';
  }
};

function packageManager(dir) {
  if (existsSync(join(dir, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(join(dir, 'yarn.lock'))) return 'yarn';
  if (existsSync(join(dir, 'bun.lockb')) || existsSync(join(dir, 'bun.lock'))) return 'bun';
  return 'npm';
}

function checkCommand(dir) {
  const pkgText = read(join(dir, 'package.json'));
  if (pkgText) {
    let scripts = {};
    try {
      scripts = JSON.parse(pkgText).scripts ?? {};
    } catch {}
    const pm = packageManager(dir);
    // "check" is usually the fast full gate; "ci" often includes slow e2e, so it is not preferred.
    if (scripts.check) return pm === 'npm' ? 'npm run check' : `${pm} run check`;
    if (scripts.test && !/no test specified/.test(scripts.test)) return `${pm} test`;
  }
  if (existsSync(join(dir, 'go.mod'))) return 'go test ./...';
  if (existsSync(join(dir, 'Cargo.toml'))) return 'cargo test';
  if (existsSync(join(dir, 'pytest.ini')) || /\[tool\.pytest/.test(read(join(dir, 'pyproject.toml')))) return 'pytest';
  if (/^test:/m.test(read(join(dir, 'Makefile')))) return 'make test';
  return null;
}

function superpowersInstalled() {
  try {
    const cache = join(homedir(), '.claude', 'plugins', 'cache');
    return readdirSync(cache).some((m) => existsSync(join(cache, m, 'superpowers')));
  } catch {
    return false;
  }
}

function method(dir) {
  const guide = read(join(dir, 'CLAUDE.md')) + read(join(dir, 'AGENTS.md'));
  if (existsSync(join(dir, '.claude', 'pstack-pin')) || /pstack/i.test(guide)) return 'pstack';
  if (/superpowers/i.test(guide) || superpowersInstalled()) return 'superpowers';
  return 'none';
}

export function detectRepo(path) {
  const dir = resolve(path);
  return {
    name: basename(dir).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
    path: dir,
    isGit: gitOk(dir, 'rev-parse', '--git-dir'),
    check: checkCommand(dir),
    method: method(dir),
    hasGuide: existsSync(join(dir, 'CLAUDE.md')) || existsSync(join(dir, 'AGENTS.md')),
  };
}
