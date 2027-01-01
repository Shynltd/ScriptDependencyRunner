import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRunArgs, matchesWorkspace, parsePnpmWorkspace, parsePackageJson, parsePackageManagerField, pushRecent, splitArgs } from '../src/core.ts';

test('parses scripts with the offset of each key', () => {
  const text = '{"name":"a","packageManager":"pnpm@9.1.0","scripts":{"dev":"vite","x":1,"build:all":"tsc"}}';
  const parsed = parsePackageJson(text);
  assert.equal(parsed.name, 'a');
  assert.equal(parsed.packageManager, 'pnpm');
  assert.deepEqual(parsed.scripts.map((s) => s.name), ['dev', 'build:all']);
  for (const s of parsed.scripts) {
    assert.ok(text.startsWith(`"${s.name}"`, s.offset));
  }
});

test('tolerates broken, empty and non-object input', () => {
  assert.deepEqual(parsePackageJson('').scripts, []);
  assert.deepEqual(parsePackageJson('[]').scripts, []);
  assert.deepEqual(parsePackageJson('{"scripts":[]}').scripts, []);
  assert.equal(parsePackageJson('{"scripts":{"dev":"vite",').scripts[0].name, 'dev');
  assert.equal(parsePackageJson('\uFEFF{"scripts":{"dev":"vite"}}').scripts.length, 1);
});

test('dependencies and workspaces', () => {
  const parsed = parsePackageJson('{"dependencies":{"a":"1","@s/b":"1"},"devDependencies":{"c":"1","a":"1","o":"1"},"optionalDependencies":{"o":"1"},"workspaces":["x"]}');
  assert.deepEqual(parsed.dependencies, ['a', '@s/b', 'c']);
  assert.deepEqual(parsed.workspaces, ['x']);
  assert.deepEqual(parsePackageJson('{"workspaces":{"packages":["y"]}}').workspaces, ['y']);
  assert.equal(parsePackageJson('{}').workspaces, undefined);
  assert.deepEqual(parsePackageJson('{"dependencies":[]}').dependencies, []);
});

test('pnpm workspace file', () => {
  const yaml = "catalog:\n  a: 1\npackages:\n  # apps\n  - 'apps/*'\n  - \"libs/**\" # all\n\n  - '!**/test/**'\nonlyBuiltDependencies:\n  - esbuild\n";
  assert.deepEqual(parsePnpmWorkspace(yaml), ['apps/*', 'libs/**', '!**/test/**']);
  assert.deepEqual(parsePnpmWorkspace(yaml.replace(/\n/g, '\r\n')), ['apps/*', 'libs/**', '!**/test/**']);
  assert.deepEqual(parsePnpmWorkspace("packages: ['a', b/*]"), ['a', 'b/*']);
  assert.deepEqual(parsePnpmWorkspace('packages:\n- a\n'), ['a']);
  assert.deepEqual(parsePnpmWorkspace(''), ['**']);
});

test('workspace patterns', () => {
  const patterns = ['./apps/*', 'libs/**', '{x,y}/z', '!**/test/**'];
  for (const dir of ['apps/web', 'libs/a', 'libs/a/b', 'y/z']) assert.ok(matchesWorkspace(patterns, dir), dir);
  for (const dir of ['apps', 'apps/web/sub', 'tools/a', 'libs/test/a']) assert.ok(!matchesWorkspace(patterns, dir), dir);
});

test('packageManager field', () => {
  assert.equal(parsePackageManagerField('yarn@4.0.0+sha'), 'yarn');
  assert.equal(parsePackageManagerField('npmx@1'), undefined);
  assert.equal(parsePackageManagerField(undefined), undefined);
});

test('splits arguments with quotes', () => {
  assert.deepEqual(splitArgs(`  --port 3000 --name="a b" 'c d' "" C:\\x `), ['--port', '3000', '--name=a b', 'c d', '', 'C:\\x']);
  assert.deepEqual(splitArgs('   '), []);
});

test('only npm needs the -- separator', () => {
  assert.deepEqual(buildRunArgs('npm', 'dev', ['-p']), ['run', 'dev', '--', '-p']);
  assert.deepEqual(buildRunArgs('npm', 'dev', []), ['run', 'dev']);
  assert.deepEqual(buildRunArgs('pnpm', 'dev', ['-p']), ['run', 'dev', '-p']);
});

test('recent list is unique, newest first and capped', () => {
  assert.deepEqual(pushRecent(['a', 'b', 'c'], 'b'), ['b', 'a', 'c']);
  assert.deepEqual(pushRecent(['a', 'b'], 'c', 2), ['c', 'a']);
});
