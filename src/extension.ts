import * as vscode from 'vscode';
import { parsePackageJson, splitArgs } from './core.ts';
import { Scanner, type ScriptInfo } from './scanner.ts';
import { createLister } from './dependencies.ts';
import { Installer } from './installer.ts';
import { NodeDependencies } from './nodeDependencies.ts';
import { PythonDependencies, createVenvSteps, findVenv } from './pythonDependencies.ts';
import { Runner } from './runner.ts';
import { RequirementsGenerator } from './requirementsGenerator.ts';
import { ScriptCodeLens, buildHover, buildItems, decodeKey, showPicker } from './ui.ts';

export function activate(context: vscode.ExtensionContext) {
  const scanner = new Scanner();
  const runner = new Runner(context.workspaceState);
  const python = new PythonDependencies();
  const generator = new RequirementsGenerator(python);
  const installer = new Installer(scanner, [new NodeDependencies(), python, generator], context.workspaceState);

  const runWithArgs = async (script: ScriptInfo) => {
    const input = await vscode.window.showInputBox({
      title: `${script.pkg.manager} run ${script.name}`,
      prompt: 'Arguments passed to the script',
      placeHolder: '--port 3000',
    });
    if (input !== undefined) {
      await runner.run(script, splitArgs(input));
    }
  };

  const open = async ({ name, pkg }: ScriptInfo) => {
    const document = await vscode.workspace.openTextDocument(pkg.uri);
    const found = parsePackageJson(document.getText()).scripts.find((s) => s.name === name);
    const position = document.positionAt(found?.offset ?? 0);
    await vscode.window.showTextDocument(document, { selection: new vscode.Range(position, position) });
  };

  const perform = (action: 'run' | 'debug' | 'args' | 'stop' | 'open', script: ScriptInfo) => {
    switch (action) {
      case 'run':
        return runner.run(script);
      case 'debug':
        return runner.debug(script);
      case 'args':
        return runWithArgs(script);
      case 'stop':
        return runner.stop(script.key);
      case 'open':
        return open(script);
    }
  };

  const rerun = async () => {
    const script = runner.recent[0] && (await scanner.find(runner.recent[0]));
    return script ? runner.rerun(script) : showPicker(scanner, runner, 'run', perform);
  };

  const stopAny = async () => {
    const running = (await scanner.packages()).flatMap((p) => p.scripts).filter((s) => runner.isRunning(s.key));
    if (!running.length) {
      void vscode.window.showInformationMessage('No script is running.');
      return;
    }
    const picked =
      running.length === 1
        ? { script: running[0] }
        : await vscode.window.showQuickPick(
            running.map((script) => ({ label: script.name, description: script.pkg.label, script })),
            { placeHolder: 'Select a script to stop' },
          );
    if (picked) {
      await runner.stop(picked.script.key);
    }
  };

  const createVenv = async () => {
    const files = await python.findFiles();
    const candidates = new Map(
      [...files.map((file) => vscode.Uri.joinPath(file, '..')), ...(vscode.workspace.workspaceFolders ?? []).map((f) => f.uri)].map(
        (dir) => [dir.toString(), dir],
      ),
    );
    const items = [...candidates.values()].map((dir) => {
      const hasRequirements = files.some((file) => vscode.Uri.joinPath(file, '..').toString() === dir.toString());
      return {
        label: vscode.workspace.asRelativePath(dir),
        description: hasRequirements ? 'installs requirements.txt' : undefined,
        dir,
        hasRequirements,
      };
    });
    const picked =
      items.length > 1
        ? await vscode.window.showQuickPick(items, { placeHolder: 'Folder for the new .venv' })
        : items[0];
    const folder = picked && vscode.workspace.getWorkspaceFolder(picked.dir);
    if (!picked || !folder) {
      return;
    }
    const { dir, hasRequirements } = picked;
    const existing = await findVenv(dir, { ...folder, uri: dir }, createLister());
    if (existing) {
      void vscode.window.showInformationMessage(`A virtual environment already exists: ${existing.prefix}`);
      return;
    }
    await installer.install({
      key: vscode.Uri.joinPath(dir, 'requirements.txt').toString(),
      label: picked.label,
      cwd: dir,
      folder,
      steps: () => createVenvSteps(dir.fsPath, hasRequirements ? 'requirements.txt' : undefined),
    });
  };

  const status = vscode.window.createStatusBarItem('npmScriptRunner.status', vscode.StatusBarAlignment.Left, 0);
  status.name = 'Script & Dependency Runner';
  const updateStatus = async () => {
    const packages = await scanner.packages();
    if (!packages.length && !installer.missing.length) {
      status.hide();
      return;
    }
    status.command = packages.length ? 'npmScriptRunner.run' : 'npmScriptRunner.install';
    const running = packages.flatMap((p) => p.scripts).filter((s) => runner.isRunning(s.key));
    status.text = running.length
      ? `$(sync~spin) ${running.length === 1 ? running[0].name : `${running.length} scripts`}`
      : packages.length
        ? '$(play) Scripts'
        : '$(warning) Install dependencies';
    status.tooltip = buildHover(packages, runner, installer.missing);
    status.show();
  };

  const register = vscode.commands.registerCommand;
  /** Item commands receive a script key, from the status bar hover or CodeLens. */
  const registerItem = (name: string, handler: (script: ScriptInfo) => unknown) =>
    register(`npmScriptRunner.item.${name}`, async (encoded?: string) => {
      const key = encoded && decodeKey(encoded);
      let script = key ? await scanner.find(key) : undefined;
      if (key && !script) {
        // A script that was just typed is not on disk yet.
        await vscode.workspace.textDocuments
          .find((d) => d.isDirty && d.uri.path.endsWith('/package.json') && key.startsWith(vscode.Uri.joinPath(d.uri, '..').toString() + '#'))
          ?.save();
        scanner.refresh();
        script = await scanner.find(key);
      }
      if (script) {
        return handler(script);
      }
      void vscode.window.showWarningMessage('Script not found in package.json.');
    });

  context.subscriptions.push(
    scanner,
    runner,
    installer,
    generator,
    status,
    register('npmScriptRunner.run', () => showPicker(scanner, runner, 'run', perform)),
    register('npmScriptRunner.debug', () => showPicker(scanner, runner, 'debug', perform)),
    register('npmScriptRunner.rerun', rerun),
    register('npmScriptRunner.stop', stopAny),
    register('npmScriptRunner.install', () => installer.run()),
    register('npmScriptRunner.createVenv', createVenv),
    register('npmScriptRunner.createRequirements', () => generator.run()),
    register('npmScriptRunner.openManifest', async (encoded: string) => {
      const uri = vscode.Uri.parse(decodeKey(encoded));
      const { type } = await vscode.workspace.fs.stat(uri);
      return type & vscode.FileType.Directory
        ? vscode.commands.executeCommand('revealInExplorer', uri)
        : vscode.window.showTextDocument(uri);
    }),
    register('npmScriptRunner.refresh', () => scanner.refresh()),
    registerItem('run', (s) => runner.run(s)),
    registerItem('restart', (s) => runner.rerun(s)),
    registerItem('debug', (s) => runner.debug(s)),
    registerItem('stop', (s) => runner.stop(s.key)),
    vscode.languages.registerCodeLensProvider(
      { language: 'json', scheme: 'file', pattern: '**/package.json' },
      new ScriptCodeLens(scanner, runner),
    ),
    scanner.onDidChange(updateStatus),
    runner.onDidChange(updateStatus),
    installer.onDidChange(updateStatus),
  );
  void updateStatus();

  // Exposed for the integration test.
  return { scanner, runner, installer, buildItems, buildHover };
}
