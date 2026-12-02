import * as vscode from "vscode";
import { OCPCADController } from "./controller";
import { StatusManagerProvider } from "./statusManager";
import { getPythonPathForResource } from "./utils";
import * as output from "./output";
import * as path from "path";

class StepDocument implements vscode.CustomDocument {
    constructor(public readonly uri: vscode.Uri) {}
    dispose() {}
}

export class StepEditorProvider implements vscode.CustomReadonlyEditorProvider<StepDocument> {
    public static readonly viewType = "ocpCadViewer.stepEditor";
    private readonly controllers = new Set<OCPCADController>();

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly statusManager: StatusManagerProvider,
        private readonly statusBar: vscode.StatusBarItem
    ) {}

    openCustomDocument(uri: vscode.Uri): StepDocument {
        return new StepDocument(uri);
    }

    async pushSettings(): Promise<void> {
        await Promise.all([...this.controllers].map(controller => controller.pushSettings()));
    }

    resolveCustomEditor(
        document: StepDocument,
        panel: vscode.WebviewPanel,
        token: vscode.CancellationToken
    ): void {
        // Each STEP tab owns its controller rather than the shared Python viewer.
        const controller = new OCPCADController(this.context, 0, this.statusManager, this.statusBar);
        this.controllers.add(controller);
        let closed = false;
        let watcher: vscode.FileSystemWatcher | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let pending = false;
        let loading = true;
        let python: string;
        const close = () => {
            closed = true;
            if (timer !== undefined) {
                clearTimeout(timer);
            }
            watcher?.dispose();
            this.controllers.delete(controller);
            void controller.dispose();
        };
        panel.onDidDispose(close);
        const cancellation = token.onCancellationRequested(close);
        const refresh = async () => {
            if (closed || loading || !pending) {
                return;
            }
            loading = true;
            pending = false;
            try {
                await controller.reloadStep(python, document.uri.fsPath);
            } catch (error) {
                if (!closed) {
                    const detail = error instanceof Error ? error.message : String(error);
                    output.error(`Cannot reload STEP file ${document.uri.fsPath}: ${detail}`);
                    void panel.webview.postMessage({ type: "stepUnavailable" });
                    void vscode.window.showErrorMessage(`OCP CAD Viewer could not reload ${document.uri.fsPath}: ${detail}`);
                }
            } finally {
                loading = false;
                if (pending && timer === undefined) {
                    void refresh();
                }
            }
        };
        const changed = (uri: vscode.Uri) => {
            const eventPath = path.normalize(uri.fsPath);
            const documentPath = path.normalize(document.uri.fsPath);
            const sameFile = process.platform === "win32"
                ? eventPath.toLowerCase() === documentPath.toLowerCase()
                : eventPath === documentPath;
            if (closed || !sameFile) {
                return;
            }
            pending = true;
            if (timer !== undefined) {
                clearTimeout(timer);
            }
            timer = setTimeout(() => {
                timer = undefined;
                void refresh();
            }, 300);
        };
        panel.webview.options = { enableScripts: true };
        // Return before awaiting startup: VS Code must display the webview so it can signal readiness.
        void (async () => {
            try {
                if (document.uri.scheme !== "file") {
                    throw new Error("Only local STEP files are supported.");
                }
                if (!vscode.workspace.isTrusted) {
                    throw new Error("Trust this workspace before starting its Python interpreter.");
                }
                watcher = vscode.workspace.createFileSystemWatcher(
                    new vscode.RelativePattern(vscode.Uri.file(path.dirname(document.uri.fsPath)), "*")
                );
                watcher.onDidChange(changed);
                watcher.onDidCreate(changed);
                python = await getPythonPathForResource(document.uri);
                if (closed) {
                    return;
                }
                await controller.startStep(panel, python, document.uri.fsPath);
                loading = false;
                if (pending && timer === undefined) {
                    void refresh();
                }
            } catch (error) {
                if (timer !== undefined) {
                    clearTimeout(timer);
                    timer = undefined;
                }
                watcher?.dispose();
                this.controllers.delete(controller);
                await controller.dispose();
                if (closed) {
                    return;
                }
                const detail = error instanceof Error ? error.message : String(error);
                output.error(`Cannot open STEP file ${document.uri.fsPath}: ${detail}`);
                const escaped = detail.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
                panel.webview.html = `<!doctype html><html><body><h2>Cannot open STEP file</h2><pre>${escaped}</pre><p>Check the selected Python interpreter and install a compatible ocp_vscode and an OCCT provider. See the OCP CAD Viewer output for details.</p></body></html>`;
                const action = await vscode.window.showErrorMessage(
                    `OCP CAD Viewer could not open ${document.uri.fsPath}: ${detail}`,
                    "Specify Python Interpreter",
                    "Show Output"
                );
                if (action === "Specify Python Interpreter") {
                    await vscode.commands.executeCommand("ocpCadViewer.selectPython");
                } else if (action === "Show Output") {
                    output.show();
                }
            } finally {
                cancellation.dispose();
            }
        })();
    }
}
