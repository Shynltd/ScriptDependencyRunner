import * as vscode from 'vscode';
import { createLister, type DependencySource, type InstallStep, type MissingInstall } from './dependencies.ts';
import type { Scanner } from './scanner.ts';
import { encodeKey } from './ui.ts';

const TASK_TYPE = 'npmScriptRunnerInstall';
const MUTED_KEY = 'installMutedRoots';
/** Pause between two scans. */
const POLL_MS = 1500;
/** Scans that must agree before asking, so an install in progress is not reported at once. */
const STABLE_SCANS = 2;
/** VS Code shows at most three popups and sends the rest straight to the bell. */
const MAX_POPUPS = 3;
/**
 * Popups have no title and ignore line breaks, so the first line is padded with
 * non-breaking spaces until the rest of the message wraps to the second line.
 */
const TITLE_PADDING = '\u00a0'.repeat(55);
/** VS Code hides an unanswered popup after about 10 seconds, which frees its place. */
const POPUP_MS = 12_000;

/** The workspace folder itself has no relative path, so its name is used. */
const pathOf = ({ manifest, folder }: MissingInstall) =>
  manifest.toString() === folder.uri.toString() ? folder.name : vscode.workspace.asRelativePath(manifest);

/** Scans continuously and offers to install missing dependencies, with one popup per project. */
export class Installer implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  /** Result of the last scan. */
  missing: MissingInstall[] = [];
  private signature = '';
  private readonly installing = new Set<string>();
  private readonly restored = new Set<string>();
  /** How many scans in a row reported the same missing packages. */
  private readonly stable = new Map<string, { missing: string; scans: number }>();
  /** Packages the user was already told about. Forgotten once the project is installed. */
  private readonly asked = new Map<string, Set<string>>();
  /** Popups that are probably on screen. Projects beyond the limit wait for a later scan. */
  private readonly popups = new Map<string, NodeJS.Timeout>();
  private timer?: NodeJS.Timeout;
  private disposed = false;
  private readonly disposables: vscode.Disposable[] = [this.changed];

  constructor(
    scanner: Scanner,
    private readonly sources: DependencySource[],
    private readonly state: vscode.Memento,
  ) {
    for (const { task } of vscode.tasks.taskExecutions) {
      if (task.definition.type === TASK_TYPE) {
        this.installing.add(task.definition.dir);
        this.restored.add(task.definition.dir);
      }
    }
    this.disposables.push(
      scanner.onDidChange(() => sources.forEach((source) => source.invalidate())),
      // Installations started before a window reload. Others are handled by install().
      vscode.tasks.onDidEndTask(({ execution }) => {
        const { type, dir } = execution.task.definition;
        if (type === TASK_TYPE && this.restored.delete(dir)) {
          this.installing.delete(dir);
          this.stable.delete(dir);
        }
      }),
    );
    void this.poll();
  }

  private async poll(): Promise<void> {
    try {
      if (vscode.workspace.getConfiguration('npmScriptRunner').get('checkDependencies', true)) {
        await this.scan();
        this.prompt();
      } else {
        this.update([]);
      }
    } catch (error) {
      console.error('Script & Dependency Runner: dependency scan failed', error);
    }
    if (!this.disposed) {
      this.timer = setTimeout(() => void this.poll(), POLL_MS);
    }
  }

  async scan(): Promise<MissingInstall[]> {
    const list = createLister();
    this.update((await Promise.all(this.sources.map((source) => source.scan(list)))).flat());
    return this.missing;
  }

  private update(missing: MissingInstall[]): void {
    this.missing = missing;
    const signature = JSON.stringify(missing.map((m) => [m.key, m.command]));
    // Refreshing the status bar on every scan would disturb its open hover.
    if (signature !== this.signature) {
      this.signature = signature;
      this.changed.fire();
    }
  }

  private prompt(): void {
    const current = new Set(this.missing.map((m) => m.key));
    for (const key of [...this.asked.keys(), ...this.stable.keys()]) {
      if (!current.has(key)) {
        this.asked.delete(key);
        this.stable.delete(key);
      }
    }
    const muted = this.state.get<string[]>(MUTED_KEY, []);
    for (const target of this.missing) {
      const { key } = target;
      const missing = target.missing.join();
      const previous = this.stable.get(key);
      const scans = previous?.missing === missing ? previous.scans + 1 : 1;
      this.stable.set(key, { missing, scans });
      const asked = this.asked.get(key);
      const isNews = !asked || target.missing.some((name) => !asked.has(name));
      const hasRoom = this.popups.size < MAX_POPUPS;
      if (hasRoom && scans >= STABLE_SCANS && isNews && !muted.includes(key) && !this.installing.has(key)) {
        this.asked.set(key, new Set([...(asked ?? []), ...target.missing]));
        void this.ask(target);
      }
    }
  }

  private async ask(target: MissingInstall): Promise<void> {
    const { key, manifest, title, detail, button } = target;
    // Brackets would break the link syntax of notifications.
    const path = pathOf(target).replace(/[[\]]/g, '');
    const args = encodeURIComponent(JSON.stringify([encodeKey(manifest.toString())]));
    const link = `[${path}](command:npmScriptRunner.openManifest?${args})`;
    const message = `${title}${TITLE_PADDING} From\u00a0${link}${detail ? ` (${detail})` : ''}`;
    const never = "Don't ask again";
    const timer = setTimeout(() => this.popups.delete(key), POPUP_MS);
    clearTimeout(this.popups.get(key));
    this.popups.set(key, timer);
    const answer = await vscode.window.showInformationMessage(message, button, never);
    clearTimeout(timer);
    if (this.popups.get(key) === timer) {
      this.popups.delete(key);
    }
    if (answer === button) {
      // The popup may be old: VS Code offers no way to close it after an install elsewhere.
      const current = (await this.scan()).find((m) => m.key === key);
      if (current) {
        await this.install(current);
      } else {
        void vscode.window.showInformationMessage(`Nothing left to do for ${path}.`);
      }
    } else if (answer === never) {
      await this.state.update(MUTED_KEY, [...new Set([...this.state.get<string[]>(MUTED_KEY, []), key])]);
    }
  }

  /** Manual command. Also turns muted popups back on. */
  async run(): Promise<void> {
    await this.state.update(MUTED_KEY, undefined);
    const missing = await this.scan();
    if (!missing.length) {
      void vscode.window.showInformationMessage('Dependencies are already installed.');
      return;
    }
    const picked =
      missing.length === 1
        ? [{ target: missing[0] }]
        : await vscode.window.showQuickPick(
            missing.map((target) => ({
              label: pathOf(target),
              description: target.command,
              picked: true,
              target,
            })),
            { canPickMany: true, placeHolder: 'Select projects to install' },
          );
    await Promise.all((picked ?? []).map(({ target }) => this.install(target)));
  }

  /** Runs every step in order and stops at the first failure. Resolves to true if all succeeded. */
  async install(target: Pick<MissingInstall, 'key' | 'label' | 'cwd' | 'folder' | 'steps'>): Promise<boolean> {
    const { key } = target;
    if (this.installing.has(key)) {
      return false;
    }
    this.installing.add(key);
    try {
      for (const step of (await target.steps()) ?? []) {
        if ((await this.runStep(target, step)) !== 0) {
          return false;
        }
      }
      return true;
    } finally {
      this.installing.delete(key);
      this.stable.delete(key);
    }
  }

  /** Resolves to the exit code, or undefined if the process was stopped or did not start. */
  private async runStep(
    { key, label, cwd, folder }: Pick<MissingInstall, 'key' | 'label' | 'cwd' | 'folder'>,
    { name, command, args, shell }: InstallStep,
  ): Promise<number | undefined> {
    const options = { cwd: cwd.fsPath };
    const task = new vscode.Task(
      { type: TASK_TYPE, dir: key, step: name },
      folder,
      `${name} (${label})`,
      'install',
      shell ? new vscode.ShellExecution(command, args, options) : new vscode.ProcessExecution(command, args, options),
      [],
    );
    task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, panel: vscode.TaskPanelKind.Dedicated, clear: true };
    const isOurs = ({ definition }: vscode.Task) =>
      definition.type === TASK_TYPE && definition.dir === key && definition.step === name;
    const listeners: vscode.Disposable[] = [];
    try {
      return await new Promise<number | undefined>((resolve, reject) => {
        let exitCode: number | undefined;
        listeners.push(
          vscode.tasks.onDidEndTaskProcess((e) => {
            if (isOurs(e.execution.task)) {
              exitCode = e.exitCode;
            }
          }),
          vscode.tasks.onDidEndTask((e) => {
            if (isOurs(e.execution.task)) {
              resolve(exitCode);
            }
          }),
        );
        vscode.tasks.executeTask(task).then(undefined, reject);
      });
    } finally {
      listeners.forEach((l) => l.dispose());
    }
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.popups.forEach((timer) => clearTimeout(timer));
    this.disposables.forEach((d) => d.dispose());
  }
}
