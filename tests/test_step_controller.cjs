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
let probeOutput = "usage: python -m ocp_vscode [--show-step FILE] [--step-backend]";
let probeError;
let probeKilled = false;
let backendResult = { ok: true };
let delayBackend = false;
let finishBackend;
const errors = [];
const probes = [];
const configurationReads = [];
const configurationValues = new Map();

function fakeExecFile(executable, args, options, callback) {
    const process = { kill() { probeKilled = true; } };
    probes.push({ executable, args, options });
    setImmediate(() => callback(probeError, probeOutput, probeError ? "No module named ocp_vscode" : ""));
    return process;
}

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
    if (args.includes("--step-backend")) {
        if (failBackend) {
            setImmediate(() => process.emit("error", new Error("interpreter unavailable")));
        } else {
            const socket = new WebSocket(`ws://127.0.0.1:${port}`);
            process.socket = socket;
            socket.on("open", () => socket.send("L:Python listener"));
            socket.on("message", (data) => {
                if (!JSON.parse(data.toString()).model) return;
                finishBackend = () => {
                    const ack = new WebSocket(`ws://127.0.0.1:${port}`);
                    ack.on("open", () => {
                        ack.send(`A:${JSON.stringify(backendResult)}`);
                        ack.close();
                    });
                    ack.on("error", (error) => process.emit("error", error));
                };
                if (!delayBackend) finishBackend();
            });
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
                workspace: {
                    getConfiguration(section, resource) {
                        configurationReads.push({ section, resource });
                        return { get: (name) => configurationValues.get(resource)?.[name] };
                    }
                },
                window: { showErrorMessage(message) { errors.push(message); } }
            };
        }
        if (request === "child_process") return { spawn: fakeSpawn, execFile: fakeExecFile };
        if (request === "./viewer") {
            return {
                OCPCADViewer: {
                    async createOrShow() {},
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

test("the Python viewer backend starts with the interpreter selected before opening the panel", async () => {
    const controller = new OCPCADController({}, 0, {}, {});
    controller.startCommandServer = async () => true;
    let usedPython;
    controller.startBackend = async python => { usedPython = python; };
    await controller.start(1, "C:\\selected\\python.exe");
    assert.equal(usedPython, "C:\\selected\\python.exe");
});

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
                } else if (data.type === "stepReady") {
                    result.measurementReady = true;
                } else if (data.type === "stepLoading") {
                    result.measurementReady = false;
                    result.reloading = true;
                } else if (data.type === "stepUnavailable") {
                    result.measurementUnavailable = true;
                } else if (typeof data === "string" && JSON.parse(data).type === "data") {
                    result.modelDisplayed = true;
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

test("STEP settings send only changed values", async () => {
    const c = controller();
    const messages = [];
    try {
        configurationReads.length = 0;
        configurationValues.set(undefined, { theme: "dark", axes: false });
        c.view = { postMessage: async (message) => { messages.push(message); return true; } };
        c.viewerSettings = c.config();
        assert.deepEqual(configurationReads.map(read => read.resource), [undefined, undefined]);
        configurationValues.set(undefined, { theme: "light", axes: false });
        await c.pushSettings();
        assert.deepEqual(messages, [{ type: "settings", config: { theme: "light" } }]);
        await c.pushSettings();
        assert.equal(messages.length, 1);
    } finally {
        configurationValues.delete(undefined);
        await c.dispose();
    }
});

test("isolated STEP sessions use separate ports and argument-safe processes", async () => {
    launches.length = 0;
    probes.length = 0;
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
        assert.equal(probes.length, 2);
        assert.deepEqual(probes[0].args, ["-I", "-m", "ocp_vscode", "--help"]);
        assert.equal(probes[0].executable, "C:\\Python with spaces\\python.exe");
        assert.equal(probes[0].options.cwd, os.tmpdir());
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

test("an older backend is rejected before starting a STEP session", async () => {
    probeOutput = "usage: python -m ocp_vscode [--show-step FILE] [--port PORT]";
    launches.length = 0;
    const c = controller();
    try {
        await assert.rejects(c.startStep(panel(), "old-python", "C:\\part.step"), /does not support STEP viewing/);
        assert.equal(launches.length, 0);
    } finally {
        probeOutput = "usage: python -m ocp_vscode [--show-step FILE] [--step-backend]";
        await c.dispose();
    }
});

test("the model appears before the measurement backend acknowledgement", async () => {
    delayBackend = true;
    finishBackend = undefined;
    const c = controller();
    const p = panel();
    let completed = false;
    const start = c.startStep(p, "python", "C:\\part.step").then(() => { completed = true; });
    try {
        while (!finishBackend) await new Promise(resolve => setTimeout(resolve, 5));
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.equal(completed, false);
        assert.equal(p.modelDisplayed, true);
        assert.equal(p.measurementReady, undefined);
        finishBackend();
        await start;
        assert.equal(p.measurementReady, true);
    } finally {
        delayBackend = false;
        await c.dispose();
    }
});

test("STEP reload starts a new loader and waits for updated measurement geometry", async () => {
    launches.length = 0;
    const c = controller();
    const p = panel();
    try {
        await c.startStep(p, "python", "C:\\part.step");
        delayBackend = true;
        finishBackend = undefined;
        let completed = false;
        const reload = c.reloadStep("python", "C:\\part.step").then(() => { completed = true; });
        while (!finishBackend) await new Promise(resolve => setTimeout(resolve, 5));
        assert.equal(p.reloading, true);
        assert.equal(p.measurementReady, false);
        assert.equal(completed, false);
        assert.equal(launches.filter(launch => launch.args.includes("--show-step")).length, 2);
        assert.equal(launches.filter(launch => launch.args.includes("--step-backend")).length, 1);
        finishBackend();
        await reload;
        assert.equal(p.measurementReady, true);
    } finally {
        delayBackend = false;
        await c.dispose();
    }
});

test("a late acknowledgement from a failed reload cannot enable measurements for the next model", async () => {
    const c = controller();
    const p = panel();
    try {
        await c.startStep(p, "python", "C:\\part.step");
        delayBackend = true;
        finishBackend = undefined;
        const first = c.reloadStep("python", "C:\\part.step");
        while (!finishBackend) await new Promise(resolve => setTimeout(resolve, 5));
        const acknowledgeFirst = finishBackend;
        p.emit("modelLoadError", "render failed");
        await assert.rejects(first, /render failed/);

        finishBackend = undefined;
        let completed = false;
        const second = c.reloadStep("python", "C:\\part.step").then(() => { completed = true; });
        while (!finishBackend) await new Promise(resolve => setTimeout(resolve, 5));
        acknowledgeFirst();
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(completed, false);
        assert.equal(p.measurementReady, false);
        finishBackend();
        await second;
        assert.equal(p.measurementReady, true);
    } finally {
        delayBackend = false;
        await c.dispose();
    }
});

test("measurement deserialization errors leave the model available", async () => {
    backendResult = { ok: false, error: "bad geometry" };
    const c = controller();
    const p = panel();
    try {
        await c.startStep(p, "python", "C:\\part.step");
        assert.equal(p.modelDisplayed, true);
        assert.equal(p.measurementUnavailable, true);
        assert.match(c.measurementError, /measurement geometry failed to load: bad geometry/);
    } finally {
        backendResult = { ok: true };
        await c.dispose();
    }
});

test("missing measurement acknowledgement leaves the rendered model available", async () => {
    delayBackend = true;
    const c = controller();
    const p = panel();
    const wait = c.waitUntil.bind(c);
    c.waitUntil = (predicate, description, timeout) =>
        wait(predicate, description, description === "STEP measurement geometry to load" ? 20 : timeout);
    try {
        await c.startStep(p, "python", "C:\\part.step");
        assert.equal(p.modelDisplayed, true);
        assert.equal(p.measurementUnavailable, true);
        assert.match(c.measurementError, /Timed out waiting for STEP measurement geometry/);
    } finally {
        delayBackend = false;
        await c.dispose();
    }
});

test("a backend disconnect while loading leaves the rendered model available", async () => {
    delayBackend = true;
    finishBackend = undefined;
    launches.length = 0;
    const c = controller();
    const p = panel();
    const start = c.startStep(p, "python", "C:\\part.step");
    try {
        while (!finishBackend) await new Promise(resolve => setTimeout(resolve, 5));
        launches.find(launch => launch.args.includes("--step-backend")).process.socket.terminate();
        await start;
        assert.equal(p.modelDisplayed, true);
        assert.equal(p.measurementUnavailable, true);
        assert.match(c.measurementError, /measurement backend disconnected/);
    } finally {
        delayBackend = false;
        await c.dispose();
    }
});

test("a backend disconnect after startup disables measurements", async () => {
    launches.length = 0;
    errors.length = 0;
    const c = controller();
    const p = panel();
    try {
        await c.startStep(p, "python", "C:\\part.step");
        launches.find(launch => launch.args.includes("--step-backend")).process.socket.terminate();
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(p.measurementUnavailable, true);
        assert.equal(errors.length, 1);
        p.emit("status", { activeTool: "None" });
        p.emit("status", { selectedShapeIDs: [] });
        assert.equal(errors.length, 1);
    } finally {
        await c.dispose();
    }
});

test("a failed backend probe reports the interpreter and underlying error", async () => {
    probeError = new Error("Python exited");
    const c = controller();
    try {
        await assert.rejects(c.startStep(panel(), "broken-python", "C:\\part.step"),
            /broken-python.*No module named ocp_vscode/);
    } finally {
        probeError = undefined;
        await c.dispose();
    }
});

test("closing the editor stops an in-progress compatibility probe", async () => {
    probeKilled = false;
    const c = controller();
    const start = c.startStep(panel(), "python", "C:\\part.step");
    await c.dispose();
    await assert.rejects(start, /Viewer was closed/);
    assert.equal(probeKilled, true);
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
