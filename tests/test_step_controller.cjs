const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const test = require("node:test");
const { WebSocket } = require("ws");

const launches = [];
let stateRemovals = 0;
let failBackend = false;

class VSCodeEmitter {
    constructor() {
        this.emitter = new EventEmitter();
        this.event = (listener) => {
            this.emitter.on("change", listener);
            return { dispose: () => this.emitter.off("change", listener) };
        };
    }
    fire() { this.emitter.emit("change"); }
    dispose() { this.emitter.removeAllListeners(); }
}

function fakeSpawn(executable, args, options) {
    const process = new EventEmitter();
    process.stdout = new PassThrough();
    process.stderr = new PassThrough();
    process.kill = () => {
        process.socket?.terminate();
        return true;
    };
    launches.push({ executable, args, options, process });
    const port = Number(args[args.indexOf("--port") + 1]);
    if (args.includes("--backend")) {
        if (failBackend) {
            setImmediate(() => process.emit("error", new Error("interpreter unavailable")));
        } else {
            const socket = new WebSocket(`ws://127.0.0.1:${port}`);
            process.socket = socket;
            socket.on("open", () => socket.send("L:Python listener"));
            socket.on("error", (error) => process.emit("error", error));
        }
    } else {
        const socket = new WebSocket(`ws://127.0.0.1:${port}`);
        socket.on("open", () => {
            socket.send('D:{"type":"data","data":{"shapes":{"parts":[{}]}}}');
            socket.send('B:{"model":{"parts":[]}}');
        });
        socket.on("message", () => {
            socket.close();
            process.emit("close", 0, null);
        });
        socket.on("error", (error) => process.emit("error", error));
    }
    return process;
}

const originalLoad = Module._load;
Module._load = function (request, parent, ...rest) {
    if (parent?.filename.endsWith("\\out\\controller.js") || parent?.filename.endsWith("/out/controller.js")) {
        if (request === "vscode") {
            return {
                EventEmitter: VSCodeEmitter,
                Uri: { joinPath: (_root, ...parts) => ({ fsPath: path.join(process.cwd(), ...parts) }) },
                window: { showErrorMessage() {} }
            };
        }
        if (request === "child_process") return { spawn: fakeSpawn };
        if (request === "./viewer") {
            return {
                OCPCADViewer: {
                    attach(panel) {
                        return {
                            getView: () => panel.webview,
                            update: () => panel.emit("started", {})
                        };
                    }
                }
            };
        }
        if (request === "./output") return { info() {}, debug() {}, error() {} };
        if (request === "./utils") return { getTempFolder: () => os.tmpdir() };
        if (request === "./state") return { removeState: async () => { stateRemovals++; }, getConfig() {} };
        if (request === "./system/shell") return {};
    }
    return originalLoad.call(this, request, parent, ...rest);
};
const { OCPCADController } = require("../out/controller");
Module._load = originalLoad;

function panel() {
    let receive;
    const result = {
        emit(command, text) { receive({ command, text }); },
        webview: {
            onDidReceiveMessage(listener) { receive = listener; },
            asWebviewUri(uri) { return uri; },
            async postMessage(data) {
                if (data.type === "init") {
                    setImmediate(() => result.emit("ready", {}));
                } else if (typeof data === "string" && JSON.parse(data).type === "data") {
                    setImmediate(() => result.emit("modelLoaded", {}));
                }
                return true;
            }
        }
    };
    return result;
}

function controller() {
    const c = new OCPCADController(
        { extensionUri: {} }, 0, { refresh() {} }, { hide() {} }
    );
    c.logo = async function () {
        await this.view.postMessage({ type: "init" });
    };
    return c;
}

test("isolated STEP sessions use separate ports and argument-safe processes", async () => {
    launches.length = 0;
    stateRemovals = 0;
    const first = controller();
    const second = controller();
    const filename = "C:\\folder with spaces\\part.STP";
    try {
        await Promise.all([
            first.startStep(panel(), "C:\\Python with spaces\\python.exe", filename),
            second.startStep(panel(), "C:\\Python with spaces\\python.exe", filename)
        ]);
        assert.notEqual(first.port, second.port);
        assert.equal(launches.length, 4);
        for (const launch of launches) {
            assert.equal(launch.executable, "C:\\Python with spaces\\python.exe");
            assert.equal(launch.options.shell, false);
            assert.equal(launch.options.cwd, os.tmpdir());
            assert.deepEqual(launch.args.slice(0, 4), ["-I", "-u", "-m", "ocp_vscode"]);
            if (launch.args.includes("--show-step")) {
                assert.equal(launch.args[launch.args.indexOf("--show-step") + 1], filename);
            }
        }
        await first.dispose();
        assert.equal(second.isStarted(), true);
        assert.equal(stateRemovals, 0);
    } finally {
        await first.dispose();
        await second.dispose();
    }
});

test("a backend launch failure rejects rather than displaying success", async () => {
    failBackend = true;
    const c = controller();
    try {
        await assert.rejects(c.startStep(panel(), "missing-python", "C:\\missing.step"), /interpreter unavailable/);
    } finally {
        failBackend = false;
        await c.dispose();
    }
});
