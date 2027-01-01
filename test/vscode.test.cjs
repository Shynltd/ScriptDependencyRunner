const vscode = require('vscode');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const manifest = require('../package.json');

const OUT = path.join(__dirname, 'fixture', 'out.json');

async function until(what, check) {
  for (let i = 0; i < 300; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out: ${what}`);
}

const TMP = path.join(__dirname, 'fixture', 'tmp-install');

async function testInstall(installer) {
  const write = (file, content = '') => {
    const target = path.join(TMP, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
  };
  const deps = { dependencies: { dep: 'file:./dep' } };
  try {
    for (const [name, lock] of [['npm', 'package-lock.json'], ['yarn', 'yarn.lock'], ['pnpm', 'pnpm-lock.yaml'], ['bun', 'bun.lock']]) {
      write(`${name}/package.json`, { name: `app-${name}`, ...deps });
      write(`${name}/${lock}`, name === 'npm' ? { lockfileVersion: 3 } : '');
    }
    write('npm/dep/package.json', { name: 'dep', version: '1.0.0' });
    // Only a tool cache: still not installed.
    write('pnpm/node_modules/.cache/x');
    // Monorepo: the member points to the workspace root.
    write('mono/package.json', { name: 'mono', packageManager: 'pnpm@9.0.0' });
    write('mono/pnpm-workspace.yaml');
    write('mono/packages/a/package.json', { name: 'a', ...deps });
    // Not matched by the workspace patterns: installed on its own.
    write('strict/package.json', { name: 'strict', workspaces: ['packages/*'], ...deps });
    write('strict/pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
    write('strict/node_modules/dep/package.json', {});
    write('strict/packages/a/package.json', { name: 'a', dependencies: { extra: '1' } });
    write('strict/tools/b/package.json', { name: 'tool', ...deps });
    write('strict/tools/b/pnpm-lock.yaml');
    // Installed projects are not reported.
    write('done/package.json', { name: 'done', ...deps });
    write('done/yarn.lock');
    write('done/node_modules/dep/package.json', {});
    write('pnp/package.json', { name: 'pnp', ...deps });
    write('pnp/yarn.lock');
    write('pnp/.pnp.cjs');

    const expected = [
      ['app-bun', 'bun install', 'dep'],
      ['mono', 'pnpm install', 'dep'],
      ['app-npm', 'npm install', 'dep'],
      ['app-pnpm', 'pnpm install', 'dep'],
      ['strict', 'pnpm install', 'extra'],
      ['tool', 'pnpm install --ignore-workspace', 'dep'],
      ['app-yarn', 'yarn install', 'dep'],
    ];
    const summary = () => installer.missing.map((m) => [m.label, m.command, m.missing.join()]);
    // No explicit call: the continuous scan has to notice the new projects.
    await until('continuous scan', () => installer.missing.length >= expected.length).catch(() => {});
    assert.deepEqual(summary(), expected);
    const found = installer.missing;
    const start = performance.now();
    for (let i = 0; i < 50; i++) await installer.scan();
    console.log(`ok scan takes ${((performance.now() - start) / 50).toFixed(2)} ms`);
    console.log('ok missing dependencies detected');

    await installer.install(found.find((m) => m.command === 'npm install'));
    await until('npm install', () => !installer.missing.some((m) => m.label === 'app-npm'));
    assert.ok(fs.existsSync(path.join(TMP, 'npm/node_modules/dep/package.json')));
    console.log('ok install');
  } finally {
    fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

// Offline: the only installed package is a tiny wheel written by make.py.
async function testPython(installer) {
  const dir = path.join(TMP, 'py');
  const write = (file, content = '') => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  };
  const site = (venv) => (process.platform === 'win32' ? `${venv}/Lib/site-packages` : `${venv}/lib/python3.12/site-packages`);
  const state = () =>
    Object.fromEntries(installer.missing.filter((m) => m.manifest.path.includes('/py/')).map((m) => [m.label, [m.command, m.missing.join()]]));
  try {
    write('wheels/make.py', [
      'import zipfile',
      'z = zipfile.ZipFile("demo_pkg-1.0-py3-none-any.whl", "w")',
      'z.writestr("demo_pkg.py", "")',
      'z.writestr("demo_pkg-1.0.dist-info/METADATA", "Metadata-Version: 2.1\\nName: demo-pkg\\nVersion: 1.0\\n")',
      'z.writestr("demo_pkg-1.0.dist-info/WHEEL", "Wheel-Version: 1.0\\nGenerator: t\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n")',
      'z.writestr("demo_pkg-1.0.dist-info/RECORD", "")',
      'z.close()',
    ].join('\n'));
    require('node:child_process').execFileSync('python', ['make.py'], { cwd: path.join(dir, 'wheels') });
    // No environment; the package is declared in an included file.
    write('new/requirements.txt', '--no-index\n--find-links ../wheels\n-r base.txt\n');
    write('new/base.txt', 'Demo.Pkg==1.0\n');
    // Existing environment: one package missing, one outdated, one fine.
    write('old/requirements.txt', 'flask\nrequests==2.31.0\nnumpy>=1\n');
    write('old/venv/pyvenv.cfg', 'include-system-site-packages = false\n');
    write(`old/${site('venv')}/pip-24.0.dist-info/METADATA`);
    write(`old/${site('venv')}/requests-2.30.0.dist-info/METADATA`);
    write(`old/${site('venv')}/numpy-2.0.0.dist-info/METADATA`);
    // Created by uv, without pip.
    write('uv/requirements.txt', 'flask\n');
    write('uv/.venv/pyvenv.cfg', 'uv = 0.5.0\n');
    // No requirements.txt: third-party imports, one installed and one not.
    write('wheels/pyproject.toml');
    write('gen/src/main.py', 'import os, demo_mod\nimport cv2\nfrom helper import x\n');
    write('gen/src/helper.py', 'x = 1\n');
    write('gen/.venv/pyvenv.cfg', 'include-system-site-packages = false\n');
    write(`gen/${site('.venv')}/Demo_Pkg-1.0.dist-info/METADATA`, 'Name: Demo-Pkg\nVersion: 1.0\n');
    write(`gen/${site('.venv')}/Demo_Pkg-1.0.dist-info/RECORD`, 'demo_mod/__init__.py,,\nDemo_Pkg-1.0.dist-info/METADATA,,\n');
    // Managed by another tool.
    write('poetry/requirements.txt', 'flask\n');
    write('poetry/poetry.lock');

    await until('python scan', () => Object.keys(state()).length >= 4);
    assert.deepEqual(state(), {
      new: ['create .venv and pip install', 'Demo.Pkg==1.0'],
      gen: ['create requirements.txt', 'requirements.txt'],
      old: ['pip install -r requirements.txt', 'flask,requests==2.31.0'],
      uv: ['uv pip install -r requirements.txt', 'flask'],
    });
    console.log('ok python requirements checked');

    const generated = path.join(dir, 'gen/requirements.txt');
    const target = installer.missing.find((m) => m.label === 'gen');
    await installer.install(target);
    const content = fs.readFileSync(generated, 'utf8');
    assert.match(content, /^Demo-Pkg==1\.0\n\n# Not installed.*\nopencv-python\n$/);
    // Running it again must not overwrite edits.
    fs.writeFileSync(generated, 'Demo-Pkg==1.0\n');
    await installer.install(target);
    assert.equal(fs.readFileSync(generated, 'utf8'), 'Demo-Pkg==1.0\n');
    await until('requirements recognized', () => !state().gen);
    console.log('ok requirements.txt created');

    assert.equal(await installer.install(installer.missing.find((m) => m.label === 'new')), true);
    await until('venv installed', () => !state().new);
    assert.ok(fs.existsSync(path.join(dir, 'new/.venv/pyvenv.cfg')));
    console.log('ok venv created and requirements installed');
  } finally {
    fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

exports.run = async () => {
  fs.rmSync(OUT, { force: true });
  const { scanner, runner, installer, buildItems, buildHover } = await vscode.extensions.getExtension(`${manifest.publisher}.${manifest.name}`).activate();

  const packages = await scanner.packages();
  assert.deepEqual(packages.map((p) => [p.label, p.manager]), [['fixture-root', 'npm'], ['web', 'yarn']]);
  const [echo, fail, serve] = packages[0].scripts;

  // Name with a space, "--" separator, and an argument with a space all survive the shell.
  await runner.run(echo, ['--port', '3000', 'a b']);
  await until('echo output', () => fs.existsSync(OUT) && fs.readFileSync(OUT, 'utf8').length > 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(OUT, 'utf8')), ['--port', '3000', 'a b']);
  await until('echo end', () => !runner.isRunning(echo.key));
  assert.equal(runner.hasFailed(echo.key), false);
  console.log('ok run with arguments');

  await runner.run(fail);
  await until('failure flagged', () => runner.hasFailed(fail.key));
  console.log('ok failure state');

  await runner.run(serve);
  await until('serve start', () => runner.isRunning(serve.key));
  await vscode.commands.executeCommand('npmScriptRunner.rerun');
  await until('serve restart', () => runner.isRunning(serve.key));
  assert.equal(await runner.stop(serve.key), true);
  assert.equal(runner.isRunning(serve.key), false);
  console.log('ok restart and stop');

  const items = buildItems(packages, runner, 'run').map((i) => i.label);
  assert.deepEqual(items, ['recently used', '$(play) serve', '$(play) fail', '$(play) echo args', 'web (packages/web)', '$(play) dev']);

  await vscode.workspace.openTextDocument(packages[0].uri);
  const lenses = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', packages[0].uri, 100);
  const own = lenses.filter((l) => l.command?.command === 'npmScriptRunner.item.run');
  assert.deepEqual(own.map((l) => l.range.start.line), [4, 5, 6]);
  console.log('ok search items and CodeLens');

  await vscode.commands.executeCommand('npmScriptRunner.run');
  await vscode.commands.executeCommand('workbench.action.closeQuickOpen');

  const hover = buildHover(packages, runner).value;
  const links = [...hover.matchAll(/command:npmScriptRunner\.item\.(\w+)\?(\S+)/g)];
  assert.equal(links.length, 8);
  assert.ok(hover.includes('&#8230;') && !hover.includes('<b>'), 'long commands are shortened and escaped');
  const [, action, args] = links.find((l) => l[1] === 'debug'); // first script: "echo args"
  fs.rmSync(OUT, { force: true });
  await vscode.commands.executeCommand(`npmScriptRunner.item.${action}`, ...JSON.parse(decodeURIComponent(decodeURIComponent(args)))); // VS Code decodes links twice
  await until('debug output', () => fs.existsSync(OUT) && fs.readFileSync(OUT, 'utf8') === '[]');
  console.log('ok hover links and debug');
  fs.rmSync(OUT, { force: true });

  await testInstall(installer);
  await testPython(installer);

  const defaults = await vscode.workspace.openTextDocument(vscode.Uri.parse('vscode://defaultsettings/keybindings.json'));
  const ours = defaults.getText().split('\n').filter((l) => /"(alt\+shift|shift\+alt|ctrl\+shift)\+f(9|10)"/.test(l));
  console.log(`shortcuts:\n${ours.join('\n')}`);
  console.log('ALL OK');
};
