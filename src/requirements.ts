// Pure logic for requirements.txt and site-packages, with no dependency on the vscode API.

export interface Requirement {
  /** Normalized name, comparable with installed packages. */
  name: string;
  /** Name as written, plus the pinned version if there is one. */
  label: string;
  /** Exact version from "name==1.2.3". */
  pinned?: string;
}

export interface ParsedRequirements {
  requirements: Requirement[];
  /** Files included with -r, relative to this one. */
  includes: string[];
}

/** PEP 503: "Foo.Bar_baz" and "foo-bar-baz" are the same package. */
export const normalizeName = (name: string) => name.toLowerCase().replace(/[-_.]+/g, '-');

/** PowerShell's "pip freeze > requirements.txt" writes UTF-16, which pip accepts. */
export function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes);
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes);
  }
  return new TextDecoder().decode(bytes);
}

/**
 * Leaves out what cannot be checked by name alone: bare URLs, local paths, and requirements
 * with a marker such as `; sys_platform == "win32"`, which pip may skip on purpose.
 */
export function parseRequirements(text: string): ParsedRequirements {
  const requirements: Requirement[] = [];
  const includes: string[] = [];
  for (const raw of text.replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, '').trim();
    const include = /^(?:-r\s*|--requirement[\s=]+)(.+)$/.exec(line);
    if (include) {
      includes.push(include[1].trim().replace(/^(['"])(.*)\1$/, '$2'));
      continue;
    }
    const match = /^([A-Za-z0-9](?:[\w.-]*[A-Za-z0-9])?)\s*(?:\[[^\]]*\])?\s*(.*)$/.exec(line);
    if (!match) {
      continue;
    }
    const [, name, rest] = match;
    const spec = rest.replace(/\s--\w.*$/, '').trim();
    if (spec.includes(';') || !/^($|@|[(<>=!~])/.test(spec)) {
      continue;
    }
    const pinned = /^\(?\s*==\s*(\d+(?:\.\d+)*)\s*\)?$/.exec(spec)?.[1];
    requirements.push({ name: normalizeName(name), label: pinned ? `${name}==${pinned}` : name, pinned });
  }
  return { requirements, includes };
}

/** Reads installed packages (normalized name to version) from the file names in site-packages. */
export function parseInstalled(names: Iterable<string>): Map<string, string> {
  const installed = new Map<string, string>();
  for (const file of names) {
    const match = /^(.+?)-(\d[^-]*)(?:-.*)?\.(?:dist-info|egg-info)$/.exec(file) ?? /^(.+)\.(?:egg-link|egg-info)$/.exec(file);
    if (match) {
      installed.set(normalizeName(match[1]), match[2] ?? '');
    }
  }
  return installed;
}

export function isSatisfied({ name, pinned }: Requirement, installed: Map<string, string>): boolean {
  const version = installed.get(name);
  if (version === undefined) {
    return false;
  }
  // "2.1.0+cu118" satisfies "==2.1", and unusual versions are left for pip to judge.
  const release = /^(\d+(?:\.\d+)*)(?:\+.*)?$/.exec(version)?.[1];
  const trim = (value: string) => value.split('.').map(Number).join('.').replace(/(\.0)+$/, '');
  return !pinned || !release || trim(pinned) === trim(release);
}
