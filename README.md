# Script & Dependency Runner

Run and debug `package.json` scripts from the status bar, and install missing Node.js and Python dependencies in one click.

Works with npm, yarn, pnpm, bun, pip, virtual environments and monorepos. [Tiếng Việt](README.vi.md)

## Run scripts from the status bar

![Scripts listed in the status bar hover, each with Run and Debug buttons](images/status-bar.png)

Hover over **Scripts** in the status bar to see every script with its **Run** and **Debug** buttons. While a script is running, they become **Restart** and **Stop**.

Click **Scripts** to search by script name, package or command. Recently used scripts come first, and you can also run a script with arguments or jump to its definition.

Each script in `package.json` gets a **Run** button in the editor too.

| Action | Shortcut |
| --- | --- |
| Search and run a script | `Alt+Shift+F10` |
| Search and debug a script | `Alt+Shift+F9` |
| Rerun the last script | `Ctrl+Shift+F10` |

## Install missing dependencies

![Popups offering to create a virtual environment and to run pnpm install](images/install.png)

The extension keeps checking your projects and shows one popup for each project with missing dependencies. The button tells you exactly what will run. Nothing is installed until you click it.

**Node.js**

- The package manager comes from the `packageManager` field, then the nearest lockfile, then npm.
- In a monorepo, the install runs once at the workspace root.

**Python**

- `requirements.txt` is compared with the nearest virtual environment, or with the one selected in the Python extension. Files included with `-r` and versions pinned with `==` are checked too.
- If there is no virtual environment, you can create `.venv` and install everything in one step.
- If a project has no `requirements.txt`, you can create one from its imports. Installed packages are pinned to their current version. Packages that are not installed are listed separately because their names are guessed, so check them before installing.

Projects that use uv, Poetry, PDM or Pipenv are skipped for now.

## Commands

All commands are in the Command Palette under **Script & Dependency Runner**.

| Command | What it does |
| --- | --- |
| Run Script... / Debug Script... | Search for a script, then run or debug it |
| Rerun Last Script | Run the most recent script again |
| Stop Script... | Stop a running script |
| Install Dependencies | Install what is missing, and bring back popups hidden with "Don't ask again" |
| Create Python Virtual Environment | Create `.venv`, and install `requirements.txt` if there is one |
| Create Python requirements.txt | Create the file from the imports in your code |
| Refresh | Scan the workspace again |

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `npmScriptRunner.packageManager` | `auto` | Package manager for scripts and installs: `auto`, `npm`, `yarn`, `pnpm` or `bun` |
| `npmScriptRunner.checkDependencies` | `true` | Check for missing dependencies and show popups |
| `npmScriptRunner.codeLens` | `true` | Show the Run button in `package.json` |
| `npmScriptRunner.exclude` | `node_modules`, `.venv`, `dist`, ... | Folders to ignore |

## Development

1. Run `npm install`, then press `F5` to open a test window.
2. Run `npm test` for type checks and unit tests, and `npm run test:vscode` to test in a real VS Code window.
3. Run `npm run package` to build the `.vsix` file.

## License

Copyright (c) 2026-2027 DaiLT. All rights reserved. You may install and use the extension for free, but you may not copy, modify or redistribute its source code. See [LICENSE](LICENSE).
