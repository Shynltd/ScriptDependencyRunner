import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import * as vscode from 'vscode';
import {
  summarizeMissing,
  type DependencySource,
  type InstallStep,
  type Lister,
  type MissingInstall,
} from './dependencies.ts';
import { decodeText, isSatisfied, parseInstalled, parseRequirements, type Requirement } from './requirements.ts';

const isWindows = process.platform === 'win32';
const VENV_NAMES = ['.venv', 'venv', 'env', '.env'];
export const NEW_VENV = '.venv';
/** Files of tools that manage their own environment, so pip must not interfere. */
const OTHER_TOOLS = ['uv.lock', 'poetry.lock', 'pdm.lock', 'Pipfile'];

interface Environment {
  /** Folder of the environment. */
  prefix: string;
  python: string;
}

const pythonIn = (prefix: string) => join(prefix, ...(isWindows ? ['Scripts', 'python.exe'] : ['bin', 'python']));

/** The part of the API of the Python extension (ms-python.python) that is used here. */
interface PythonApi {
  environments?: {
    getActiveEnvironmentPath(resource?: vscode.Uri): { id: string; path: string };
    resolveEnvironment(
      path: unknown,
    ): Promise<{ environment?: unknown; executable: { uri?: vscode.Uri; sysPrefix?: string } } | undefined>;
  };
}

/** Virtual or conda environment selected in the Python extension. A global interpreter does not count. */
async function findSelectedEnvironment(resource: vscode.Uri): Promise<Environment | undefined> {
  try {
    const extension = vscode.extensions.getExtension<PythonApi>('ms-python.python');
    const environments = extension && (await extension.activate()).environments;
    const resolved = await environments?.resolveEnvironment(environments.getActiveEnvironmentPath(resource));
    const { uri, sysPrefix } = resolved?.executable ?? {};
    return resolved?.environment && uri && sysPrefix ? { prefix: sysPrefix, python: uri.fsPath } : undefined;
  } catch {
    return undefined;
  }
}

/** Nearest virtual environment, from `dir` up to the workspace folder. */
export async function findVenv(
  dir: vscode.Uri,
  folder: vscode.WorkspaceFolder,
  list: Lister,
): Promise<Environment | undefined> {
  for (let current = dir; ; current = vscode.Uri.joinPath(current, '..')) {
    const names = await list(current.fsPath);
    for (const name of VENV_NAMES) {
      const prefix = join(current.fsPath, name);
      if (names.has(name) && (await list(prefix)).has('pyvenv.cfg')) {
        return { prefix, python: pythonIn(prefix) };
      }
    }
    // toString() normalizes the case of Windows drive letters, unlike path.
    if (current.toString() === folder.uri.toString() || current.path === '/') {
      return undefined;
    }
  }
}

async function readRequirements(file: string, seen = new Set<string>()): Promise<Requirement[]> {
  if (seen.has(file)) {
    return [];
  }
  seen.add(file);
  const bytes = await readFile(file).catch(() => undefined);
  if (!bytes) {
    return [];
  }
  const { requirements, includes } = parseRequirements(decodeText(bytes));
  for (const include of includes) {
    requirements.push(...(await readRequirements(resolve(dirname(file), include), seen)));
  }
  return requirements;
}

export async function sitePackages(prefix: string, list: Lister): Promise<string[]> {
  return isWindows
    ? [join(prefix, 'Lib', 'site-packages')]
    : [...(await list(join(prefix, 'lib')))]
        .filter((name) => name.startsWith('python'))
        .map((name) => join(prefix, 'lib', name, 'site-packages'));
}

async function listInstalled(prefix: string, list: Lister): Promise<Map<string, string>> {
  const names = await Promise.all((await sitePackages(prefix, list)).map(list));
  return parseInstalled(names.flatMap((set) => [...set]));
}

const run = (command: string, args: string[]) =>
  new Promise<string>((done) => {
    // Resolves to '' on failure: the Microsoft Store placeholder exits with an error, for example.
    execFile(command, args, { timeout: 8000, windowsHide: true }, (error, stdout) => done(error ? '' : stdout));
  });

/** Python interpreters on this computer, without duplicates. */
async function findInterpreters(): Promise<Array<{ path: string; version: string }>> {
  const commands = isWindows
    ? ['python', 'python3', ...[...(await run('py', ['-0p'])).matchAll(/[A-Za-z]:\\.*\.exe/g)].map((m) => m[0])]
    : ['python3', 'python', ...[9, 10, 11, 12, 13, 14, 15].map((minor) => `python3.${minor}`)];
  // _base_executable leaves a virtual environment that happens to be active.
  const script =
    'import sys; print(sys.version_info[0]); print(sys.version.split()[0]); print(getattr(sys, "_base_executable", sys.executable))';
  const found = new Map<string, { path: string; version: string }>();
  for (const output of await Promise.all(commands.map((command) => run(command, ['-c', script])))) {
    const [major, version, path] = output.trim().split(/\r?\n/);
    if (major === '3' && path) {
      const key = isWindows ? path.toLowerCase() : path;
      found.set(key, found.get(key) ?? { path, version });
    }
  }
  return [...found.values()];
}

/** Asks which Python to use when there are several. Resolves to undefined if there is none or on cancel. */
export async function chooseInterpreter(): Promise<string | undefined> {
  const interpreters = await findInterpreters();
  if (!interpreters.length) {
    const download = 'Download Python';
    const answer = await vscode.window.showErrorMessage('Python 3 was not found on this computer.', download);
    if (answer === download) {
      void vscode.env.openExternal(vscode.Uri.parse('https://www.python.org/downloads/'));
    }
    return undefined;
  }
  if (interpreters.length === 1) {
    return interpreters[0].path;
  }
  const picked = await vscode.window.showQuickPick(
    interpreters.map(({ path, version }) => ({ label: `Python ${version}`, description: path, path })),
    { placeHolder: 'Select the Python version for the virtual environment' },
  );
  return picked?.path;
}

/** Creates .venv in `dir` and installs requirements.txt into it, if given. */
export async function createVenvSteps(dir: string, requirements?: string): Promise<InstallStep[] | undefined> {
  const python = await chooseInterpreter();
  if (!python) {
    return undefined;
  }
  const steps: InstallStep[] = [{ name: 'create venv', command: python, args: ['-m', 'venv', NEW_VENV] }];
  if (requirements) {
    steps.push({
      name: 'pip install',
      command: pythonIn(join(dir, NEW_VENV)),
      args: ['-m', 'pip', 'install', '-r', requirements],
    });
  }
  return steps;
}

/** Dependencies declared in requirements.txt files. */
export class PythonDependencies implements DependencySource {
  private files?: Thenable<vscode.Uri[]>;
  private readonly selected = new Map<string, { environment?: Environment; time: number }>();

  invalidate(): void {
    this.files = undefined;
  }

  findFiles(): Thenable<vscode.Uri[]> {
    const exclude = vscode.workspace.getConfiguration('npmScriptRunner').get<string>('exclude') || undefined;
    return vscode.workspace.findFiles('**/requirements.txt', exclude);
  }

  async scan(list: Lister): Promise<MissingInstall[]> {
    const files = await (this.files ??= this.findFiles());
    const results = await Promise.all(files.map((file) => this.inspect(file, list)));
    return results.filter((r) => r !== undefined).sort((a, b) => a.key.localeCompare(b.key));
  }

  private async inspect(manifest: vscode.Uri, list: Lister): Promise<MissingInstall | undefined> {
    const folder = vscode.workspace.getWorkspaceFolder(manifest);
    const cwd = vscode.Uri.joinPath(manifest, '..');
    const names = await list(cwd.fsPath);
    if (!folder || !names.has('requirements.txt') || OTHER_TOOLS.some((file) => names.has(file))) {
      return undefined;
    }
    const requirements = await readRequirements(manifest.fsPath);
    if (!requirements.length) {
      return undefined;
    }
    const base = {
      key: manifest.toString(),
      manifest,
      cwd,
      folder,
      label: cwd.path.split('/').pop()!,
    };
    const environment = await this.findEnvironment(cwd, folder, list);
    if (!environment) {
      return {
        ...base,
        problem: 'No virtual environment',
        title: 'Create virtual environment',
        command: `create ${NEW_VENV} and pip install`,
        button: `Create ${NEW_VENV} and install`,
        detail: 'no virtual environment',
        missing: requirements.map((r) => r.label),
        steps: () => createVenvSteps(cwd.fsPath, 'requirements.txt'),
      };
    }
    const config = await readFile(join(environment.prefix, 'pyvenv.cfg'), 'utf8').catch(() => '');
    if (/^include-system-site-packages\s*=\s*true/im.test(config)) {
      // Packages may come from the global Python, which is not checked.
      return undefined;
    }
    const installed = await listInstalled(environment.prefix, list);
    const missing = [...new Set(requirements.filter((r) => !isSatisfied(r, installed)).map((r) => r.label))].sort();
    if (!missing.length) {
      return undefined;
    }
    // Environments created by uv do not contain pip.
    const useUv = !installed.has('pip') && /^uv\s*=/m.test(config);
    const command = `${useUv ? 'uv ' : ''}pip install -r requirements.txt`;
    return {
      ...base,
      problem: 'Dependencies not installed',
      title: 'Install dependencies',
      command,
      button: `Run "${command}"`,
      detail: summarizeMissing(missing),
      missing,
      steps: async () => [
        useUv
          ? {
              name: 'pip install',
              command: 'uv',
              args: ['pip', 'install', '--python', environment.python, '-r', 'requirements.txt'],
            }
          : {
              name: 'pip install',
              command: environment.python,
              args: ['-m', 'pip', 'install', '-r', 'requirements.txt'],
            },
      ],
    };
  }

  /** Nearest virtual environment, or else the one selected in the Python extension. */
  async findEnvironment(
    dir: vscode.Uri,
    folder: vscode.WorkspaceFolder,
    list: Lister,
  ): Promise<Environment | undefined> {
    return (await findVenv(dir, folder, list)) ?? (await this.selectedEnvironment(folder));
  }

  /** Asking the Python extension is slower than reading folders, so the answer is kept for a while. */
  private async selectedEnvironment(folder: vscode.WorkspaceFolder): Promise<Environment | undefined> {
    const key = folder.uri.toString();
    const cached = this.selected.get(key);
    if (cached && Date.now() - cached.time < 5000) {
      return cached.environment;
    }
    const environment = await findSelectedEnvironment(folder.uri);
    this.selected.set(key, { environment, time: Date.now() });
    return environment;
  }
}
