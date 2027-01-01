import * as vscode from 'vscode';
import { buildRunArgs, pushRecent } from './core.ts';
import { scriptKey, type ScriptInfo } from './scanner.ts';

const TASK_TYPE = 'npmScriptRunner';
const RECENT_KEY = 'recentScripts';

const keyOf = (task: vscode.Task): string | undefined =>
  task.definition.type === TASK_TYPE ? scriptKey(task.definition.dir, task.definition.script) : undefined;

/** Runs scripts as VS Code tasks and tracks which ones are running. */
export class Runner implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private readonly running = new Map<string, vscode.TaskExecution>();
  private readonly failed = new Set<string>();
  private readonly lastArgs = new Map<string, string[]>();
  private readonly disposables: vscode.Disposable[] = [this.changed];

  constructor(private readonly state: vscode.Memento) {
    // Tasks can outlive a window reload.
    for (const execution of vscode.tasks.taskExecutions) {
      const key = keyOf(execution.task);
      if (key) {
        this.running.set(key, execution);
      }
    }
    this.disposables.push(
      vscode.tasks.onDidStartTask(({ execution }) => {
        const key = keyOf(execution.task);
        if (key) {
          this.running.set(key, execution);
          this.failed.delete(key);
          this.changed.fire();
        }
      }),
      vscode.tasks.onDidEndTaskProcess(({ execution, exitCode }) => {
        const key = keyOf(execution.task);
        // exitCode is undefined when the user terminated the task.
        if (key && exitCode) {
          this.failed.add(key);
          this.changed.fire();
        }
      }),
      vscode.tasks.onDidEndTask(({ execution }) => {
        const key = keyOf(execution.task);
        if (key && this.running.delete(key)) {
          this.changed.fire();
        }
      }),
    );
  }

  get recent(): string[] {
    return this.state.get<string[]>(RECENT_KEY, []);
  }

  isRunning(key: string): boolean {
    return this.running.has(key);
  }

  hasFailed(key: string): boolean {
    return this.failed.has(key);
  }

  /** Runs the script, restarting it if it is already running. */
  async run(script: ScriptInfo, args: string[] = []): Promise<void> {
    if (!(await this.stop(script.key))) {
      void vscode.window.showErrorMessage(`Script "${script.name}" did not stop, so it was not restarted.`);
      return;
    }
    const { pkg } = script;
    const quoted = buildRunArgs(pkg.manager, script.name, args).map((value) =>
      // PowerShell swallows a bare "--", and script names may contain shell characters.
      /^[\w:./-]+$/.test(value) && value !== '--' ? value : { value, quoting: vscode.ShellQuoting.Strong },
    );
    const task = new vscode.Task(
      { type: TASK_TYPE, script: script.name, dir: pkg.dir.toString() },
      pkg.folder,
      pkg.relativeDir ? `${script.name} (${pkg.label})` : script.name,
      pkg.manager,
      new vscode.ShellExecution(pkg.manager, quoted, { cwd: pkg.dir.fsPath }),
      [],
    );
    task.presentationOptions = {
      reveal: vscode.TaskRevealKind.Always,
      panel: vscode.TaskPanelKind.Dedicated,
      clear: true,
    };
    this.lastArgs.set(script.key, args);
    await this.remember(script.key);
    await vscode.tasks.executeTask(task);
  }

  rerun(script: ScriptInfo): Promise<void> {
    return this.run(script, this.lastArgs.get(script.key));
  }

  async debug(script: ScriptInfo): Promise<void> {
    const { pkg, name } = script;
    await this.remember(script.key);
    await vscode.debug.startDebugging(pkg.folder, {
      type: 'node-terminal',
      request: 'launch',
      name: `Debug ${name}`,
      command: `${pkg.manager} run ${/^[\w:./-]+$/.test(name) ? name : JSON.stringify(name)}`,
      cwd: pkg.dir.fsPath,
    });
  }

  /** Resolves to true once the script is no longer running. */
  stop(key: string): Promise<boolean> {
    const execution = this.running.get(key);
    if (!execution) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const finish = (stopped: boolean) => {
        clearTimeout(timer);
        listener.dispose();
        resolve(stopped);
      };
      const timer = setTimeout(() => finish(!this.running.has(key)), 5000);
      const listener = vscode.tasks.onDidEndTask((e) => {
        if (keyOf(e.execution.task) === key) {
          finish(true);
        }
      });
      execution.terminate();
    });
  }

  private async remember(key: string): Promise<void> {
    await this.state.update(RECENT_KEY, pushRecent(this.recent, key));
    this.changed.fire();
  }

  dispose(): void {
    this.disposables.forEach((d) => d.dispose());
  }
}
