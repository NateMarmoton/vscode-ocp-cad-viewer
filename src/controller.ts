/* eslint-disable @typescript-eslint/naming-convention */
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
import * as vscode from "vscode";
import { OCPCADViewer } from "./viewer";
import { createServer, Server } from "http";
import { WebSocket, WebSocketServer } from "ws";
import * as output from "./output";
import { StatusManagerProvider } from "./statusManager";
import { getTempFolder } from "./utils";
import { removeState, getConfig } from "./state";
import { getAutomationShellConfig } from "./system/shell";
import { ChildProcess, execFile, spawn } from "child_process";

/**
 * The modifier keys for the platform VS Code runs on - where the keys are
 * pressed, which with a remote kernel is not where Python runs.
 *
 * The setting holds one map per platform, "macOS" and "default", so that one
 * settings.json serves every machine Settings Sync copies it to, and so that
 * whoever reads it sees which platform gets what. `meta` rotates, hides and
 * isolates, and `metaKey` is the Win/Super key on Windows and Linux, which
 * the desktop takes for itself, so there `meta` and `alt` swap physical keys.
 * A flat map - the setting's shape before this - is taken as it is, on every
 * platform, as it always was.
 */
function modifierKeys(options: vscode.WorkspaceConfiguration): Record<string, string> {
    const configured = options.get<Record<string, any>>("modifier_keys") ?? {};
    if (configured["default"] == null && configured["macOS"] == null) {
        return configured;
    }
    if (process.platform === "darwin" && configured["macOS"] != null) {
        return configured["macOS"];
    }
    return configured["default"] ?? configured["macOS"];
}

interface Message {
    type: string;
    action: string;
    data: string | undefined;
}

export class OCPCADController {
    private serverStarted = false;
    private disposed = false;
    private readonly stateChanged = new vscode.EventEmitter<void>();
    private webviewReady = false;
    private modelLoaded = false;
    private measurementReady = false;
    private measurementError: string | undefined;
    private stepLoaderStarted = false;
    private stepLoadId = 0;
    // Backend acknowledgements are ordered; a late one must not enable tools for a newer model.
    private readonly pendingStepMeasurements: number[] = [];
    private sessionError: string | undefined;
    private backendProcess: ChildProcess | undefined;
    private loaderProcess: ChildProcess | undefined;
    private probeProcess: ChildProcess | undefined;
    private isolated = false;
    server: Server | undefined;
    wss: WebSocketServer | undefined;
    pythonListener: WebSocket | undefined;
    pythonBackendTerminal: vscode.Terminal | undefined;
    statusController: StatusManagerProvider;
    statusBarItem: vscode.StatusBarItem;
    view: vscode.Webview | undefined;
    port: number;
    // An object, not the string "{}": it is JSON.stringify'd into the status
    // reply, and a string would arrive in Python as a str where a dict is
    // expected - a show() before the webview has pushed its first status
    // would fail on it. An empty object is the honest answer instead: no
    // viewer has reported anything changed yet.
    viewer_message: Record<string, any> = {};
    splash: boolean = true;
    private backendHasRegistered = false;
    // The settings the open viewer was started with or last sent, so that a
    // change of the settings sends only what changed: sending all of them would
    // undo what the user changed at the viewer's toolbar.
    private viewerSettings: Record<string, any> | null = null;

    constructor(
        private context: vscode.ExtensionContext,
        port: number,
        statusController: StatusManagerProvider,
        statusBarItem: vscode.StatusBarItem
    ) {
        this.port = port;
        this.statusController = statusController;
        this.statusBarItem = statusBarItem;
    }

    public isStarted(): boolean {
        return this.serverStarted;
    }

    public async logo() {
        // Everything the webview cannot work out for itself, in one message:
        // where the resources are, and what the settings say. The page is a
        // static file - nothing is substituted into it - so this is the whole
        // of the handshake, and it ends with the splash on screen.
        //
        // The names are the renderer's, like everything else that crosses this
        // boundary. The splash model itself is ocp-viewer-core's and does not
        // travel: the webview has the core loaded and asks it by name.
        var conf = this.config();
        this.viewerSettings = conf;
        return await this.view?.postMessage({
            type: "init",
            paths: {
                style: this.resourceUri("three-cad-viewer", "dist", "three-cad-viewer.css"),
                renderer: this.resourceUri(
                    "three-cad-viewer",
                    "dist",
                    "three-cad-viewer.esm.js"
                ),
                core: this.resourceUri("ocp-viewer-core", "src", "index.js")
            },
            settings: {
                keymap: conf["modifier_keys"],
                theme: conf["theme"],
                treeWidth: conf["tree_width"],
                glass: conf["glass"],
                tools: conf["tools"],
                up: conf["up"],
                control: conf["control"],
                isStep: this.isolated
            }
        });
    }

    /**
     * The settings changed: send the ones that differ to the open viewer.
     *
     * Once a model is shown, the viewer's reported state wins over the stored
     * settings at the next show, so a changed setting has to reach the viewer
     * itself. The page translates the names (ocp-viewer-core's `settings`
     * message) and applies what an open viewer can take; the rest applies with
     * the next model.
     */
    public async pushSettings() {
        if (this.view === undefined || this.viewerSettings === null) {
            return;
        }
        const next = this.config();
        const changed: Record<string, any> = {};
        for (const key of Object.keys(next)) {
            if (JSON.stringify(next[key]) !== JSON.stringify(this.viewerSettings[key])) {
                changed[key] = next[key];
            }
        }
        this.viewerSettings = next;
        if (Object.keys(changed).length === 0) {
            return;
        }
        output.debug(`OCPCADController.pushSettings: ${JSON.stringify(changed)}`);
        await this.view.postMessage({ type: "settings", config: changed });
    }

    private resourceUri(...segments: string[]): string {
        return this.view!.asWebviewUri(
            vscode.Uri.joinPath(this.context.extensionUri, "node_modules", ...segments)
        ).toString();
    }

    public config() {
        let options = vscode.workspace.getConfiguration("OcpCadViewer.view");

        const theme = options.get("theme");

        let c: Record<string, any> = {
            theme: theme,
            tree_width: options.get("tree_width"),
            control: options.get("orbit_control") ? "orbit" : "trackball",
            up: options.get("up"),
            glass: options.get("glass"),
            new_tree_behavior: options.get("new_tree_behavior"),
            tools: options.get("tools"),
            rotate_speed: options.get("rotate_speed"),
            zoom_speed: options.get("zoom_speed"),
            pan_speed: options.get("pan_speed"),
            cursor_pivot: options.get("cursor_pivot"),
            zoom_to_cursor: options.get("zoom_to_cursor"),
            axes: options.get("axes"),
            axes0: options.get("axes0"),
            black_edges: options.get("black_edges"),
            grid: [options.get("grid_XY"), options.get("grid_XZ"), options.get("grid_YZ")],
            center_grid: options.get("center_grid"),
            grid_font_size: options.get("grid_font_size"),
            collapse: options.get("collapse"),
            ortho: options.get("ortho"),
            ticks: options.get("ticks"),
            default_opacity: options.get("default_opacity"),
            reset_camera: options.get("reset_camera"),
            transparent: options.get("transparent"),
            explode: options.get("explode"),
            modifier_keys: modifierKeys(options)
        };
        options = vscode.workspace.getConfiguration("OcpCadViewer.render");
        c["angular_tolerance"] = options.get("angular_tolerance");
        c["deviation"] = options.get("deviation");
        c["default_color"] = options.get("default_color");
        c["default_edgecolor"] = options.get("default_edgecolor");
        c["default_facecolor"] = options.get("default_facecolor");
        c["default_thickedgecolor"] = options.get("default_thickedgecolor");
        c["default_vertexcolor"] = options.get("default_vertexcolor");
        c["ambient_intensity"] = options.get("ambient_intensity");
        c["direct_intensity"] = options.get("direct_intensity");
        c["metalness"] = options.get("metalness");
        c["roughness"] = options.get("roughness");
        c["python_enumeration"] = options.get("python_enumeration");
        c["_splash"] = this.splash;
        return c;
    }

    async start(column: number, python: string) {
        if (!this.serverStarted) {
            this.serverStarted = await this.startCommandServer();
            if (this.serverStarted) {
                output.debug("OCPCADController.start: Starting websocket server ...");
                await OCPCADViewer.createOrShow(this.context.extensionUri, this, column);
                let panel = OCPCADViewer.currentPanel;
                if (panel !== undefined) {
                    this.attachViewer(panel);
                }
                output.debug("OCPCADController.start: Starting backend ...");
                await this.startBackend(python);
            }
        }
    }

    private attachViewer(panel: OCPCADViewer) {
        this.view = panel.getView();
        this.view.onDidReceiveMessage((message) => {
            const msg = message;
            if (msg.command === "status") {
                this.viewer_message = message;
            } else if (msg.command === "log") {
                output.debug("Viewer.log: " + (msg.text ? msg.text : ""));
            } else if (msg.command === "started") {
                void this.logo();
            } else if (msg.command === "ready") {
                this.webviewReady = true;
                this.stateChanged.fire();
            } else if (msg.command === "modelLoaded") {
                this.modelLoaded = true;
                output.debug("STEP model rendered in viewer");
                this.stateChanged.fire();
            } else if (msg.command === "initializationError" || msg.command === "modelLoadError") {
                this.failSession(`Viewer error: ${msg.text}`);
            }
            if (this.pythonListener !== undefined && this.pythonListener.readyState === WebSocket.OPEN) {
                this.pythonListener.send(JSON.stringify(message));
            } else if (!this.isolated || !this.measurementError) {
                this.notifyBackendMissing(msg);
            }
        });
        const htmlPath = vscode.Uri.joinPath(this.context.extensionUri, "resources", "viewer.html");
        panel.update(fs.readFileSync(htmlPath.fsPath, "utf8"));
    }

    private failSession(message: string) {
        if (!this.disposed && this.sessionError === undefined) {
            this.sessionError = message;
            output.error(message);
            this.stateChanged.fire();
        }
    }

    private failMeasurement(message: string) {
        if (this.disposed || this.measurementError !== undefined) {
            return;
        }
        if (!this.stepLoaderStarted) {
            this.failSession(message);
            return;
        }
        this.measurementError = message;
        this.measurementReady = false;
        output.error(message);
        this.stateChanged.fire();
        void this.view?.postMessage({ type: "stepUnavailable" });
        void vscode.window.showErrorMessage(`OCP CAD Viewer: ${message}`);
    }

    private waitUntil(predicate: () => boolean, description: string, timeout: number): Promise<void> {
        return new Promise((resolve, reject) => {
            const finish = () => {
                if (this.disposed || this.sessionError || predicate()) {
                    clearTimeout(timer);
                    subscription.dispose();
                    if (this.disposed) {
                        reject(new Error("Viewer was closed."));
                    } else if (this.sessionError) {
                        reject(new Error(this.sessionError));
                    } else {
                        resolve();
                    }
                }
            };
            const subscription = this.stateChanged.event(finish);
            const timer = setTimeout(() => {
                subscription.dispose();
                reject(new Error(`Timed out waiting for ${description}.`));
            }, timeout);
            finish();
        });
    }

    private checkStepBackend(python: string): Promise<void> {
        return new Promise((resolve, reject) => {
            this.probeProcess = execFile(
                python,
                ["-I", "-m", "ocp_vscode", "--help"],
                { cwd: getTempFolder(), timeout: 30000, maxBuffer: 1024 * 1024 },
                (error, stdout, stderr) => {
                    this.probeProcess = undefined;
                    if (this.disposed) {
                        reject(new Error("Viewer was closed."));
                    } else if (error) {
                        const detail = stderr.trim() || error.message;
                        reject(new Error(
                            `Cannot check STEP support in Python '${python}': ${detail}. ` +
                            "Install a compatible ocp_vscode and its dependencies in this interpreter."
                        ));
                    } else if (!["--show-step", "--step-backend"].every(
                        (flag) => stdout.includes(flag)
                    )) {
                        reject(new Error(
                            `The ocp_vscode package in Python '${python}' does not support STEP viewing. ` +
                            "Install an ocp_vscode version that matches this extension and supports STEP viewing, then reopen the file."
                        ));
                    } else {
                        resolve();
                    }
                }
            );
        });
    }

    public async startStep(panel: vscode.WebviewPanel, python: string, filename: string) {
        await this.checkStepBackend(python);
        if (this.disposed) {
            throw new Error("Viewer was closed.");
        }
        // Port 0 gives this tab a private port, separate from Python show() discovery.
        this.isolated = true;
        this.serverStarted = await this.startCommandServer();
        if (this.disposed) {
            await this.stopCommandServer();
            throw new Error("Viewer was closed.");
        }
        if (!this.serverStarted) {
            throw new Error("Could not start the STEP viewer server.");
        }
        const viewer = OCPCADViewer.attach(panel, this);
        this.attachViewer(viewer);

        // Isolated Python and a temporary cwd avoid importing code beside the STEP file.
        // Argument arrays also keep paths with spaces intact without a shell.
        const backend = spawn(python, ["-I", "-u", "-m", "ocp_vscode", "--step-backend", "--port", String(this.port)], {
            cwd: getTempFolder(),
            shell: false
        });
        this.backendProcess = backend;
        let backendOutput = "";
        const record = (data: Buffer) => {
            const text = data.toString();
            backendOutput = (backendOutput + text).slice(-8000);
            output.info(`STEP backend: ${text.trimEnd()}`);
        };
        backend.stdout?.on("data", record);
        backend.stderr?.on("data", record);
        backend.on("error", (error) => this.failMeasurement(`Cannot start Python backend '${python}': ${error.message}`));
        backend.on("exit", (code, signal) => {
            this.backendProcess = undefined;
            this.failMeasurement(`Python backend exited (${code ?? signal}). ${backendOutput.trim()}`);
        });
        // The loader needs both the renderer and measurement backend to be ready.
        await this.waitUntil(() => this.webviewReady && this.pythonListener !== undefined, "viewer and measurement backend", 60000);

        await this.loadStep(python, filename);
    }

    public async reloadStep(python: string, filename: string): Promise<void> {
        if (this.disposed) {
            throw new Error("Viewer was closed.");
        }
        if (!this.pythonListener || this.pythonListener.readyState !== WebSocket.OPEN) {
            throw new Error("STEP measurement backend disconnected. Reopen the file to restart it.");
        }
        this.sessionError = undefined;
        this.measurementError = undefined;
        this.modelLoaded = false;
        this.measurementReady = false;
        if (!await this.view?.postMessage({ type: "stepLoading" })) {
            throw new Error("Could not notify the STEP viewer that the file is reloading.");
        }
        await this.loadStep(python, filename);
    }

    private async loadStep(python: string, filename: string): Promise<void> {
        this.stepLoadId++;
        this.stepLoaderStarted = true;
        const loader = spawn(python, ["-I", "-u", "-m", "ocp_vscode", "--show-step", filename, "--port", String(this.port)], {
            cwd: getTempFolder(),
            shell: false
        });
        this.loaderProcess = loader;
        let loaderOutput = "";
        const recordLoader = (data: Buffer) => {
            const text = data.toString();
            loaderOutput = (loaderOutput + text).slice(-12000);
            output.info(`STEP loader: ${text.trimEnd()}`);
        };
        loader.stdout?.on("data", recordLoader);
        loader.stderr?.on("data", recordLoader);
        loader.on("error", (error) => this.failSession(`Cannot start STEP loader '${python}': ${error.message}`));
        let loaderSucceeded = false;
        const loaderClosed = new Promise<void>((resolve) => {
            loader.on("close", (code, signal) => {
                this.loaderProcess = undefined;
                if (code === 0) {
                    loaderSucceeded = true;
                    this.stateChanged.fire();
                } else {
                    this.failSession(`STEP loader exited (${code ?? signal}). ${loaderOutput.trim()}`);
                }
                resolve();
            });
        });
        try {
            await this.waitUntil(
                () => loaderSucceeded && this.modelLoaded,
                "STEP model to load",
                300000
            );
        } catch (error) {
            if (this.loaderProcess === loader) {
                loader.kill();
            }
            await loaderClosed;
            throw error;
        }
        try {
            await this.waitUntil(
                () => this.measurementReady || this.measurementError !== undefined,
                "STEP measurement geometry to load",
                300000
            );
        } catch (error) {
            if (this.disposed || this.sessionError) {
                throw error;
            }
            this.failMeasurement(error instanceof Error ? error.message : String(error));
        }
        if (this.measurementError) {
            return;
        }
        if (!await this.view?.postMessage({ type: "stepReady" })) {
            throw new Error("Could not notify the STEP viewer that measurements are ready.");
        }
        if (this.sessionError || this.disposed) {
            throw new Error(this.sessionError || "Viewer was closed.");
        }
        if (this.measurementError) {
            void this.view?.postMessage({ type: "stepUnavailable" });
        }
    }

    public startCommandServer(): Promise<boolean> {
        return new Promise<boolean>((resolve, reject) => {
            output.debug("OCPCADController.startCommandServer: Starting websocket server");
            const httpServer = createServer();
            const wss = new WebSocketServer({
                server: httpServer,
                maxPayload: 256 * 1024 * 1024,
                // Only Python talks to this socket: the user's scripts and the
                // measurement backend's listener, neither of which sends an
                // Origin header. The webview talks to the extension through
                // postMessage. An Origin therefore means a web page in some
                // browser, which could otherwise read the status, push models,
                // take the backend's place or have screenshots written to any
                // path.
                verifyClient: (info, done) => {
                    if (info.origin === undefined) {
                        done(true);
                    } else {
                        output.info(
                            `OCPCADController.startCommandServer: refused a connection from origin ${info.origin}`
                        );
                        done(false, 403, "Forbidden");
                    }
                }
            });
            this.wss = wss;

            wss.on("connection", (socket) => {
                // output.info("OCPCADController.connection: Client connected");

                socket.on("message", (message) => {
                    try {
                        const raw_data = message.toString();
                        const messageType = raw_data.substring(0, 1);
                        output.debug(`OCPCADController.messages: message ${messageType} received`);
                        var data = message.toString().substring(2);
                        if (messageType === "C") {
                            var cmd = JSON.parse(data);
                            if (cmd === "status") {
                                socket.send(JSON.stringify(this.viewer_message));
                            } else if (cmd === "config") {
                                socket.send(JSON.stringify(this.config()));
                            } else if (cmd.type === "screenshot") {
                                this.view?.postMessage(JSON.stringify(cmd));
                            } else if (cmd.type === "set_relative_time") {
                                this.view?.postMessage(JSON.stringify(cmd));
                            }
                        } else if (messageType === "D") {
                            output.debug("OCPCADController.messages: Received a new model");
                            output.debug(
                                "OCPCADController.messages: config=" + JSON.stringify(getConfig())
                            );
                            this.view?.postMessage(data);
                            output.debug("OCPCADController.messages: Posted model to view");
                            if (this.splash) {
                                this.splash = false;
                            }
                        } else if (messageType === "S") {
                            output.debug("OCPCADController.messages: Received a config");
                            this.view?.postMessage(data);
                            output.debug("OCPCADController.messages: Posted config to view");
                        } else if (messageType === "L") {
                            this.pythonListener = socket;
                            this.backendHasRegistered = true;
                            this.stateChanged.fire();
                            output.debug(`OCPCADController.messages: ${data} registered`);
                        } else if (messageType === "B") {
                            if (this.pythonListener !== undefined) {
                                if (this.isolated) {
                                    this.pendingStepMeasurements.push(this.stepLoadId);
                                }
                                this.pythonListener.send(data);
                                socket.send(JSON.stringify({ ok: true }));
                                output.debug(
                                    "OCPCADController.messages: Model data sent to the backend"
                                );
                            } else {
                                socket.send(JSON.stringify({ ok: false, reason: "no_backend" }));
                                output.debug(
                                    "OCPCADController.messages: B-message dropped — no backend listener"
                                );
                            }
                        } else if (messageType === "A" && this.isolated) {
                            const result = JSON.parse(data);
                            if (this.pendingStepMeasurements.shift() !== this.stepLoadId) {
                                return;
                            }
                            if (result.ok === true && !this.measurementError) {
                                this.measurementReady = true;
                                this.stateChanged.fire();
                            } else if (result.ok !== true) {
                                this.failMeasurement(`STEP measurement geometry failed to load: ${result.error || "Unknown error"}`);
                            }
                        } else if (messageType === "R") {
                            this.view?.postMessage(data);
                            output.debug("OCPCADController.messages: Backend response received.");
                        }
                    } catch (error: any) {
                        output.error(`Server error: ${error.message}`);
                    }
                });

                socket.on("close", () => {
                    // output.info(
                    //     "OCPCADController.connection: Client disconnected"
                    // );
                    if (this.pythonListener === socket) {
                        this.pythonListener = undefined;
                        if (this.isolated) {
                            this.failMeasurement("STEP measurement backend disconnected.");
                        }
                        output.debug("Listener deregistered");
                    }
                });
            });

            wss.on("error", (error) => {
                output.error(
                    `OCPCADController.startCommandServer: : Server error: ${error.message}`
                );
            });

            httpServer.on("error", (error) => {
                output.error(
                    `OCPCADController.startCommandServer: : Server error: ${error.message}`
                );
                resolve(false);
            });

            // Loopback only: without a host Node listens on every interface,
            // and anyone on the same network could reach the socket. The
            // Python clients connect to 127.0.0.1 (ocp-viewer-core's
            // DEFAULT_HOST).
            httpServer.listen(this.port, "127.0.0.1", () => {
                const address = httpServer.address();
                if (address !== null && typeof address !== "string") {
                    this.port = address.port;
                }
                output.info(
                    `OCPCADController.startCommandServer: Server listening on port ${this.port}`
                );
                this.server = httpServer;
                resolve(true);
            });
        });
    }

    /**
     * Starts the python backend server
     */
    public async startBackend(python: string) {
        let cwd = getTempFolder();
        output.debug(`Backend.startBackend: Use folder ${cwd}`);

        output.debug(`Backend.startBackend: Use python interpeter ${python}`);

        const shellConfig = getAutomationShellConfig();
        let pythonBackendTerminal = vscode.window.createTerminal({
            name: "OCP backend",
            cwd: cwd,
            // Prevent VS Code from restoring this terminal across window
            // reloads. Without this, the panel reappears with replayed
            // scrollback and a fresh shell, looking like a leftover backend.
            isTransient: true,
            ...shellConfig
        });
        pythonBackendTerminal.show();
        output.debug("Backend.startBackend: Terminal started");

        const delay = vscode.workspace.getConfiguration("OcpCadViewer.advanced")["terminalDelay"];
        const autohide =
            vscode.workspace.getConfiguration("OcpCadViewer.advanced")["autohideTerminal"];
        setTimeout(() => {
            output.debug(`Backend.startBackend: Starting Python backend with delay ${delay}`);
            const shellCommandPrefix =
                vscode.workspace.getConfiguration("OcpCadViewer.advanced")["shellCommandPrefix"];
            pythonBackendTerminal.sendText(
                `${shellCommandPrefix}"${python}" -m ocp_vscode --backend --port ${this.port}`
            );
            if (autohide) {
                pythonBackendTerminal.hide();
            }
            output.info("Backend.startBackend: Python backend running");
        }, delay);
        this.pythonBackendTerminal = pythonBackendTerminal;
    }

    private notifyBackendMissing(message: any) {
        const command = message?.command;

        // log/started are viewer-internal events; never relevant.
        if (command === "log" || command === "started") {
            return;
        }

        // Suppress until the backend has connected at least once: avoids the
        // false alarm during the startup window where the viewer is up but
        // the python backend hasn't yet sent its "L" registration.
        if (!this.backendHasRegistered) {
            return;
        }

        // `status` is dual-purpose: it carries camera updates (every frame
        // while the user pans/orbits) AND click/tool events (activeTool,
        // selectedShapeIDs). Only the latter is a backend request. Without
        // this discrimination we'd dialog-spam on every camera frame.
        if (command === "status") {
            const text = message?.text;
            const isClickIntent =
                text !== null &&
                typeof text === "object" &&
                ("activeTool" in text || "selectedShapeIDs" in text);
            if (!isClickIntent) {
                return;
            }
        }

        vscode.window.showErrorMessage(
            `OCP CAD Viewer: backend on port ${this.port} is not connected. ` +
                `Restart it in the OCP backend terminal, or reopen the viewer.`
        );
    }

    public async stopCommandServer(): Promise<boolean> {
        // Force-terminate live WS clients first; otherwise httpServer.close()
        // waits forever for long-lived connections to drain.
        if (this.wss !== undefined) {
            for (const client of this.wss.clients) {
                try {
                    client.terminate();
                } catch {
                    /* ignore */
                }
            }
            await new Promise<void>((resolve) => this.wss!.close(() => resolve()));
            this.wss = undefined;
        }

        if (this.server === undefined) {
            return false;
        }
        return new Promise<boolean>((resolve) => {
            this.server!.close((error) => {
                if (error) {
                    output.error(
                        `OCPCADController.stopCommandServer: Server error ${error.message}`
                    );
                    resolve(false);
                } else {
                    resolve(true);
                }
            });
            this.server = undefined;
        });
    }

    public async dispose() {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.stateChanged.fire();
        this.probeProcess?.kill();
        if (!this.serverStarted) {
            return;
        }
        this.serverStarted = false;
        output.debug("OCPCADController.dispose");

        // Polite stop is best-effort; closing the WS below is what actually
        // unblocks Python's recv() and lets it exit cleanly via its
        // `except Exception: break` path in comms.py.
        try {
            this.pythonListener?.send('{"command": "stop"}');
        } catch {
            /* ignore */
        }

        await this.stopCommandServer();

        this.loaderProcess?.kill();
        this.backendProcess?.kill();
        this.pythonBackendTerminal?.dispose();
        this.pythonBackendTerminal = undefined;

        // STEP tabs never register in the shared viewer state or own its status bar.
        if (!this.isolated) {
            await removeState(this.port);
            this.statusController.refresh("<none>");
            this.statusBarItem.hide();
        }
        this.stateChanged.dispose();
        output.info("OCPCADController.dispose: Server is shut down");
    }
}
