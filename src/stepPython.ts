import * as vscode from "vscode";
import {
    getActivePythonResource, getPythonOverride, getPythonPathForDisplay,
    setWorkspacePythonOverride, validatePythonPath, getVariableForm, initializePythonOverrideContext
} from "./utils";
import { StatusManagerProvider } from "./statusManager";
import * as output from "./output";

export class PythonInterpreterProvider implements vscode.WebviewViewProvider {
    private view?: vscode.WebviewView;
    private generation = 0;

    constructor(
        private readonly extensionUri: vscode.Uri,
        private readonly statusManager: StatusManagerProvider
    ) {}

    resolveWebviewView(view: vscode.WebviewView): void {
        this.view = view;
        const resources = vscode.Uri.joinPath(this.extensionUri, "resources");
        view.webview.options = { enableScripts: true, localResourceRoots: [resources] };
        const script = view.webview.asWebviewUri(vscode.Uri.joinPath(resources, "manager.js"));
        view.webview.html = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${view.webview.cspSource}; style-src 'unsafe-inline';">
<style>
body { padding: 12px 16px; color: var(--vscode-foreground); font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); }
button.primary { display: block; width: 100%; margin-bottom: 8px; padding: 6px 10px; border: 0; color: var(--vscode-button-foreground); background: var(--vscode-button-background); cursor: pointer; }
button.primary:hover { background: var(--vscode-button-hoverBackground); }
button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
.label { margin-top: 14px; color: var(--vscode-descriptionForeground); font-size: .9em; }
.path { margin: 5px 0 16px; padding: 8px; border: 1px solid var(--vscode-input-border, transparent); background: var(--vscode-input-background); color: var(--vscode-input-foreground); overflow-wrap: anywhere; user-select: text; }
.mode { color: var(--vscode-descriptionForeground); font-size: .9em; margin-bottom: 16px; }
.section { border-top: 1px solid var(--vscode-panel-border); padding-top: 10px; }
.row { display: flex; align-items: center; gap: 6px; min-height: 24px; }
.row span:first-child { flex: 1; overflow-wrap: anywhere; }
.muted { color: var(--vscode-descriptionForeground); }
.detail { padding-left: 16px; color: var(--vscode-descriptionForeground); }
.action { color: var(--vscode-textLink-foreground); background: none; border: 0; cursor: pointer; padding: 2px 4px; }
.action:hover { color: var(--vscode-textLink-activeForeground); text-decoration: underline; }
</style></head><body>
<button class="primary" data-command="selectPython">Specify Python Interpreter</button>
<button class="primary" data-command="resetPython">Use Default Project Interpreter</button>
<div class="label">Current interpreter</div>
<div id="python-path" class="path" aria-live="polite">Loading...</div>
<div id="python-mode" class="mode"></div>
<button class="primary" data-command="installDependencies" title="Install the OCP backend and STEP viewing dependencies into the interpreter shown above.">Install OCP Dependencies</button>
<div id="status" class="section"></div>
<script src="${script}"></script>
</body></html>`;
        view.webview.onDidReceiveMessage(message => {
            void this.handleMessage(message);
        });
        view.onDidDispose(() => {
            if (this.view === view) {
                this.view = undefined;
            }
        });
        this.refresh();
    }

    private async handleMessage(message: { command?: string; library?: string }): Promise<void> {
        if (message.command === "ready") {
            this.refresh();
            return;
        }
        const commands: Record<string, string> = {
            selectPython: "ocpCadViewer.selectPython",
            resetPython: "ocpCadViewer.resetPython",
            installDependencies: "ocpCadViewer.installDependencies",
            openViewer: "ocpCadViewer.openViewer",
            openConsole: "ocpCadViewer.openConsole",
            installJupyter: "ocpCadViewer.installJupyterExtension",
            preferences: "ocpCadViewer.preferences"
        };
        try {
            if (message.command === "quickstartBuild123d" || message.command === "quickstartCadquery") {
                await vscode.commands.executeCommand(
                    "ocpCadViewer.quickstart",
                    message.command === "quickstartBuild123d" ? "build123d" : "cadquery"
                );
            } else if (message.command === "paste" && message.library &&
                this.statusManager.libraries.includes(message.library)) {
                await vscode.commands.executeCommand("ocpCadViewer.pasteSnippet", { label: message.library });
            } else if (message.command && Object.prototype.hasOwnProperty.call(commands, message.command)) {
                await vscode.commands.executeCommand(commands[message.command]);
            }
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            output.error(`Viewer Manager: ${detail}`);
            void vscode.window.showErrorMessage(`Viewer Manager: ${detail}`);
        }
    }

    refresh(): void {
        const view = this.view;
        if (!view) {
            return;
        }
        const generation = ++this.generation;
        void (async () => {
            const resource = getActivePythonResource();
            const override = await getPythonOverride(resource);
            let python: string;
            let mode: string;
            try {
                python = await getPythonPathForDisplay();
                if (override.source === "workspaceState") {
                    mode = `Specified in workspace state${override.variable ? ` (${override.variable})` : ""}`;
                } else if (override.source === "folder") {
                    mode = `Specified in .vscode\\settings.json${override.variable ? ` (${override.variable})` : ""}`;
                } else {
                    mode = `Project default${resource ? ` — ${resource.fsPath}` : ""}`;
                }
            } catch (error) {
                const detail = error instanceof Error ? error.message : String(error);
                output.error(`OCP Python: ${detail}`);
                python = override.path || "No project interpreter selected";
                mode = `Unavailable: ${detail}`;
            }
            if (this.view !== view || generation !== this.generation) {
                return;
            }
            await view.webview.postMessage({
                python, mode,
                installed: this.statusManager.installed,
                running: this.statusManager.running,
                port: this.statusManager.port,
                version: this.statusManager.version,
                libraries: this.statusManager.libraries,
                hasJupyterExtension: this.statusManager.hasJupyterExtension
            });
        })().catch(error => {
            output.error(`Cannot update Viewer Manager: ${error instanceof Error ? error.message : String(error)}`);
        });
    }
}

export function registerStepPython(
    context: vscode.ExtensionContext, statusManager: StatusManagerProvider,
    onSelectionChanged: () => Promise<void>
): PythonInterpreterProvider {
    // Initialize the workspace state context for Python override functions
    initializePythonOverrideContext(context);
    
    const provider = new PythonInterpreterProvider(context.extensionUri, statusManager);
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider("ocpCadStatus", provider),
        statusManager.onDidChangeTreeData(() => provider.refresh()),
        vscode.window.tabGroups.onDidChangeTabs(() => provider.refresh()),
        vscode.window.tabGroups.onDidChangeTabGroups(() => provider.refresh()),
        vscode.window.onDidChangeActiveTextEditor(() => provider.refresh()),
        vscode.workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration("OcpCadViewer.stepPythonPath")) {
                provider.refresh();
            }
        }),
        vscode.commands.registerCommand("ocpCadViewer.selectPython", async () => {
            const selection = await vscode.window.showOpenDialog({
                canSelectFiles: true,
                canSelectFolders: false,
                canSelectMany: false,
                openLabel: "Specify Python Interpreter",
                title: "Select the Python executable for OCP CAD Viewer"
            });
            if (!selection?.[0]) {
                return;
            }
            try {
                await validatePythonPath(selection[0].fsPath);
                const resource = getActivePythonResource();
                const variableForm = getVariableForm(selection[0].fsPath, resource);
                await setWorkspacePythonOverride(variableForm);
                void vscode.window.showInformationMessage(
                    "OCP Python interpreter updated for this workspace. Reopen STEP files to use it."
                );
            } catch (error) {
                const detail = error instanceof Error ? error.message : String(error);
                output.error(`Cannot specify OCP Python interpreter: ${detail}`);
                void vscode.window.showErrorMessage(`Cannot specify OCP Python interpreter: ${detail}`);
                return;
            }
            await onSelectionChanged();
        }),
        vscode.commands.registerCommand("ocpCadViewer.resetPython", async () => {
            try {
                await setWorkspacePythonOverride("");
                void vscode.window.showInformationMessage(
                    "OCP CAD Viewer will use the project interpreter in this workspace. Reopen STEP files to apply the change."
                );
            } catch (error) {
                const detail = error instanceof Error ? error.message : String(error);
                output.error(`Cannot reset OCP Python interpreter: ${detail}`);
                void vscode.window.showErrorMessage(`Cannot reset OCP Python interpreter: ${detail}`);
                return;
            }
            await onSelectionChanged();
        })
    );
    return provider;
}
