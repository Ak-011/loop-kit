import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { detectRepo } from '../plugin/lib/detect.mjs';
import { gitRepo } from './helpers.mjs';

test('detectRepo prefers npm run check, then npm test', () => {
  const a = gitRepo();
  writeFileSync(join(a.dir, 'package.json'), JSON.stringify({ scripts: { test: 'vitest', check: 'tsc && vitest', ci: 'everything incl e2e' } }));
  assert.equal(detectRepo(a.dir).check, 'npm run check');
  const b = gitRepo();
  writeFileSync(join(b.dir, 'package.json'), JSON.stringify({ scripts: { test: 'jest' } }));
  assert.equal(detectRepo(b.dir).check, 'npm test');
});

test('detectRepo uses the lockfile package manager', () => {
  const a = gitRepo();
  writeFileSync(join(a.dir, 'package.json'), JSON.stringify({ scripts: { test: 'jest' } }));
  writeFileSync(join(a.dir, 'pnpm-lock.yaml'), '');
  assert.equal(detectRepo(a.dir).check, 'pnpm test');
  const y = gitRepo();
  writeFileSync(join(y.dir, 'package.json'), JSON.stringify({ scripts: { test: 'jest' } }));
  writeFileSync(join(y.dir, 'yarn.lock'), '');
  assert.equal(detectRepo(y.dir).check, 'yarn test');
});

test('detectRepo knows go, python and make', () => {
  const g = gitRepo();
  writeFileSync(join(g.dir, 'go.mod'), 'module x\n');
  assert.equal(detectRepo(g.dir).check, 'go test ./...');
  const p = gitRepo();
  writeFileSync(join(p.dir, 'pyproject.toml'), '[tool.pytest.ini_options]\n');
  assert.equal(detectRepo(p.dir).check, 'pytest');
  const m = gitRepo();
  writeFileSync(join(m.dir, 'Makefile'), 'build:\n\techo\ntest:\n\techo ok\n');
  assert.equal(detectRepo(m.dir).check, 'make test');
});

test('detectRepo: method pstack when the repo pins pstack, name from the folder, null check when unknown', () => {
  const a = gitRepo();
  mkdirSync(join(a.dir, '.claude', 'pstack-pin'), { recursive: true });
  const r = detectRepo(a.dir);
  assert.equal(r.method, 'pstack');
  assert.equal(r.check, null);
  assert.ok(r.name.length > 0);
  assert.equal(r.isGit, true);
});
