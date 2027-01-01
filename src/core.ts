// Pure logic with no dependency on the vscode API, so it can be unit tested directly.
import { parseTree, findNodeAtLocation, getNodeValue } from 'jsonc-parser';

export type PackageManager = 'npm' | 'yarn' | 'pnpm' | 'bun';

export interface ParsedScript {
  name: string;
  command: string;
  /** Character offset of the script's key in the file. */
  offset: number;
}

export interface ParsedPackage {
  name?: string;
  packageManager?: PackageManager;
  scripts: ParsedScript[];
  /** Names from dependencies and devDependencies, without the optional ones. */
  dependencies: string[];
  /** Workspace patterns, when this is a monorepo root. */
  workspaces?: string[];
}

/** Tolerant of incomplete JSON, because the file may be in the middle of an edit. */
export function parsePackageJson(text: string): ParsedPackage {
  const root = parseTree(text.replace(/^\uFEFF/, ' '));
  if (root?.type !== 'object') {
    return { scripts: [], dependencies: [] };
  }
  const stringAt = (key: string): string | undefined => {
    const node = findNodeAtLocation(root, [key]);
    return node?.type === 'string' ? getNodeValue(node) : undefined;
  };
  const keysAt = (key: string): string[] => {
    const node = findNodeAtLocation(root, [key]);
    return node?.type === 'object' ? (node.children ?? []).map((p) => p.children?.[0]?.value).filter(Boolean) : [];
  };
  const scripts: ParsedScript[] = [];
  const scriptsNode = findNodeAtLocation(root, ['scripts']);
  if (scriptsNode?.type === 'object') {
    for (const property of scriptsNode.children ?? []) {
      const [key, value] = property.children ?? [];
      if (key && value?.type === 'string') {
        scripts.push({ name: key.value, command: value.value, offset: key.offset });
      }
    }
  }
  const optional = new Set(keysAt('optionalDependencies'));
  const patternsNode =
    findNodeAtLocation(root, ['workspaces', 'packages']) ?? findNodeAtLocation(root, ['workspaces']);
  const patterns: unknown = patternsNode && getNodeValue(patternsNode);
  return {
    name: stringAt('name') || undefined,
    packageManager: parsePackageManagerField(stringAt('packageManager')),
    scripts,
    dependencies: [...new Set(['dependencies', 'devDependencies'].flatMap(keysAt))].filter((n) => !optional.has(n)),
    workspaces: Array.isArray(patterns) ? patterns.filter((p) => typeof p === 'string') : undefined,
  };
}

export function parsePackageManagerField(value: string | undefined): PackageManager | undefined {
  return /^(npm|yarn|pnpm|bun)(@|$)/.exec(value ?? '')?.[1] as PackageManager | undefined;
}

/** Reads the "packages" list of pnpm-workspace.yaml. Without one, pnpm includes every subfolder. */
export function parsePnpmWorkspace(text: string): string[] {
  const unquote = (value: string) => value.trim().replace(/^(['"])(.*)\1$/, '$2');
  const inline = /^packages:[ \t]*\[([^\]]*)\]/m.exec(text);
  if (inline) {
    return inline[1].split(',').map(unquote).filter(Boolean);
  }
  const block = /^packages:[ \t]*(?:#.*)?\r?\n((?:[ \t]*(?:-.*|#.*)?(?:\r?\n|$))*)/m.exec(text);
  if (!block) {
    return ['**'];
  }
  return [...block[1].matchAll(/^[ \t]*-[ \t]+(.+)$/gm)].map((m) => unquote(m[1].replace(/\s+#.*$/, '')));
}

/** Whether a folder, relative to the monorepo root, is included by the workspace patterns. */
export function matchesWorkspace(patterns: string[], dir: string): boolean {
  const test = (pattern: string) => {
    const source = pattern
      .replace(/^\.?\//, '')
      .replace(/\/$/, '')
      .replace(/\*\*\/|\*\*|\*|\{[^{}]*\}|[.+?^$()|[\]\\{}]/g, (token) => {
        if (token === '**/') return '(?:.*/)?';
        if (token === '**') return '.*';
        if (token === '*') return '[^/]*';
        if (token.length > 1) {
          const options = token.slice(1, -1).split(',');
          return `(?:${options.map((o) => o.replace(/[.+?^$()|[\]\\*]/g, '\\$&')).join('|')})`;
        }
        return `\\${token}`;
      });
    return new RegExp(`^${source}$`).test(dir);
  };
  return (
    patterns.some((p) => !p.startsWith('!') && test(p)) && !patterns.some((p) => p.startsWith('!') && test(p.slice(1)))
  );
}

export const LOCKFILES: ReadonlyArray<readonly [string, PackageManager]> = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
];

/** Splits "--port 3000 --name 'a b'" into arguments. Backslashes are literal (Windows paths). */
export function splitArgs(input: string): string[] {
  const result: string[] = [];
  let current: string | undefined;
  let quote: string | undefined;
  for (const char of input) {
    if (quote) {
      if (char === quote) {
        quote = undefined;
      } else {
        current += char;
      }
    } else if (char === '"' || char === "'") {
      quote = char;
      current ??= '';
    } else if (/\s/.test(char)) {
      if (current !== undefined) {
        result.push(current);
        current = undefined;
      }
    } else {
      current = (current ?? '') + char;
    }
  }
  if (current !== undefined) {
    result.push(current);
  }
  return result;
}

/** Arguments after the package manager. Only npm needs "--" to forward arguments to the script. */
export function buildRunArgs(manager: PackageManager, script: string, args: string[]): string[] {
  return ['run', script, ...(manager === 'npm' && args.length ? ['--'] : []), ...args];
}

/** Most recent first, without duplicates. */
export function pushRecent(recent: string[], key: string, max = 10): string[] {
  return [key, ...recent.filter((k) => k !== key)].slice(0, max);
}
