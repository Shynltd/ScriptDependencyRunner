import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeText, isSatisfied, parseInstalled, parseRequirements } from '../src/requirements.ts';

const labels = (text: string) => parseRequirements(text).requirements.map((r) => r.label);

test('reads names and exact pins', () => {
  assert.deepEqual(labels('Flask\nrequests == 2.31.0  # http\nuvicorn[standard]>=0.2,<1\nzope.interface~=5.0\n'), [
    'Flask',
    'requests==2.31.0',
    'uvicorn',
    'zope.interface',
  ]);
  assert.deepEqual(labels('a==1.*\nb==1.0rc1\nc @ https://x.y/c.whl#sha=1'), ['a', 'b', 'c']);
});

test('joins continued lines and drops hashes', () => {
  assert.deepEqual(labels('a==1.0 \\\r\n    --hash=sha256:aa \\\r\n    --hash=sha256:bb\r\nb\r\n'), ['a==1.0', 'b']);
});

test('skips what cannot be checked', () => {
  const text = '# c\n\n-e .\n./local\nlocal/pkg\nhttps://x.y/z.whl\n-c constraints.txt\n--index-url https://x\npywin32; sys_platform == "win32"\n';
  assert.deepEqual(labels(text), []);
});

test('collects included files', () => {
  assert.deepEqual(parseRequirements('-r base.txt\n--requirement=dev.txt\n--requirement "a b.txt"').includes, [
    'base.txt',
    'dev.txt',
    'a b.txt',
  ]);
});

test('decodes UTF-16 from PowerShell', () => {
  const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('flask==3.0.0', 'utf16le')]);
  assert.deepEqual(labels(decodeText(bytes)), ['flask==3.0.0']);
});

test('compares with site-packages', () => {
  const installed = parseInstalled([
    'zope_interface-5.0.dist-info', 'PyYAML-6.0.1-py3.12.egg-info', 'torch-2.1.0+cu118.dist-info', 'my-tool.egg-link', 'flask', 'b-1.0rc1.dist-info',
  ]);
  const ok = (line: string) => isSatisfied(parseRequirements(line).requirements[0], installed);
  for (const line of ['zope.interface==5', 'pyyaml', 'torch==2.1.0', 'my_tool==3.0', 'b==1.0']) assert.ok(ok(line), line);
  for (const line of ['flask', 'pyyaml==6.0.2', 'torch==2.10']) assert.ok(!ok(line), line);
});
