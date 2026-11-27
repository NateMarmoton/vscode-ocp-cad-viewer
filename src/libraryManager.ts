/*
   Copyright 2025 Bernhard Walter
  
   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at
  
      http://www.apache.org/licenses/LICENSE-2.0
  
   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
*/

import * as fs from "fs";
import * as os from "os";
import * as process from "process";
import * as path from "path";
import * as vscode from "vscode";
import { execFile } from "child_process";
import { promisify } from "util";
import { version as ocp_vscode_version } from "./version";
import * as output from "./output";
import { getPythonPath, getEditor, isUvVenv } from "./utils";
import { execute, getAutomationShellConfig } from "./system/shell";
import { StatusManagerProvider } from "./statusManager";
import { TerminalExecute } from "./system/terminal";

const execFileAsync = promisify(execFile);

// pip and uv report distribution names with dashes; the install list is keyed
// by import name. Every dash, not the first: `ocp-viewer-core` has two.
function sanitize(lib: string) {
    return lib.replace(/-/g, "_");
}

interface Package {
    name: string;
    version: string;
    location: string;
    installer: string;
    editable_project_location?: string;
}

function parsePackageData(jsonString: string): Map<string, Omit<Package, "name">> {
    // Parse JSON and type assert to Package array
    const packages = JSON.parse(jsonString) as Package[];

    // Use existing mapping logic with enhanced type checking
    return new Map(
        packages.map((pkg) => {
            const { name, ...rest } = pkg;
            return [name, rest];
        })
    );
}

function isDefaultRecipe(setting: string, key: string, commands: string[]): boolean {
    const config = vscode.workspace.getConfiguration("OcpCadViewer.advanced");
    const defaults = config.inspect<Record<string, string[]>>(setting)?.defaultValue;
    const recipe = defaults?.[key];
    return Array.isArray(recipe) && recipe.length === commands.length &&
        recipe.every((command, index) => command === commands[index]);
}

function isPowerShell(shellPath?: string): boolean {
    const name = path.win32.basename(shellPath || "").toLowerCase();
    return name === "powershell.exe" || name === "powershell" ||
        name === "pwsh.exe" || name === "pwsh";
}

function isPosixShell(shellPath?: string): boolean {
    const name = path.win32.basename(shellPath || "").toLowerCase();
    return ["bash", "bash.exe", "sh", "sh.exe"].includes(name);
}

export async function pipList(python: string): Promise<Map<string, Omit<Package, "name">>> {
    let result: any = null;

    try {
        if (await isUvVenv(python)) {
            result = execute(`uv pip list -p "${python}" -q --format json`, false);
        } else {
            result = execute(`"${python}" -m pip list -v --format json`, false);
        }
    } catch (error: any) {
        output.error("ocpCadViewer.libraryManager: " + (error.stderr?.toString() ?? error.message ?? String(error)));
        // Logged to the output channel rather than a popup: findInstalledLibraries
        // runs on every startup, so a failing pip list (e.g. a broken interpreter)
        // would otherwise pop an error notification in every VS Code window.
        output.error("Neither pip nor uv pip can list libraries");
    }
    if (result != null) {
        return parsePackageData(result);
    } else {
        return new Map<string, Omit<Package, "name">>();
    }
}

export function isPythonVersion(python: string, version: string) {
    try {
        let result = execute(`"${python}" --version`);
        return result.split(" ")[1].startsWith(version);
    } catch (error) {
        return false;
    }
}

export async function installLib(
    libraryManager: LibraryManagerProvider,
    library: string = "",
    cmds: string[] = [],
    requiredPythonVersion: string = "",
    callback: CallableFunction = () => null,
    quickstart?: string
) {
    let python: string;
    try {
        python = await getPythonPath();
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        output.error(`Cannot install libraries: ${detail}`);
        void vscode.window.showErrorMessage(`Cannot install libraries: ${detail}`);
        return;
    }
    const rawCommands = cmds.length === 0 ? libraryManager.installCommands[library] : cmds;
    if (!Array.isArray(rawCommands)) {
        vscode.window.showErrorMessage(
            "Your installCommands are outdated.\nPlease update them in your settings.json ('OcpCadViewer.advanced.installCommands')"
        );
        return;
    }
    const builtIn = isDefaultRecipe(
        quickstart === undefined ? "installCommands" : "quickstartCommands",
        quickstart ?? library,
        rawCommands
    );
    const installsBackend = library === "ocp_vscode" ||
        rawCommands.some((command) => /\bocp[-_]vscode\b/i.test(command));
    let bundledBackend: string | undefined;
    if (builtIn && installsBackend) {
        try {
            bundledBackend = libraryManager.getBundledBackendPath();
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            output.error(detail);
            void vscode.window.showErrorMessage(detail);
            return;
        }
    }
    const shellConfig = process.platform === "win32" && builtIn
        ? { shellPath: process.env.COMSPEC || "cmd.exe", shellArgs: [] }
        : getAutomationShellConfig();
    const powerShell = process.platform === "win32" && isPowerShell(shellConfig.shellPath);
    const posixWindowsShell = process.platform === "win32" && isPosixShell(shellConfig.shellPath);
    let commands: string[] = await libraryManager.getInstallLibCmds(
        library, cmds, python, powerShell, posixWindowsShell, bundledBackend
    );
    if (commands.length === 0) {
        return;
    }
    let reply =
        (await vscode.window.showQuickPick(["yes", "no"], {
            placeHolder: `Is "${python}" the right interpreter for the installation?`
        })) || "";
    if (reply === "" || reply === "no") {
        return;
    }

    if (python === "python") {
        vscode.window.showErrorMessage("Select Python Interpreter first!");
        return;
    }

    if (requiredPythonVersion !== "") {
        var valid = false;
        requiredPythonVersion.split(",").forEach((version) => {
            if (!valid) {
                valid = isPythonVersion(python, version);
            }
        });
        if (!valid) {
            vscode.window.showErrorMessage(`Python version(s) ${requiredPythonVersion} required!`);
            return;
        }
    }

    if (installsBackend) {
        let editable: boolean;
        try {
            const script = [
                "import importlib.metadata as m, json",
                "try:",
                "    d = m.distribution('ocp_vscode')",
                "except m.PackageNotFoundError:",
                "    print('false')",
                "else:",
                "    print(json.dumps(json.loads(d.read_text('direct_url.json') or '{}').get('dir_info', {}).get('editable') is True))"
            ].join("\n");
            const { stdout } = await execFileAsync(python, ["-I", "-c", script], {
                cwd: os.tmpdir(),
                timeout: 30000
            });
            const value: unknown = JSON.parse(stdout);
            if (typeof value !== "boolean") {
                throw new Error("Unexpected editable-install check result");
            }
            editable = value;
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            output.error(`Cannot check editable ocp_vscode installation in '${python}': ${detail}`);
            vscode.window.showErrorMessage(
                `Cannot check whether ocp_vscode is installed editable in '${python}': ${detail}`
            );
            return;
        }
        if (editable) {
            const choice = await vscode.window.showWarningMessage(
                `ocp_vscode is installed editable in '${python}'. This installation may replace the development backend.`,
                { modal: true },
                "Continue"
            );
            if (choice !== "Continue") {
                return;
            }
        }
    }

    let term = vscode.window.createTerminal({
        name: "Library Installations",
        ...shellConfig
    });
    term.show();
    const delay = vscode.workspace.getConfiguration("OcpCadViewer.advanced")["terminalDelay"];
    let listener = vscode.window.onDidCloseTerminal((e) => {
        if (e !== term) {
            return;
        }
        libraryManager.refresh();

        if (["cadquery", "build123d"].includes(library)) {
            vscode.window.showInformationMessage(
                `Depending on your os, the first import of ${library} can take several seconds`
            );
        }

        callback();
        listener.dispose();
    });
    await new Promise((resolve) => setTimeout(resolve, delay));
    const command = powerShell
        ? commands.reduceRight((next, current) => `${current}; if ($?) { ${next} }`, "exit")
        : [...commands, "exit"].join(" && ");
    const shellCommandPrefix =
        vscode.workspace.getConfiguration("OcpCadViewer.advanced")["shellCommandPrefix"];
    term.sendText(shellCommandPrefix + command, true);
}

export class LibraryManagerProvider implements vscode.TreeDataProvider<Library> {
    statusManager: StatusManagerProvider;
    installCommands: any = {};
    exampleDownloads: any = {};
    codeSnippets: any = {};
    installed: Record<string, string[]> = {};
    terminal: TerminalExecute | undefined;

    constructor(statusManger: StatusManagerProvider, private readonly extensionUri?: vscode.Uri) {
        this.statusManager = statusManger;
        this.readConfig();
    }

    readConfig() {
        this.installCommands =
            vscode.workspace.getConfiguration("OcpCadViewer.advanced")["installCommands"];
        let outdated = false;
        for (var lib of Object.keys(this.installCommands)) {
            if (!Array.isArray(this.installCommands[lib])) {
                outdated = true;
                break;
            }
        }
        if (outdated) {
            vscode.window.showErrorMessage(
                "Your installCommands are outdated.\nPlease update them in your settings.json ('OcpCadViewer.advanced.installCommands')"
            );
        }
        this.codeSnippets =
            vscode.workspace.getConfiguration("OcpCadViewer.advanced")["codeSnippets"];
        this.exampleDownloads =
            vscode.workspace.getConfiguration("OcpCadViewer.advanced")["exampleDownloads"];
    }

    private _onDidChangeTreeData: vscode.EventEmitter<Library | undefined | null | void> =
        new vscode.EventEmitter<Library | undefined | null | void>();

    readonly onDidChangeTreeData: vscode.Event<Library | undefined | null | void> =
        this._onDidChangeTreeData.event;

    async refresh(pythonPath: string | undefined = undefined) {
        this.readConfig();
        if (pythonPath == null) {
            pythonPath = await getPythonPath();
        }
        await this.findInstalledLibraries(pythonPath);
        this._onDidChangeTreeData.fire();
    }

    clearInstalled() {
        this.installed = {};
        this.statusManager.setLibraries([]);
        this.statusManager.installed = false;
        void this.statusManager.refresh();
        this._onDidChangeTreeData.fire();
    }

    getInstallLibs() {
        return Object.keys(this.installCommands).sort();
    }

    getBundledBackendPath(): string {
        const filename = this.extensionUri && path.join(
            this.extensionUri.fsPath, "resources", "backend",
            `ocp_vscode-${ocp_vscode_version}-py3-none-any.whl`
        );
        if (!filename || !fs.existsSync(filename)) {
            throw new Error(
                "The bundled Python backend is missing. Rebuild with 'npm run build:backend' " +
                "or reinstall the VSIX before running built-in backend installation."
            );
        }
        return filename;
    }

    async getInstallLibCmds(
        lib: string, cmds: string[] = [], selectedPython?: string,
        powerShell = false, posixWindowsShell = false, bundledBackend?: string
    ) {
        let commands: string[] = [];
        if (cmds.length === 0) {
            commands = this.installCommands[lib];
        } else {
            commands = cmds;
        }
        if (!Array.isArray(commands)) {
            vscode.window.showErrorMessage(
                "Your installCommands are outdated.\nPlease update them in your settings.json ('OcpCadViewer.advanced.installCommands')"
            );
            return [];
        }
        if (bundledBackend) {
            // Resolve dependencies normally, then replace even an installed backend of the same version.
            commands = commands.map(command => command.replace(
                "ocp_vscode~={ocp_vscode_version}", `"${bundledBackend}"`
            ));
            commands.push(`{pip-install} --force-reinstall --no-deps "${bundledBackend}"`);
        }
        let python = selectedPython ?? await getPythonPath();
        let substCmds: string[] = [];
        for (var i in commands) {
            var command = commands[i];
            const needsPowerShellCall = powerShell &&
                /^\s*\{(?:python|pip-install)\}/.test(command) &&
                !command.includes("{unset_conda}");
            command = command.replace("{ocp_vscode_version}", ocp_vscode_version);
            command = command.replace("{python}", '"' + python + '"');
            if (await isUvVenv(python)) {
                command = command.replace("{pip-install}", 'uv pip install -p "' + python + '" ');
            } else {
                command = command.replace("{pip-install}", '"' + python + '" -m pip install');
            }
            if (needsPowerShellCall) {
                command = `& ${command.trimStart()}`;
            }
            if (command.indexOf("{unset_conda}") >= 0) {
                command = command.replace("{unset_conda}", "");

                if (process.platform === "win32") {
                    let tempPath = process.env["TEMP"] || ".";
                    let code = "set CONDA_PREFIX=\n";
                    code = code + command;
                    const batchPath = path.join(tempPath, "__inst_with_pip__.cmd");
                    fs.writeFileSync(batchPath, code);
                    // Git Bash otherwise treats the batch file as shell code or rewrites cmd's /c.
                    command = posixWindowsShell
                        ? `MSYS_NO_PATHCONV=1 cmd.exe /d /c '${batchPath.replace(/'/g, "'\\''")}'`
                        : `${powerShell ? "& " : ""}"${batchPath}"`;
                    output.info(`created batch file ${batchPath} with commands:`);
                    output.info("\n" + code);
                } else {
                    command = "env -u CONDA_PREFIX " + command;
                }
                substCmds.push(command);
            } else {
                substCmds.push(command);
            }
        }
        return substCmds;
    }

    async findInstalledLibraries(pythonPath: string | undefined) {
        let installLibs = this.getInstallLibs();
        let python: string;
        if (pythonPath === undefined) {
            python = await getPythonPath();
        } else {
            python = pythonPath;
        }

        this.installed = {};

        try {
            var libs = await pipList(python);
            for (var [name, lib] of libs) {
                name = sanitize(name);
                if (installLibs.includes(name)) {
                    this.installed[name] = [
                        lib["version"],
                        lib["installer"] || "uv",
                        lib["location"] || python, // for uv, use python path
                        lib["editable_project_location"] || ""
                    ];
                }
            }
        } catch (error: any) {
            vscode.window.showErrorMessage(error.message);
        }
    }

    getImportLibs() {
        return Object.keys(this.codeSnippets);
    }

    getImportLibCmds(lib: string) {
        return this.codeSnippets[lib];
    }

    pasteImport(library: string) {
        const editor = getEditor();
        if (editor !== undefined) {
            let importCmd = Object.assign([], this.codeSnippets[library]);
            let snippet = new vscode.SnippetString(importCmd.join("\n") + "\n");
            editor?.insertSnippet(snippet);
        } else {
            vscode.window.showErrorMessage("No editor open");
        }
    }

    getTreeItem(element: Library): vscode.TreeItem {
        return element;
    }

    getChildren(element?: Library): Thenable<Library[]> {
        if (element) {
            if (Object.keys(this.installed).includes(element.label)) {
                let editable = this.installed[element.label][3];
                let manager = this.installed[element.label][1] || "n/a";
                let location = this.installed[element.label][2];
                let p = location.split(path.sep);
                let env = p[p.length - 4];

                let libs: Library[] = [];
                libs.push(
                    new Library(
                        "installer",
                        { installer: manager },
                        vscode.TreeItemCollapsibleState.None
                    )
                );
                libs.push(
                    new Library(
                        "environment",
                        {
                            location: location
                                .replace(/\/bin\/python.*$/g, "")
                                .replace(/\/lib\/python.*$/g, ""), // clean up for uv and pip
                            env: env
                        },
                        vscode.TreeItemCollapsibleState.None
                    )
                );
                if (editable !== "") {
                    libs.push(
                        new Library(
                            "editable",
                            { editable: editable },
                            vscode.TreeItemCollapsibleState.None
                        )
                    );
                }
                if (this.exampleDownloads[element.label]) {
                    libs.push(
                        new Library(
                            "examples",
                            { examples: "", parent: element.label },
                            vscode.TreeItemCollapsibleState.None
                        )
                    );
                }
                return Promise.resolve(libs);
            } else {
                return Promise.resolve([]);
            }
        } else {
            let libs: Library[] = [];
            this.getInstallLibs().forEach((lib: string) => {
                let installed = Object.keys(this.installed).includes(lib);

                let version = installed ? this.installed[sanitize(lib)][0] : "n/a";

                let state = installed
                    ? vscode.TreeItemCollapsibleState.Expanded
                    : vscode.TreeItemCollapsibleState.None;

                libs.push(new Library(lib, { version: version }, state));

                if (lib === "ocp_vscode") {
                    this.statusManager.installed = version !== "n/a";
                    this.statusManager.setLibraries(Object.keys(this.installed));
                    this.statusManager.refresh(this.statusManager.getPort());
                }
            });

            return Promise.resolve(libs);
        }
    }
}

export class Library extends vscode.TreeItem {
    constructor(
        public readonly label: string,
        private options: Record<string, string>,
        public readonly collapsibleState: vscode.TreeItemCollapsibleState
    ) {
        super(label, collapsibleState);

        if (options.version !== undefined) {
            this.tooltip = `${this.label}-${options.version}`;
            this.description = options.version;
            this.contextValue = "library";
        } else if (options.installer !== undefined) {
            this.tooltip = options.installer;
            this.description = options.installer;
        } else if (options.location !== undefined) {
            this.tooltip = options.location;
            this.description = options.env;
        } else if (options.editable !== undefined) {
            this.tooltip = options.editable;
            this.description = options.editable.toString();
        } else if (options.examples !== undefined) {
            this.tooltip = "Download examples from github";
            this.description = "(download only)";
            this.contextValue = "examples";
        }
    }
    getParent() {
        return this.options.parent;
    }
}

export function createLibraryManager(statusManager: StatusManagerProvider, extensionUri: vscode.Uri) {
    const libraryManager = new LibraryManagerProvider(statusManager, extensionUri);
    vscode.window.registerTreeDataProvider("ocpCadSetup", libraryManager);
    vscode.window.createTreeView("ocpCadSetup", {
        treeDataProvider: libraryManager
    });

    output.info(
        "libraryManager.createLibraryManager: Successfully registered CadqueryViewer Library Manager"
    );

    return libraryManager;
}
