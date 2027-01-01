import { join } from 'node:path';
import * as vscode from 'vscode';
import { LOCKFILES, matchesWorkspace, parsePackageJson, parsePnpmWorkspace, type PackageManager } from './core.ts';
import { summarizeMissing, type DependencySource, type Lister, type MissingInstall } from './dependencies.ts';
import { detectManager, listNames, readText } from './scanner.ts';

/** A folder where "install" runs, with every package that it covers. */
interface Project {
  root: vscode.Uri;
  folder: vscode.WorkspaceFolder;
  label: string;
  manager: PackageManager;
  args: string[];
  members: Array<{ dir: vscode.Uri; dependencies: string[]; /** Last folder searched for node_modules. */ top: vscode.Uri }>;
}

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

async function inspect(project: Project, list: Lister): Promise<MissingInstall | undefined> {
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
  if (!missing.size) {
    return undefined;
  }
  const { root, folder, label, manager, args } = project;
  const names = [...missing].sort();
  const command = [manager, ...args].join(' ');
  return {
    key: root.toString(),
    manifest: vscode.Uri.joinPath(root, 'package.json'),
    cwd: root,
    folder,
    label,
    problem: 'Dependencies not installed',
    title: 'Install dependencies',
    command,
    button: `Run "${command}"`,
    detail: rootNames.has('node_modules') ? summarizeMissing(names) : undefined,
    missing: names,
    steps: async () => [{ name: 'install', command: manager, args, shell: true }],
  };
}

/** Dependencies declared in package.json files. */
export class NodeDependencies implements DependencySource {
  private projects?: Promise<Project[]>;

  invalidate(): void {
    this.projects = undefined;
  }

  async scan(list: Lister): Promise<MissingInstall[]> {
    const loading = (this.projects ??= loadProjects());
    try {
      const results = await Promise.all((await loading).map((project) => inspect(project, list)));
      return results.filter((r) => r !== undefined);
    } catch (error) {
      this.projects = undefined;
      throw error;
    }
  }
}
