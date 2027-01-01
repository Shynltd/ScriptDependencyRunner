import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import * as vscode from 'vscode';
import { createLister, type DependencySource, type Lister, type MissingInstall } from './dependencies.ts';
import { buildRequirements, localModules, parseImports, thirdParty, type Distribution } from './imports.ts';
import { findVenv, sitePackages, type PythonDependencies } from './pythonDependencies.ts';

const MAX_FILES = 2000;
/** Files that already declare the dependencies of the folder and everything below it. */
const MANIFEST = /^(?:requirements.*\.(?:txt|in)|requirements|pyproject\.toml|setup\.(?:py|cfg)|Pipfile|environment\.ya?ml|(?:uv|poetry|pdm)\.lock)$/;

interface PythonProject {
  dir: vscode.Uri;
  folder: vscode.WorkspaceFolder;
  modules: string[];
}

const parentOf = (uri: vscode.Uri) => vscode.Uri.joinPath(uri, '..');

/** Offers to create requirements.txt for Python code that does not declare its dependencies. */
export class RequirementsGenerator implements DependencySource, vscode.Disposable {
  private projects?: Promise<PythonProject[]>;
  /** Imports per file, so a saved file does not cause all others to be read again. */
  private readonly imports = new Map<string, Promise<string[]>>();
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly python: PythonDependencies) {
    const watcher = vscode.workspace.createFileSystemWatcher(
      '**/{*.py,requirements*.txt,requirements*.in,pyproject.toml,setup.cfg,Pipfile,environment.yml,environment.yaml}',
    );
    const onFile = (uri: vscode.Uri) => {
      if (!/\/(?:node_modules|site-packages)\//.test(uri.path)) {
        this.imports.delete(uri.toString());
        this.projects = undefined;
      }
    };
    this.disposables.push(
      watcher,
      watcher.onDidCreate(onFile),
      watcher.onDidChange(onFile),
      watcher.onDidDelete(onFile),
    );
  }

  invalidate(): void {
    this.projects = undefined;
  }

  async scan(): Promise<MissingInstall[]> {
    return (await this.load()).map((project) => {
      const { dir, folder } = project;
      return {
        key: `${dir}#requirements`,
        manifest: dir,
        cwd: dir,
        folder,
        label: dir.path.split('/').pop()!,
        problem: 'No requirements.txt',
        title: 'Create requirements.txt',
        command: 'create requirements.txt',
        button: 'Create requirements.txt',
        detail: 'from imports',
        missing: ['requirements.txt'],
        steps: async () => {
          await this.create(project);
          return [];
        },
      };
    });
  }

  /** Manual command. */
  async run(): Promise<void> {
    this.invalidate();
    const projects = await this.load();
    if (!projects.length) {
      void vscode.window.showInformationMessage(
        'Nothing to create: no third-party imports were found, or the project already declares its dependencies.',
      );
      return;
    }
    const picked =
      projects.length === 1
        ? { project: projects[0] }
        : await vscode.window.showQuickPick(
            projects.map((project) => ({ label: vscode.workspace.asRelativePath(project.dir, true), project })),
            { placeHolder: 'Folder for the new requirements.txt' },
          );
    if (picked) {
      await this.create(picked.project);
    }
  }

  private load(): Promise<PythonProject[]> {
    const loading = (this.projects ??= this.findProjects());
    loading.catch(() => (this.projects = undefined));
    return loading;
  }

  private async findProjects(): Promise<PythonProject[]> {
    const exclude = vscode.workspace.getConfiguration('npmScriptRunner').get<string>('exclude') || undefined;
    const files = await vscode.workspace.findFiles('**/*.py', exclude, MAX_FILES);
    const list = createLister();
    const projects: PythonProject[] = [];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const own = files.filter((file) => vscode.workspace.getWorkspaceFolder(file)?.index === folder.index);
      const open = await Promise.all(own.map(async (file) => !(await isCovered(parentOf(file), folder, list))));
      const sources = own.filter((_, i) => open[i]);
      if (!sources.length) {
        continue;
      }
      const dir = await findProjectDir(sources, folder, list);
      const prefix = folder.uri.path.replace(/\/?$/, '/').length;
      const imports = await Promise.all(sources.map((file) => this.importsOf(file)));
      const modules = thirdParty(imports.flat(), localModules(own.map((file) => file.path.slice(prefix))));
      if (modules.length) {
        projects.push({ dir, folder, modules });
      }
    }
    return projects;
  }

  private importsOf(file: vscode.Uri): Promise<string[]> {
    const key = file.toString();
    let imports = this.imports.get(key);
    if (!imports) {
      imports = readFile(file.fsPath, 'utf8').then(parseImports, () => []);
      this.imports.set(key, imports);
    }
    return imports;
  }

  private async create({ dir, folder, modules }: PythonProject): Promise<void> {
    const list = createLister();
    const environment = await this.python.findEnvironment(dir, folder, list);
    const distributions = environment ? await readDistributions(environment.prefix, list) : [];
    const file = vscode.Uri.joinPath(dir, 'requirements.txt');
    try {
      // "wx" never overwrites a file that appeared in the meantime.
      await writeFile(file.fsPath, buildRequirements(modules, distributions), { flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        void vscode.window.showErrorMessage(`Could not create requirements.txt: ${(error as Error).message}`);
        return;
      }
    }
    this.invalidate();
    await vscode.window.showTextDocument(file);
  }

  dispose(): void {
    this.disposables.forEach((d) => d.dispose());
  }
}

/** True inside an environment, or when a folder up to the workspace folder declares dependencies. */
async function isCovered(dir: vscode.Uri, folder: vscode.WorkspaceFolder, list: Lister): Promise<boolean> {
  for (let current = dir; ; current = parentOf(current)) {
    for (const name of await list(current.fsPath)) {
      if (name === 'pyvenv.cfg' || name === 'conda-meta' || MANIFEST.test(name)) {
        return true;
      }
    }
    if (current.toString() === folder.uri.toString() || current.path === '/') {
      return false;
    }
  }
}

/**
 * Folder next to the virtual environment, if there is one. Otherwise the deepest folder that
 * contains all files, or its parent if that is a package or "src".
 */
async function findProjectDir(files: vscode.Uri[], folder: vscode.WorkspaceFolder, list: Lister): Promise<vscode.Uri> {
  const root = folder.uri.toString();
  let dir = parentOf(files[0]);
  while (dir.toString() !== root && !files.every((file) => file.path.startsWith(`${dir.path}/`))) {
    dir = parentOf(dir);
  }
  const environment = await findVenv(dir, folder, list);
  if (environment) {
    return vscode.Uri.file(dirname(environment.prefix));
  }
  while (dir.toString() !== root && (dir.path.endsWith('/src') || (await list(dir.fsPath)).has('__init__.py'))) {
    dir = parentOf(dir);
  }
  return dir;
}

async function readDistributions(prefix: string, list: Lister): Promise<Distribution[]> {
  const read = (path: string) => readFile(path, 'utf8').catch(() => '');
  const result: Distribution[] = [];
  for (const site of await sitePackages(prefix, list)) {
    const infos = [...(await list(site))].filter((name) => /\.(?:dist|egg)-info$/.test(name));
    const found = await Promise.all(
      infos.map(async (info) => {
        const [metadata, pkgInfo, record, topLevel] = await Promise.all(
          ['METADATA', 'PKG-INFO', 'RECORD', 'top_level.txt'].map((file) => read(join(site, info, file))),
        );
        const header = metadata || pkgInfo;
        const name = /^Name:\s*(\S+)/m.exec(header)?.[1];
        const files = record
          .split(/\r?\n/)
          .map((line) => line.replace(/^"?(.*?)"?,[^,]*,[^,]*$/, '$1'))
          .filter((path) => /\.(?:py|pyd|so)$/.test(path) && !path.startsWith('..'));
        const tops = topLevel.split(/\r?\n/).filter(Boolean).map((top) => `${top}/`);
        return name
          ? { name, version: /^Version:\s*(\S+)/m.exec(header)?.[1] ?? '', files: files.length ? files : tops }
          : undefined;
      }),
    );
    result.push(...found.filter((d) => d !== undefined));
  }
  return result;
}
