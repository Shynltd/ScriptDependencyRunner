import * as vscode from 'vscode';
import { parsePackageJson } from './core.ts';
import { scriptKey, type PackageInfo, type Scanner, type ScriptInfo } from './scanner.ts';
import type { MissingInstall } from './dependencies.ts';
import type { Runner } from './runner.ts';

interface ScriptItem extends vscode.QuickPickItem {
  script?: ScriptInfo;
}

type ItemAction = 'run' | 'debug' | 'args' | 'stop' | 'open';
interface ActionButton extends vscode.QuickInputButton {
  action: ItemAction;
}

const button = (action: ItemAction, icon: string, tooltip: string): ActionButton => ({
  action,
  iconPath: new vscode.ThemeIcon(icon),
  tooltip,
});
const RUN = button('run', 'play', 'Run');
const DEBUG = button('debug', 'debug-alt', 'Debug');
const ARGS = button('args', 'terminal', 'Run with Arguments...');
const STOP = button('stop', 'debug-stop', 'Stop');
const OPEN = button('open', 'go-to-file', 'Go to Definition');

/** Items for the search box: recently used scripts first, then grouped by package. */
export function buildItems(packages: PackageInfo[], runner: Runner, mode: 'run' | 'debug'): ScriptItem[] {
  const toItem = (script: ScriptInfo): ScriptItem => {
    const running = runner.isRunning(script.key);
    return {
      label: `$(${running ? 'sync~spin' : mode === 'debug' ? 'debug-alt' : 'play'}) ${script.name}`,
      description: packages.length > 1 ? `${script.pkg.label} · ${script.command}` : script.command,
      buttons: [...(running ? [STOP] : []), mode === 'run' ? DEBUG : RUN, ARGS, OPEN],
      script,
    };
  };
  const separator = (label: string): ScriptItem => ({ label, kind: vscode.QuickPickItemKind.Separator });

  const byKey = new Map(packages.flatMap((p) => p.scripts).map((s) => [s.key, s]));
  const recent = runner.recent.map((key) => byKey.get(key)).filter((s) => s !== undefined);
  const recentKeys = new Set(recent.map((s) => s.key));

  const items = recent.length ? [separator('recently used'), ...recent.map(toItem)] : [];
  for (const pkg of packages) {
    const rest = pkg.scripts.filter((s) => !recentKeys.has(s.key));
    if (rest.length) {
      const where = pkg.relativeDir && pkg.relativeDir !== pkg.label ? ` (${pkg.relativeDir})` : '';
      items.push(separator(pkg.label + where), ...rest.map(toItem));
    }
  }
  return items;
}

export async function showPicker(
  scanner: Scanner,
  runner: Runner,
  mode: 'run' | 'debug',
  perform: (action: ItemAction, script: ScriptInfo) => unknown,
): Promise<void> {
  const picker = vscode.window.createQuickPick<ScriptItem>();
  picker.placeholder = mode === 'run' ? 'Search a script to run' : 'Search a script to debug';
  picker.matchOnDescription = true;
  picker.busy = true;
  const act = (action: ItemAction, script?: ScriptInfo) => {
    if (script) {
      picker.hide();
      void perform(action, script);
    }
  };
  picker.onDidAccept(() => act(mode, picker.selectedItems[0]?.script));
  picker.onDidTriggerItemButton((e) => act((e.button as ActionButton).action, e.item.script));
  let hidden = false;
  picker.onDidHide(() => {
    hidden = true;
    picker.dispose();
  });
  picker.show();
  const packages = await scanner.packages();
  if (!hidden) {
    picker.items = buildItems(packages, runner, mode);
    picker.busy = false;
    if (!packages.length) {
      picker.placeholder = 'No package.json scripts found in this workspace';
    }
  }
}

/**
 * Script key as a command argument. Base64url, because VS Code decodes command links
 * twice, which would corrupt the percent-encoded URI inside the key.
 */
export const encodeKey = (key: string) => Buffer.from(key).toString('base64url');
export const decodeKey = (encoded: string) => Buffer.from(encoded, 'base64url').toString();

const MAX_HOVER_SCRIPTS = 100;
const MAX_HOVER_COMMAND = 60;

/** Encodes everything markdown or theme icons could interpret, so names show literally. */
const escapeText = (text: string) =>
  text.replace(/[^\p{L}\p{N}]/gu, (char) => (/\s/.test(char) ? '&nbsp;' : `&#${char.codePointAt(0)};`));

/** Status bar hover: one row per script with its action buttons. */
export function buildHover(packages: PackageInfo[], runner: Runner, missing: MissingInstall[] = []): vscode.MarkdownString {
  const link = (icon: string, tooltip: string, action: string, key: string) => {
    const args = encodeURIComponent(JSON.stringify([encodeKey(key)]));
    return `[$(${icon})](command:npmScriptRunner.item.${action}?${args} "${tooltip}")`;
  };
  const rows: string[] = [];
  let count = 0;
  for (const pkg of packages) {
    const scripts = pkg.scripts.slice(0, MAX_HOVER_SCRIPTS - count);
    if (!scripts.length) {
      break;
    }
    count += scripts.length;
    rows.push(`| **${escapeText(pkg.label)}** | | | |`);
    if (rows.length === 1) {
      rows.push('|:--|:-:|:-:|:--|');
    }
    for (const { key, name, command } of scripts) {
      const running = runner.isRunning(key);
      const icon = running ? '$(sync~spin) ' : runner.hasFailed(key) ? '$(error) ' : '';
      const buttons = running
        ? [link('debug-restart', 'Restart', 'restart', key), link('debug-stop', 'Stop', 'stop', key)]
        : [link('play', 'Run', 'run', key), link('debug-alt', 'Debug', 'debug', key)];
      const summary = command.length > MAX_HOVER_COMMAND ? `${command.slice(0, MAX_HOVER_COMMAND - 1)}…` : command;
      const description = `<span style="color:var(--vscode-descriptionForeground);">${escapeText(summary)}</span>`;
      rows.push(`| ${icon}${escapeText(name)}&nbsp;&nbsp;&nbsp; | ${buttons.join(' | &nbsp;&nbsp;')} | &nbsp;&nbsp;&nbsp;${description} |`);
    }
  }
  const total = packages.reduce((sum, p) => sum + p.scripts.length, 0);
  const more = total > count ? `${total - count} more: ` : '';
  const commands = [...new Set(missing.map((m) => m.command))];
  const install = missing.length
    ? `$(warning) ${[...new Set(missing.map((m) => m.problem))].join(', ')} &nbsp;[$(cloud-download) ${commands.length === 1 ? escapeText(commands[0]) : 'Install...'}](command:npmScriptRunner.install)\n\n`
    : '';
  const search = count ? `${rows.join('\n')}\n\n${more}[$(search) Search scripts...](command:npmScriptRunner.run)` : '';
  const hover = new vscode.MarkdownString(
    install + search,
    true,
  );
  hover.supportHtml = true; // Only for the muted color; all script text is escaped.
  hover.isTrusted = {
    enabledCommands: ['run', 'install', 'item.run', 'item.debug', 'item.restart', 'item.stop'].map((c) => `npmScriptRunner.${c}`),
  };
  return hover;
}

export class ScriptCodeLens implements vscode.CodeLensProvider {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.changed.event;

  constructor(
    scanner: Scanner,
    private readonly runner: Runner,
  ) {
    scanner.onDidChange(() => this.changed.fire());
    runner.onDidChange(() => this.changed.fire());
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const enabled = vscode.workspace.getConfiguration('npmScriptRunner', document).get('codeLens', true);
    if (!enabled || document.uri.path.includes('/node_modules/')) {
      return [];
    }
    const dir = vscode.Uri.joinPath(document.uri, '..');
    return parsePackageJson(document.getText()).scripts.flatMap(({ name, offset }) => {
      const position = document.positionAt(offset);
      const range = new vscode.Range(position, position);
      const key = scriptKey(dir, name);
      const lens = (title: string, action: string) =>
        new vscode.CodeLens(range, { title, command: `npmScriptRunner.item.${action}`, arguments: [encodeKey(key)] });
      return this.runner.isRunning(key)
        ? [lens('$(debug-restart) Restart', 'restart'), lens('$(debug-stop) Stop', 'stop')]
        : [lens('$(play) Run', 'run')];
    });
  }
}
