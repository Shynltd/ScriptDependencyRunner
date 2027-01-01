import { readdir } from 'node:fs/promises';
import type * as vscode from 'vscode';

/** One command of an installation. Runs without a shell unless `shell` is set. */
export interface InstallStep {
  name: string;
  command: string;
  args: string[];
  shell?: boolean;
}

/** A project that needs an installation or setup step. Each one gets its own popup. */
export interface MissingInstall {
  key: string;
  /** File that declares the dependencies, or the project folder. Linked from the popup. */
  manifest: vscode.Uri;
  /** Folder where the steps run. */
  cwd: vscode.Uri;
  folder: vscode.WorkspaceFolder;
  label: string;
  /** Short description for the status bar hover. */
  problem: string;
  /** First line of the popup. */
  title: string;
  /** Short form of what runs, such as "pnpm install". */
  command: string;
  /** Text of the popup button. */
  button: string;
  /** Explanation after the file name, if any. */
  detail?: string;
  missing: string[];
  /** Commands to run. Empty if nothing is left to run, undefined when the user cancels. */
  steps(): Promise<InstallStep[] | undefined>;
}

/** Lists a folder, or returns an empty set if it does not exist. */
export type Lister = (path: string) => Promise<Set<string>>;

/** Finds projects with missing dependencies for one ecosystem. */
export interface DependencySource {
  /** Forget cached project files. */
  invalidate(): void;
  scan(list: Lister): Promise<MissingInstall[]>;
}

/** Lists each folder at most once, so a scan stays cheap. */
export function createLister(): Lister {
  const cache = new Map<string, Promise<Set<string>>>();
  return (path) => {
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

export function summarizeMissing(missing: string[]): string {
  const rest = missing.length > 3 ? ` and ${missing.length - 3} more` : '';
  return `missing ${missing.slice(0, 3).join(', ')}${rest}`;
}
