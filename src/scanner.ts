import * as vscode from 'vscode';
import { LOCKFILES, parsePackageJson, type PackageManager } from './core.ts';

export interface PackageInfo {
  kind: 'package';
  uri: vscode.Uri;
  dir: vscode.Uri;
  folder: vscode.WorkspaceFolder;
  label: string;
  /** Path of the package folder relative to the workspace, '' at the root. */
  relativeDir: string;
  manager: PackageManager;
  scripts: ScriptInfo[];
}

export interface ScriptInfo {
  kind: 'script';
  key: string;
  name: string;
  command: string;
  pkg: PackageInfo;
}

export const scriptKey = (dir: vscode.Uri | string, name: string) => `${dir.toString()}#${name}`;

const config = (scope?: vscode.Uri) => vscode.workspace.getConfiguration('npmScriptRunner', scope);

export async function readText(uri: vscode.Uri): Promise<string | undefined> {
  try {
    return new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
  } catch {
    return undefined;
  }
}

export async function listNames(dir: vscode.Uri): Promise<Set<string>> {
  try {
    return new Set((await vscode.workspace.fs.readDirectory(dir)).map(([name]) => name));
  } catch {
    return new Set();
  }
}

/** Walks up from the package folder; stops at the repository root. */
export async function detectManager(dir: vscode.Uri): Promise<PackageManager> {
  const configured = config(dir).get<string>('packageManager', 'auto');
  if (configured !== 'auto') {
    return configured as PackageManager;
  }
  for (let current = dir; ; ) {
    const text = await readText(vscode.Uri.joinPath(current, 'package.json'));
    const declared = text && parsePackageJson(text).packageManager;
    if (declared) {
      return declared;
    }
    const names = await listNames(current);
    const lock = LOCKFILES.find(([file]) => names.has(file));
    if (lock) {
      return lock[1];
    }
    if (names.has('pnpm-workspace.yaml')) {
      return 'pnpm';
    }
    const parent = vscode.Uri.joinPath(current, '..');
    if (names.has('.git') || parent.path === current.path) {
      return 'npm';
    }
    current = parent;
  }
}

async function loadPackage(uri: vscode.Uri): Promise<PackageInfo | undefined> {
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  const text = await readText(uri);
  if (!folder || text === undefined) {
    return undefined;
  }
  const parsed = parsePackageJson(text);
  if (!parsed.scripts.length) {
    return undefined;
  }
  const dir = vscode.Uri.joinPath(uri, '..');
  const relativeDir = dir.path.slice(folder.uri.path.length).replace(/^\//, '');
  const pkg: PackageInfo = {
    kind: 'package',
    uri,
    dir,
    folder,
    label: parsed.name ?? (relativeDir || folder.name),
    relativeDir,
    manager: await detectManager(dir),
    scripts: [],
  };
  pkg.scripts = parsed.scripts.map(({ name, command }) => ({
    kind: 'script',
    key: scriptKey(dir, name),
    name,
    command,
    pkg,
  }));
  return pkg;
}

export class Scanner implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private cache?: Promise<PackageInfo[]>;
  private timer?: NodeJS.Timeout;
  private readonly disposables: vscode.Disposable[] = [this.changed];

  constructor() {
    const watcher = vscode.workspace.createFileSystemWatcher(
      `**/{package.json,pnpm-workspace.yaml,requirements.txt,${LOCKFILES.map(([file]) => file).join(',')}}`,
    );
    const onFile = (uri: vscode.Uri) => {
      // Installing dependencies touches thousands of package.json files.
      if (!uri.path.includes('/node_modules/')) {
        this.refreshSoon();
      }
    };
    this.disposables.push(
      watcher,
      watcher.onDidCreate(onFile),
      watcher.onDidChange(onFile),
      watcher.onDidDelete(onFile),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.refresh()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('npmScriptRunner')) {
          this.refresh();
        }
      }),
    );
  }

  packages(): Promise<PackageInfo[]> {
    return (this.cache ??= this.scan());
  }

  async find(key: string): Promise<ScriptInfo | undefined> {
    return (await this.packages()).flatMap((p) => p.scripts).find((s) => s.key === key);
  }

  refresh(): void {
    clearTimeout(this.timer);
    this.cache = undefined;
    this.changed.fire();
  }

  private refreshSoon(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.refresh(), 300);
  }

  private async scan(): Promise<PackageInfo[]> {
    const uris = await vscode.workspace.findFiles('**/package.json', config().get<string>('exclude') || undefined);
    const packages = (await Promise.all(uris.map(loadPackage))).filter((p) => p !== undefined);
    return packages.sort(
      (a, b) => a.folder.index - b.folder.index || a.relativeDir.localeCompare(b.relativeDir),
    );
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.disposables.forEach((d) => d.dispose());
  }
}
