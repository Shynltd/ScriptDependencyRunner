// Runs test/vscode.test.cjs inside a real VS Code window.
// Set VSCODE_PATH to use an installed Code executable instead of downloading one.
import { runTests } from '@vscode/test-electron';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const path = (p) => fileURLToPath(new URL(p, import.meta.url));
// Cleaned here too: inside VS Code, open handles can keep some of these files alive.
const clean = () => rmSync(path('./fixture/tmp-install'), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
clean();
process.on('exit', clean);
await runTests({
  vscodeExecutablePath: process.env.VSCODE_PATH || undefined,
  extensionDevelopmentPath: path('..'),
  extensionTestsPath: path('./vscode.test.cjs'),
  launchArgs: [path('./fixture'), '--disable-extensions', '--disable-workspace-trust'],
});
