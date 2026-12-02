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

import * as vscode from "vscode";
import * as fs from "fs";
import * as os from "os";
import * as net from "net";
import * as path from "path";
import { PythonExtension } from "@vscode/python-extension";
import * as output from "./output";

export function getEditor() {
    const editor = vscode.window.activeTextEditor;
    return editor;
}

export function isPythonFile(editor: vscode.TextEditor | undefined): boolean {
    return (
        editor !== undefined &&
        editor.document.fileName !== undefined &&
        editor.document.fileName.endsWith(".py")
    );
}

export function getCurrentFileUri(): vscode.Uri | undefined {
    const editor = getEditor();
    if (editor) {
        return editor.document.uri;
    }
    return undefined;
}
export function getCurrentFilename(): vscode.Uri | undefined {
    const filename = getCurrentFileUri();
    return filename;
}

export function getCurrentFolder(filename: vscode.Uri | undefined = undefined): [string, boolean] {
    let root: string | undefined = undefined;
    let isWorkspace = false;
    if (filename === undefined) {
        filename = getCurrentFilename();
    }

    if (vscode.workspace?.workspaceFolders && vscode.workspace.workspaceFolders.length > 0) {
        for (let i = 0; i < vscode.workspace.workspaceFolders.length; i++) {
            if (filename == undefined) {
                // simply use the workspace folder if it exists
                root = vscode.workspace.workspaceFolders[i].uri.fsPath;
                isWorkspace = true;
                break;
            } else {
                // check if open file is in workspace folder
                if (filename?.fsPath.startsWith(vscode.workspace.workspaceFolders[i].uri.fsPath)) {
                    root = vscode.workspace.workspaceFolders[i].uri.fsPath;
                    isWorkspace = true;
                    break;
                }
            }
        }
    }
    if (root === undefined) {
        if (filename?.fsPath.endsWith(".py")) {
            root = vscode.workspace.getWorkspaceFolder(filename)?.uri.fsPath;
            if (root === undefined) {
                root = path.dirname(filename.fsPath);
            }
        }
    }
    if (!root) {
        return ["", false];
    }
    return [root, isWorkspace];
}

export async function inquiry(placeholder: string, options: string[]) {
    const answer = await vscode.window.showQuickPick(options, {
        placeHolder: placeholder
    });
    return answer || "";
}

export function jupyterExtensionInstalled() {
    return vscode.extensions.getExtension("ms-toolsai.jupyter") !== undefined;
}

export async function validatePythonPath(python: string): Promise<void> {
    if (!path.isAbsolute(python)) {
        throw new Error(`OCP Python interpreter path must be absolute: '${python}'`);
    }
    let stat: fs.Stats;
    try {
        stat = await fs.promises.stat(python);
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`Cannot access OCP Python interpreter '${python}': ${detail}`);
    }
    if (!stat.isFile()) {
        throw new Error(`OCP Python interpreter is not a file: '${python}'`);
    }
}

interface PythonEnvironmentSelectionApi {
    getEnvironment(scope: vscode.Uri | undefined): Promise<{
        displayName: string;
        error?: string;
        execInfo: { run: { executable: string; args?: string[] } };
    } | undefined>;
    onDidChangeEnvironment: vscode.Event<unknown>;
}

export interface PythonOverride {
    path: string;
    source: "workspaceState" | "folder" | "legacy" | "none";
    variable?: string;
}

let extensionContext: vscode.ExtensionContext;

export function initializePythonOverrideContext(context: vscode.ExtensionContext): void {
    extensionContext = context;
}

export function resolveVariables(value: string): string {
    if (!value) return value;

    const variablePattern = /\$\{workspaceFolder(?::([^}]+))?\}/g;
    return value.replace(variablePattern, (match, folderName) => {
        const folders = vscode.workspace.workspaceFolders || [];
        let targetFolder: vscode.WorkspaceFolder | undefined;

        if (folderName) {
            targetFolder = folders.find(f => f.name === folderName);
        } else if (folders.length > 0) {
            targetFolder = folders[0];
        }

        return targetFolder ? targetFolder.uri.fsPath : match;
    });
}

export function getVariableForm(pythonPath: string, resource?: vscode.Uri): string {
    if (!pythonPath) return "";

    const folders = vscode.workspace.workspaceFolders || [];
    if (folders.length === 0) return pythonPath;

    const targetFolder = resource ? vscode.workspace.getWorkspaceFolder(resource) : folders[0];
    if (!targetFolder) return pythonPath;

    const folderPath = targetFolder.uri.fsPath;
    if (pythonPath.startsWith(folderPath)) {
        const relativePath = path.relative(folderPath, pythonPath);
        const folderName = targetFolder.name;
        const varName = folderName && folderName !== "." 
            ? `\${workspaceFolder:${folderName}}`
            : "\${workspaceFolder}";
        return `${varName}${path.sep}${relativePath}`;
    }

    return pythonPath;
}

export async function getPythonOverride(resource?: vscode.Uri): Promise<PythonOverride> {
    const folders = vscode.workspace.workspaceFolders || [];

    // 1. Check workspace state first (default save location)
    if (extensionContext?.workspaceState) {
        const workspaceStateSetting = extensionContext.workspaceState.get<string>("OcpCadViewer.stepPythonPath", "");
        if (workspaceStateSetting) {
            const resolved = resolveVariables(workspaceStateSetting);
            return { path: resolved, source: "workspaceState", variable: workspaceStateSetting };
        }
    }

    // 2. Check folder-level override (.vscode\settings.json)
    if (resource || folders.length > 0) {
        const scope = resource || (folders.length === 1 ? folders[0].uri : undefined);
        if (scope) {
            const folderConfig = vscode.workspace.getConfiguration("OcpCadViewer", scope);
            const folderSetting = folderConfig.get<string>("stepPythonPath", "");
            if (folderSetting) {
                const resolved = resolveVariables(folderSetting);
                return { path: resolved, source: "folder", variable: folderSetting };
            }
        }
    }

    return { path: "", source: "none" };
}

export async function setWorkspacePythonOverride(python: string): Promise<void> {
    if (!extensionContext?.workspaceState) {
        throw new Error("Extension context not initialized");
    }
    await extensionContext.workspaceState.update("OcpCadViewer.stepPythonPath", python || undefined);
}

export async function getPythonEnvironmentsApi(): Promise<PythonEnvironmentSelectionApi | undefined> {
    const extension = vscode.extensions.getExtension<PythonEnvironmentSelectionApi>("ms-python.vscode-python-envs");
    if (!extension) {
        return undefined;
    }
    const api = extension.isActive ? extension.exports : await extension.activate();
    if (!api || typeof api.getEnvironment !== "function" || typeof api.onDidChangeEnvironment !== "function") {
        throw new Error("The Python Environments extension does not provide the required selection API. Update it and reload VS Code.");
    }
    return api;
}

/**
 * The path the interpreter is selected for: the given Python file, else the
 * first workspace folder, else none.
 *
 * A file rather than its folder, because the Python Environments extension can
 * select a different interpreter per project inside one folder
 * (python-envs.pythonProjects) and picks the innermost project of the path.
 */
function interpreterScope(document?: vscode.TextDocument): string | undefined {
    if (
        document !== undefined &&
        document.languageId === "python" &&
        document.uri.scheme === "file"
    ) {
        return document.uri.fsPath;
    }
    const folders = vscode.workspace.workspaceFolders;
    if (folders !== undefined && folders.length > 0) {
        return folders[0].uri.fsPath;
    }
    return undefined;
}

/**
 * The python.interpreterPath command quotes paths that contain a space, "&",
 * "(" or ")" (for use in launch.json); remove those quotes.
 */
export function unquoteCommandPath(value: string): string {
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
        return value.slice(1, -1);
    }
    return value;
}

/**
 * The interpreter VS Code has selected for the document, "python" if none.
 *
 * Asks the command python.interpreterPath (behind launch.json's
 * ${command:python.interpreterPath}) rather than the API's
 * getActiveEnvironmentPath(): when the Python Environments extension manages
 * the selection, getActiveEnvironmentPath() still returns the Python
 * extension's own stored path, which can be an old selection, while the
 * command asks whichever of the two extensions is in charge.
 */
async function selectedEnvironmentPath(document?: vscode.TextDocument): Promise<string> {
    const scope = interpreterScope(document);
    const argument = scope !== undefined ? { workspaceFolder: scope } : {};
    const result = await vscode.commands.executeCommand<unknown>(
        "python.interpreterPath",
        argument
    );
    if (typeof result !== "string" || result === "") {
        return "python";
    }
    return unquoteCommandPath(result);
}

class PythonPath {
    public static async getPythonPath(
        document?: vscode.TextDocument,
        notify = false,
        resource?: vscode.Uri
    ): Promise<string> {
        const override = await getPythonOverride(resource);
        if (override.path) {
            await validatePythonPath(override.path);
            return override.path;
        }
        const target = resource ?? document?.uri;
        const folder = target && vscode.workspace.getWorkspaceFolder(target);
        const folders = vscode.workspace.workspaceFolders;
        if (!folder && folders && folders.length > 1) {
            throw new Error("Open a file in a project folder to select its Python interpreter.");
        }
        const scope = folder?.uri ?? (folders?.length === 1 ? folders[0].uri : target);
        const environments = await getPythonEnvironmentsApi();
        if (environments) {
            const environment = await environments.getEnvironment(scope);
            if (!environment) {
                throw new Error("No Python environment is selected for this project. Select one in the Python Environments extension.");
            }
            if (environment.error) {
                throw new Error(`Selected Python environment is unavailable: ${environment.error}`);
            }
            const run = environment.execInfo.run;
            if (run.args?.length) {
                throw new Error("The selected Python environment requires interpreter arguments, which OCP CAD Viewer does not support.");
            }
            if (!run.executable) {
                throw new Error("The selected Python environment does not provide an executable.");
            }
            if (notify) {
                output.info(`utils.PythonPath: '${run.executable}', environment: ${environment.displayName}`);
            }
            return run.executable;
        }
        const pythonApi: PythonExtension = await PythonExtension.api();
        const environmentPath = pythonApi.environments.getActiveEnvironmentPath(scope);
        const environment = await pythonApi.environments.resolveEnvironment(environmentPath);
        if (environment?.executable.uri != null) {
            if (notify) {
                output.info(
                    `utils.PythonPath: '${environment.path}', environment: ${environment.environment?.type}, ${environment.environment?.name}`
                );
            }
            return environment.executable.uri.fsPath;
        } else {
            throw new Error("Select a valid project Python interpreter or specify an OCP Python interpreter.");
        }
    }

    public static async getPythonEnv(
        document?: vscode.TextDocument,
        notify = false
    ): Promise<string> {
        const pythonApi: PythonExtension = await PythonExtension.api();
        const environmentPath = await selectedEnvironmentPath(document);
        const environment = await pythonApi.environments.resolveEnvironment(environmentPath);
        if (environment != null) {
            if (notify) {
                output.info(
                    `utils.getPythonEnv: PythonEnv: ${environment.environment?.type}, '${environment.environment?.name}'`
                );
            }
            return environment.environment?.name || "unknown";
        }
        return "unknown";
    }

    public static getConfiguration(
        section?: string,
        document?: vscode.TextDocument
    ): vscode.WorkspaceConfiguration {
        if (document) {
            return vscode.workspace.getConfiguration(section, document.uri);
        } else {
            return vscode.workspace.getConfiguration(section);
        }
    }
}

export async function isUvVenv(python: string) {
    return new Promise<boolean>((resolve) => {
        const venvRoot = path.resolve(python, "..", "..");
        const pyenvCfg = path.join(venvRoot, "pyvenv.cfg");
        fs.readFile(pyenvCfg, "utf8", (err, content) => {
            if (err) {
                return resolve(false);
            }

            const re = /^uv\s*=\s*([0-9]+(?:\.[0-9]+)*)\s*$/m;
            const isUv = re.test(content);
            if (isUv) {
                output.info("utils.isUvVenv: Using uv for pip list and pip install");
            } else {
                output.info("utils.isUvVenv: Using pip list and pip install");
            }
            resolve(isUv);
        });
    });
}

let lastPythonResource: vscode.Uri | undefined;

export function getActivePythonResource(): vscode.Uri | undefined {
    const input = vscode.window.tabGroups?.activeTabGroup.activeTab?.input;
    if (input && (input instanceof vscode.TabInputCustom || input instanceof vscode.TabInputText)) {
        if (input.uri.scheme === "file" && vscode.workspace.getWorkspaceFolder(input.uri)) {
            lastPythonResource = input.uri;
            return lastPythonResource;
        }
    }
    const editorUri = getEditor()?.document.uri;
    if (editorUri?.scheme === "file" && vscode.workspace.getWorkspaceFolder(editorUri)) {
        lastPythonResource = editorUri;
    }
    if (lastPythonResource && !vscode.workspace.getWorkspaceFolder(lastPythonResource)) {
        lastPythonResource = undefined;
    }
    return lastPythonResource ??
        (vscode.workspace.workspaceFolders?.length === 1 ? vscode.workspace.workspaceFolders[0].uri : undefined);
}

export function getPythonPath(notify = false) {
    return PythonPath.getPythonPath(undefined, notify, getActivePythonResource());
}

export function getPythonPathForResource(resource: vscode.Uri) {
    return PythonPath.getPythonPath(undefined, true, resource);
}

export function getPythonPathForDisplay() {
    return PythonPath.getPythonPath(undefined, false, getActivePythonResource());
}

export function getPythonEnv() {
    let editor = getEditor();
    return PythonPath.getPythonEnv(editor?.document);
}

export function getPackageManager() {
    let cwd = getCurrentFolder()[0];
    return fs.existsSync(path.join(cwd, "poetry.lock")) ? "poetry" : "pip";
}

export async function isPortInUse(port: number): Promise<boolean> {
    const hosts = [
        "0.0.0.0", // all IPv4
        "::", // all IPv6
        "127.0.0.1", // loopback IPv4
        "::1" // loopback IPv6
    ];

    async function checkPortWindows(port: number, host: string, timeout = 2000): Promise<boolean> {
        return new Promise<boolean>((resolve) => {
            // Connection test first, then bind test fallback
            const connectSocket = new net.Socket();
            let connectResolved = false;

            const connectCleanup = () => {
                if (!connectResolved) {
                    connectResolved = true;
                    try {
                        connectSocket.destroy();
                    } catch (e) {
                        // Ignore cleanup errors
                    }
                }
            };

            connectSocket.setTimeout(timeout);

            connectSocket.on("connect", () => {
                output.debug(`- definitely in use on ${host} (connection successful)`);
                connectCleanup();
                resolve(true);
            });

            connectSocket.on("timeout", () => {
                output.debug(`- connect timeout on ${host}, trying bind test`);
                connectCleanup();
                tryBindTest();
            });

            connectSocket.on("error", (err: any) => {
                connectCleanup();

                if (err.code === "ECONNREFUSED") {
                    output.debug(`- free on ${host} (connection refused)`);
                    resolve(false);
                } else if (err.code === "ECONNRESET") {
                    output.debug(`- likely in use on ${host} (connection reset)`);
                    resolve(true);
                } else {
                    output.debug(`- connect error ${err.code} on ${host}, trying bind test`);
                    tryBindTest();
                }
            });

            connectSocket.connect(port, host);

            function tryBindTest() {
                const server = net.createServer();
                let bindResolved = false;

                const bindCleanup = () => {
                    if (!bindResolved) {
                        bindResolved = true;
                        try {
                            server.close();
                        } catch (e) {
                            // Ignore cleanup errors
                        }
                    }
                };

                const bindTimer = setTimeout(() => {
                    output.debug(`- bind test timed out on ${host}, assuming in use`);
                    bindCleanup();
                    resolve(true);
                }, timeout);

                server.once("error", (err: any) => {
                    if (bindResolved) return;
                    bindCleanup();
                    clearTimeout(bindTimer);

                    if (err.code === "EADDRINUSE") {
                        output.debug(`- in use on ${host} (bind failed)`);
                        resolve(true);
                    } else {
                        output.debug(`- bind error ${err.code} on ${host}, assuming in use`);
                        resolve(true);
                    }
                });

                server.once("listening", () => {
                    if (bindResolved) return;
                    bindCleanup();
                    clearTimeout(bindTimer);
                    output.debug(`- free on ${host} (bind successful)`);
                    resolve(false);
                });

                server.listen({
                    port,
                    host,
                    ipv6Only: host === "::",
                    exclusive: true
                });
            }
        });
    }

    async function checkPortUnix(port: number, host: string, timeout = 2000): Promise<boolean> {
        return new Promise<boolean>((resolve) => {
            const server = net.createServer();
            let resolved = false;

            const cleanup = () => {
                clearTimeout(timer);
                if (!resolved) {
                    resolved = true;
                    server.close();
                }
            };

            const timer = setTimeout(() => {
                output.debug(`- check timed out on ${host}, assuming free`);
                cleanup();
                resolve(false); // Assume not in use if timed out
            }, timeout);

            server.once("error", (err: any) => {
                if (resolved) return;
                cleanup();

                if (err.code === "EADDRINUSE") {
                    output.debug(`- in use on ${host}`);
                    resolve(true);
                } else {
                    output.debug(`Error ${err.code} checking ${host}:${port}`);
                    resolve(true); // Treat unknown errors as in-use
                }
            });

            server.once("listening", () => {
                if (resolved) return;
                cleanup();
                output.debug(`- free on ${host}`);
                server.close(() => resolve(false));
            });

            server.listen({ port, host, ipv6Only: host === "::" });
        });
    }

    output.debug(`utils.isPortInUse: Checking port ${port}:`);
    for (const host of hosts) {
        let inUse: boolean;
        if (os.platform() === "win32") {
            inUse = await checkPortWindows(port, host);
        } else {
            inUse = await checkPortUnix(port, host);
        }
        if (inUse) return true;
    }
    return false;
}

export function getTempFolder() {
    const tempDirPath = os.tmpdir();
    return fs.realpathSync(tempDirPath);
}

export async function closeOcpCadViewerTab() {
    for (const group of vscode.window.tabGroups.all) {
        for (const tab of group.tabs) {
            if (tab.label === "OCP CAD Viewer") {
                await vscode.window.tabGroups.close(tab);
                return;
            }
        }
    }
}

export function editorColumns(): number {
    const visibleEditors = vscode.window.visibleTextEditors || [];
    const visibleNotebookEditors = vscode.window.visibleNotebookEditors || [];
    var result = 1;

    for (const editor of visibleEditors) {
        if (editor.viewColumn !== undefined) {
            result = Math.max(result, editor.viewColumn);
        }
    }
    for (const editor of visibleNotebookEditors) {
        if (editor.viewColumn !== undefined) {
            result = Math.max(result, editor.viewColumn);
        }
    }
    output.debug(`utils.editorColumns: Number of visible columns: ${result}`);
    return result;
}

export function getEditorColumn(document: vscode.TextDocument) {
    const editor = vscode.window.visibleTextEditors.find((e) => e.document === document);
    return editor?.viewColumn ?? 1;
}

export function getViewColumn(label: string): number {
    const tabGroups = vscode.window.tabGroups.all;
    for (const group of tabGroups) {
        for (const tab of group.tabs) {
            if (tab.label === label) {
                return group.viewColumn;
            }
        }
    }
    return 0;
}

export function getViewerColumn(): number {
    return getViewColumn("OCP CAD Viewer");
}

export function focusGroup(n: number) {
    const commands = [
        "workbench.action.focusLastEditorGroup",
        "workbench.action.focusFirstEditorGroup",
        "workbench.action.focusSecondEditorGroup",
        "workbench.action.focusThirdEditorGroup",
        "workbench.action.focusFourthEditorGroup",
        "workbench.action.focusFifthEditorGroup",
        "workbench.action.focusSixthEditorGroup",
        "workbench.action.focusSeventhEditorGroup",
        "workbench.action.focusEightEditorGroup",
        "workbench.action.focusEditorGroup"
    ];
    vscode.commands.executeCommand(commands[n == 0 || n > 8 ? 0 : n]);
}
