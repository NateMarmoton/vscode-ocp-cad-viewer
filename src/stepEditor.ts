import * as vscode from "vscode";
import { OCPCADController } from "./controller";
import { StatusManagerProvider } from "./statusManager";
import { getPythonPathForResource } from "./utils";
import * as output from "./output";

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
        panel.onDidDispose(() => {
            closed = true;
            this.controllers.delete(controller);
            void controller.dispose();
        });
        const cancellation = token.onCancellationRequested(() => {
            closed = true;
            this.controllers.delete(controller);
            void controller.dispose();
        });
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
                const python = await getPythonPathForResource(document.uri);
                if (closed) {
                    return;
                }
                await controller.startStep(panel, python, document.uri.fsPath);
            } catch (error) {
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
