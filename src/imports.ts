// Pure logic that turns Python imports into requirements, with no dependency on the vscode API.
import { STDLIB } from './stdlib.ts';

/** Packages whose import name differs from the name on PyPI. Longer paths win. */
const KNOWN: Record<string, string> = {
  attr: 'attrs', bs4: 'beautifulsoup4', Crypto: 'pycryptodome', cv2: 'opencv-python', dateutil: 'python-dateutil',
  discord: 'discord.py', docx: 'python-docx', dotenv: 'python-dotenv', fitz: 'PyMuPDF', git: 'GitPython',
  'google.generativeai': 'google-generativeai', 'google.genai': 'google-genai', 'google.protobuf': 'protobuf',
  jose: 'python-jose', jwt: 'PyJWT', magic: 'python-magic', multipart: 'python-multipart', MySQLdb: 'mysqlclient',
  OpenSSL: 'pyOpenSSL', PIL: 'pillow', pkg_resources: 'setuptools', pptx: 'python-pptx', psycopg2: 'psycopg2-binary',
  pythoncom: 'pywin32', rest_framework: 'djangorestframework', corsheaders: 'django-cors-headers', serial: 'pyserial',
  skimage: 'scikit-image', sklearn: 'scikit-learn', slugify: 'python-slugify', socks: 'PySocks', telegram: 'python-telegram-bot',
  usb: 'pyusb', win32api: 'pywin32', win32com: 'pywin32', win32con: 'pywin32', win32gui: 'pywin32', yaml: 'PyYAML', zmq: 'pyzmq',
};

/** Dotted paths of absolute imports. "from a.b import c" gives "a.b.c", because c may be a module. */
export function parseImports(source: string): string[] {
  const code = source
    // Strings first, so that text in docstrings is not taken for code. Comments are matched to be skipped.
    .replace(/#[^\n]*|("""|''')[\s\S]*?(?:\1|$)|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, (token) =>
      token.startsWith('#') ? '' : '""',
    )
    .replace(/\\\r?\n/g, ' ');
  const found = new Set<string>();
  for (const match of code.matchAll(/^[ \t]*(?:from[ \t]+([\w.]+)[ \t]+import[ \t]*(\([^)]*\)|[^\n;]*)|import[ \t]+([^\n;]+))/gm)) {
    const [, from, names, modules] = match;
    if (from) {
      if (!from.startsWith('.')) {
        for (const name of names.replace(/[()]/g, '').split(',')) {
          const id = /^\s*(\w+)/.exec(name)?.[1];
          if (id || name.includes('*')) {
            found.add(id ? `${from}.${id}` : from);
          }
        }
      }
    } else {
      for (const name of modules.split(',')) {
        const id = /^\s*([\w.]+)/.exec(name)?.[1];
        if (id) {
          found.add(id);
        }
      }
    }
  }
  return [...found];
}

const topOf = (module: string) => module.split('.')[0];

/** Names that belong to the project: its modules and every folder with Python files. */
export function localModules(files: string[]): Set<string> {
  return new Set(files.flatMap((file) => file.replace(/\.pyi?$/, '').split('/')));
}

export function thirdParty(imports: Iterable<string>, local: Set<string>): string[] {
  return [...new Set(imports)]
    .filter((module) => {
      const top = topOf(module);
      return !top.startsWith('_') && !STDLIB.has(top) && !local.has(top);
    })
    .sort();
}

export interface Distribution {
  name: string;
  version: string;
  /** Installed files, as listed in RECORD, or "module/" for entries of top_level.txt. */
  files: string[];
}

/** PyPI name for an import that is not installed. Only a guess. */
function guessName(module: string): string | undefined {
  const parts = module.split('.');
  for (let length = parts.length; length > 0; length--) {
    const known = KNOWN[parts.slice(0, length).join('.')];
    if (known) {
      return known;
    }
  }
  if (parts[0] === 'google') {
    // "google" itself is an unrelated package.
    return parts[1] === 'cloud' && parts[2] ? `google-cloud-${parts[2].replace(/_/g, '-')}` : undefined;
  }
  return parts[0];
}

/** Content of a new requirements.txt for the given third-party imports. */
export function buildRequirements(modules: string[], distributions: Distribution[]): string {
  // Every module, such as "google/cloud/storage", to the packages that provide it. Shared namespace
  // folders such as "google/cloud" are left out, because they do not identify a package.
  const providers = new Map<string, Set<Distribution>>();
  for (const distribution of distributions) {
    for (const file of distribution.files) {
      const path = file.replace(/\/__init__\.py$|\/$|(?:\.[\w-]+)?\.(?:py|pyd|so)$/, '');
      providers.set(path, (providers.get(path) ?? new Set()).add(distribution));
    }
  }
  const installed = new Set<string>();
  const guessed = new Set<string>();
  for (const module of modules) {
    const parts = module.split('.');
    let match: Set<Distribution> | undefined;
    for (let length = parts.length; length > 0 && !match; length--) {
      match = providers.get(parts.slice(0, length).join('/'));
    }
    if (match) {
      match.forEach((d) => installed.add(d.version ? `${d.name}==${d.version}` : d.name));
    } else {
      const name = guessName(module);
      if (name) {
        guessed.add(name);
      }
    }
  }
  const sort = (names: Set<string>) =>
    [...names].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())).map((name) => `${name}\n`).join('');
  const note = '# Not installed here. Names are guessed from the imports, so check them before installing.\n';
  return sort(installed) + (guessed.size ? `${installed.size ? '\n' : ''}${note}${sort(guessed)}` : '');
}
