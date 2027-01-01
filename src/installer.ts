import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { LOCKFILES, matchesWorkspace, parsePackageJson, parsePnpmWorkspace, type PackageManager } from './core.ts';
import { detectManager, listNames, readText, type Scanner } from './scanner.ts';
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
const POPUP_TITLE = `Install dependencies${'\u00a0'.repeat(55)}`;
/** VS Code hides an unanswered popup after about 10 seconds, which frees its place. */
const POPUP_MS = 12_000;

/** A folder where "install" runs, with every package that it covers. */
interface Project {
  root: vscode.Uri;
  folder: vscode.WorkspaceFolder;
  label: string;
  manager: PackageManager;
  args: string[];
  members: Array<{ dir: vscode.Uri; dependencies: string[]; /** Last folder searched for node_modules. */ top: vscode.Uri }>;
}

export interface MissingInstall extends Project {
  /** Declared packages that are not in node_modules. */
  missing: string[];
  hasModules: boolean;
}

const commandOf = ({ manager, args }: Project) => [manager, ...args].join(' ');
const manifestOf = ({ root }: Project) => vscode.Uri.joinPath(root, 'package.json');

/** Finds the monorepo root whose workspace patterns include `dir`, if any. */
async function findWorkspaceRoot(dir: vscode.Uri): Promise<{ root?: vscode.Uri; insidePnpmWorkspace: boolean }> {
  let insidePnpmWorkspace = false;
  let names = await listNames(dir);
  for (let current = dir; !names.has('.git'); ) {
    const parent = vscode.Uri.joinPath(current, '..');
    if (parent.path === current.path) {
      break;
    }
    current = parent;
    names = await listNames(current);
    let patterns: string[] | undefined;
    if (names.has('pnpm-workspace.yaml')) {
      insidePnpmWorkspace = true;
      patterns = parsePnpmWorkspace((await readText(vscode.Uri.joinPath(current, 'pnpm-workspace.yaml'))) ?? '');
    } else if (names.has('package.json')) {
      patterns = parsePackageJson((await readText(vscode.Uri.joinPath(current, 'package.json'))) ?? '').workspaces;
    }
    const relative = dir.path.slice(current.path.replace(/\/?$/, '/').length);
    if (patterns && matchesWorkspace(patterns, relative)) {
      return { root: current, insidePnpmWorkspace };
    }
  }
  return { insidePnpmWorkspace };
}

async function loadProjects(): Promise<Project[]> {
  const exclude = vscode.workspace.getConfiguration('npmScriptRunner').get<string>('exclude') || undefined;
  const uris = await vscode.workspace.findFiles('**/package.json', exclude);
  const projects = new Map<string, Project>();
  await Promise.all(
    uris.map(async (uri) => {
      const folder = vscode.workspace.getWorkspaceFolder(uri);
      const { dependencies } = parsePackageJson((await readText(uri)) ?? '');
      if (!folder || !dependencies.length) {
        return;
      }
      const dir = vscode.Uri.joinPath(uri, '..');
      const workspace = await findWorkspaceRoot(dir);
      const root = workspace.root ?? dir;
      const [names, manager, rootText] = await Promise.all([
        listNames(root),
        detectManager(root),
        readText(vscode.Uri.joinPath(root, 'package.json')),
      ]);
      // A nested package with no lockfile of its own may rely on a parent's node_modules.
      const standalone = workspace.root || LOCKFILES.some(([file]) => names.has(file));
      const key = root.toString();
      let project = projects.get(key);
      if (!project) {
        // pnpm would otherwise install the surrounding workspace instead of this package.
        const ignoreWorkspace = manager === 'pnpm' && !workspace.root && workspace.insidePnpmWorkspace;
        project = {
          root,
          folder,
          label: parsePackageJson(rootText ?? '').name ?? root.path.split('/').pop()!,
          manager,
          args: ['install', ...(ignoreWorkspace && !names.has('pnpm-workspace.yaml') ? ['--ignore-workspace'] : [])],
          members: [],
        };
        projects.set(key, project);
      }
      project.members.push({ dir, dependencies, top: standalone ? root : folder.uri });
    }),
  );
  return [...projects.values()].sort((a, b) => a.root.path.localeCompare(b.root.path));
}

/** Lists folders at most once per scan. */
function createLister() {
  const cache = new Map<string, Promise<Set<string>>>();
  return (path: string): Promise<Set<string>> => {
    let names = cache.get(path);
    if (!names) {
      names = readdir(path).then(
        (list) => new Set(list),
        () => new Set<string>(),
      );
      cache.set(path, names);
    }
    return names;
  };
}

async function inspect(project: Project, list: ReturnType<typeof createLister>): Promise<MissingInstall | undefined> {
  const rootNames = await list(project.root.fsPath);
  // Yarn Plug'n'Play has no node_modules.
  if (!rootNames.has('package.json') || rootNames.has('.pnp.cjs') || rootNames.has('.pnp.js')) {
    return undefined;
  }
  const missing = new Set<string>();
  for (const { dir, dependencies, top } of project.members) {
    const modules: string[] = [];
    for (let current = dir; ; current = vscode.Uri.joinPath(current, '..')) {
      modules.push(join(current.fsPath, 'node_modules'));
      // toString() normalizes the case of Windows drive letters, unlike path.
      if (current.toString() === top.toString() || current.path === '/') {
        break;
      }
    }
    for (const name of dependencies) {
      const [scope, scoped] = name.split('/');
      let found = false;
      for (const path of modules) {
        found ||= scoped ? (await list(join(path, scope))).has(scoped) : (await list(path)).has(name);
      }
      if (!found) {
        missing.add(name);
      }
    }
  }
  return missing.size
    ? { ...project, missing: [...missing].sort(), hasModules: rootNames.has('node_modules') }
    : undefined;
}

/** Scans continuously and offers to install missing dependencies, with one popup per project. */
export class Installer implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  /** Result of the last scan. */
  missing: MissingInstall[] = [];
  private projects?: Promise<Project[]>;
  private signature = '';
  private readonly installing = new Set<string>();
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
    private readonly state: vscode.Memento,
  ) {
    for (const { task } of vscode.tasks.taskExecutions) {
      if (task.definition.type === TASK_TYPE) {
        this.installing.add(task.definition.dir);
      }
    }
    this.disposables.push(
      scanner.onDidChange(() => (this.projects = undefined)),
      vscode.tasks.onDidEndTask(({ execution }) => {
        const { type, dir } = execution.task.definition;
        if (type === TASK_TYPE) {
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
      console.error('NPM Script Runner: dependency scan failed', error);
    }
    if (!this.disposed) {
      this.timer = setTimeout(() => void this.poll(), POLL_MS);
    }
  }

  async scan(): Promise<MissingInstall[]> {
    const loading = (this.projects ??= loadProjects());
    let projects: Project[];
    try {
      projects = await loading;
    } catch (error) {
      this.projects = undefined;
      throw error;
    }
    const list = createLister();
    const results = await Promise.all(projects.map((project) => inspect(project, list)));
    this.update(results.filter((r) => r !== undefined));
    return this.missing;
  }

  private update(missing: MissingInstall[]): void {
    this.missing = missing;
    const signature = JSON.stringify(missing.map((m) => [m.root.toString(), commandOf(m)]));
    // Refreshing the status bar on every scan would disturb its open hover.
    if (signature !== this.signature) {
      this.signature = signature;
      this.changed.fire();
    }
  }

  private prompt(): void {
    const current = new Set(this.missing.map((m) => m.root.toString()));
    for (const key of [...this.asked.keys(), ...this.stable.keys()]) {
      if (!current.has(key)) {
        this.asked.delete(key);
        this.stable.delete(key);
      }
    }
    const muted = this.state.get<string[]>(MUTED_KEY, []);
    for (const target of this.missing) {
      const key = target.root.toString();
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
    const uri = manifestOf(target);
    // Brackets would break the link syntax of notifications.
    const path = vscode.workspace.asRelativePath(uri).replace(/[[\]]/g, '');
    const args = encodeURIComponent(JSON.stringify([encodeKey(uri.toString())]));
    const link = `[${path}](command:npmScriptRunner.openManifest?${args})`;
    const shown = target.missing.slice(0, 3).join(', ');
    const rest = target.missing.length > 3 ? ` and ${target.missing.length - 3} more` : '';
    const message = `${POPUP_TITLE} From\u00a0${link}${target.hasModules ? ` (missing ${shown}${rest})` : ''}`;
    const install = `Run "${commandOf(target)}"`;
    const never = "Don't ask again";
    const key = target.root.toString();
    const timer = setTimeout(() => this.popups.delete(key), POPUP_MS);
    clearTimeout(this.popups.get(key));
    this.popups.set(key, timer);
    const answer = await vscode.window.showInformationMessage(message, install, never);
    clearTimeout(timer);
    if (this.popups.get(key) === timer) {
      this.popups.delete(key);
    }
    if (answer === install) {
      // The popup may be old: VS Code offers no way to close it after an install elsewhere.
      if ((await this.scan()).some((m) => m.root.toString() === key)) {
        await this.install(target);
      } else {
        void vscode.window.showInformationMessage(`Dependencies of ${path} are already installed.`);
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
              label: vscode.workspace.asRelativePath(manifestOf(target)),
              description: commandOf(target),
              picked: true,
              target,
            })),
            { canPickMany: true, placeHolder: 'Select projects to install' },
          );
    await Promise.all((picked ?? []).map(({ target }) => this.install(target)));
  }

  async install(target: Project): Promise<void> {
    const { root, folder, label, manager, args } = target;
    const dir = root.toString();
    if (this.installing.has(dir)) {
      return;
    }
    this.installing.add(dir);
    const task = new vscode.Task(
      { type: TASK_TYPE, dir },
      folder,
      `install (${label})`,
      manager,
      new vscode.ShellExecution(manager, args, { cwd: root.fsPath }),
      [],
    );
    task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, panel: vscode.TaskPanelKind.Dedicated, clear: true };
    try {
      await vscode.tasks.executeTask(task);
    } catch (error) {
      this.installing.delete(dir);
      throw error;
    }
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.popups.forEach((timer) => clearTimeout(timer));
    this.disposables.forEach((d) => d.dispose());
  }
}
