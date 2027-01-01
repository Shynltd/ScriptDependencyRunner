import * as vscode from 'vscode';
import { parsePackageJson, splitArgs } from './core.ts';
import { Scanner, type ScriptInfo } from './scanner.ts';
import { Installer } from './installer.ts';
import { Runner } from './runner.ts';
import { ScriptCodeLens, buildHover, buildItems, decodeKey, showPicker } from './ui.ts';

export function activate(context: vscode.ExtensionContext) {
  const scanner = new Scanner();
  const runner = new Runner(context.workspaceState);
  const installer = new Installer(scanner, context.workspaceState);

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

  const status = vscode.window.createStatusBarItem('npmScriptRunner.status', vscode.StatusBarAlignment.Left, 0);
  status.name = 'NPM Script Runner';
  status.command = 'npmScriptRunner.run';
  const updateStatus = async () => {
    const packages = await scanner.packages();
    if (!packages.length) {
      status.hide();
      return;
    }
    const running = packages.flatMap((p) => p.scripts).filter((s) => runner.isRunning(s.key));
    status.text = running.length
      ? `$(sync~spin) ${running.length === 1 ? running[0].name : `${running.length} scripts`}`
      : '$(play) Scripts';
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
    status,
    register('npmScriptRunner.run', () => showPicker(scanner, runner, 'run', perform)),
    register('npmScriptRunner.debug', () => showPicker(scanner, runner, 'debug', perform)),
    register('npmScriptRunner.rerun', rerun),
    register('npmScriptRunner.stop', stopAny),
    register('npmScriptRunner.install', () => installer.run()),
    register('npmScriptRunner.openManifest', (encoded: string) =>
      vscode.window.showTextDocument(vscode.Uri.parse(decodeKey(encoded))),
    ),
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
