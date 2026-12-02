const assert = require("node:assert/strict");
const Module = require("node:module");
const test = require("node:test");

let resolvePython;
const selectedPython = new Promise(resolve => { resolvePython = resolve; });
let opened;
let startupError;
let startStep;
const controllers = [];
const watchers = [];
const errors = [];
let reloadStep;
class Controller {
    constructor() {
        this.updates = 0;
        controllers.push(this);
    }
    async startStep(_panel, python, filename) {
        if (startupError) throw startupError;
        opened = { python, filename };
        if (startStep) await startStep();
    }
    async pushSettings() { this.updates++; }
    async reloadStep(python, filename) {
        this.reloads = (this.reloads || 0) + 1;
        if (reloadStep) await reloadStep(python, filename);
    }
    async dispose() { this.disposed = true; }
}

const originalLoad = Module._load;
Module._load = function (request, parent, ...rest) {
    if (parent?.filename.endsWith("\\out\\stepEditor.js") || parent?.filename.endsWith("/out/stepEditor.js")) {
        if (request === "vscode") return {
            Uri: { file: fsPath => ({ fsPath }) },
            RelativePattern: class { constructor(base, pattern) { this.base = base; this.pattern = pattern; } },
            workspace: {
                isTrusted: true,
                createFileSystemWatcher(pattern) {
                    const watcher = {
                        pattern,
                        onDidChange(callback) { this.change = callback; },
                        onDidCreate(callback) { this.create = callback; },
                        dispose() { this.disposed = true; }
                    };
                    watchers.push(watcher);
                    return watcher;
                }
            },
            window: { showErrorMessage: async message => { errors.push(message); } }
        };
        if (request === "./controller") return { OCPCADController: Controller };
        if (request === "./utils") return { getPythonPathForResource: () => selectedPython };
        if (request === "./output") return { error() {} };
    }
    return originalLoad.call(this, request, parent, ...rest);
};
const { StepEditorProvider } = require("../out/stepEditor");
Module._load = originalLoad;

test("the editor resolves before waiting for its interpreter and webview", async () => {
    const provider = new StepEditorProvider({}, {}, {});
    const panel = { webview: {}, onDidDispose() {} };
    const token = { onCancellationRequested: () => ({ dispose() {} }) };
    const result = provider.resolveCustomEditor(
        { uri: { scheme: "file", fsPath: "C:\\a path\\part.step" } }, panel, token
    );
    assert.equal(result, undefined);
    assert.equal(opened, undefined);
    resolvePython("C:\\Python\\python.exe");
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(opened, {
        python: "C:\\Python\\python.exe",
        filename: "C:\\a path\\part.step"
    });
});

test("settings reach open STEP controllers and stop after closure or cancellation", async () => {
    controllers.length = 0;
    const provider = new StepEditorProvider({}, {}, {});
    function open(filename) {
        let close;
        let cancel;
        const panel = { webview: {}, onDidDispose(callback) { close = callback; } };
        const token = { onCancellationRequested(callback) { cancel = callback; return { dispose() {} }; } };
        const uri = { scheme: "file", fsPath: filename };
        provider.resolveCustomEditor({ uri }, panel, token);
        return { close: () => close(), cancel: () => cancel() };
    }
    const first = open("C:\\first\\part.step");
    const second = open("C:\\second\\part.step");
    await new Promise(resolve => setImmediate(resolve));
    await provider.pushSettings();
    assert.deepEqual(controllers.map(controller => controller.updates), [1, 1]);

    first.close();
    await provider.pushSettings();
    assert.deepEqual(controllers.map(controller => controller.updates), [1, 2]);
    assert.equal(controllers[0].disposed, true);

    second.cancel();
    await provider.pushSettings();
    assert.deepEqual(controllers.map(controller => controller.updates), [1, 2]);
    assert.equal(controllers[1].disposed, true);
});

test("failed STEP startup removes the controller from settings updates", async () => {
    controllers.length = 0;
    startupError = new Error("backend failed");
    const provider = new StepEditorProvider({}, {}, {});
    const panel = { webview: {}, onDidDispose() {} };
    const token = { onCancellationRequested: () => ({ dispose() {} }) };
    try {
        provider.resolveCustomEditor({ uri: { scheme: "file", fsPath: "C:\\part.step" } }, panel, token);
        await new Promise(resolve => setImmediate(resolve));
        await provider.pushSettings();
        assert.equal(controllers[0].updates, 0);
        assert.equal(controllers[0].disposed, true);
        assert.match(panel.webview.html, /backend failed/);
    } finally {
        startupError = undefined;
    }
});

test("file changes and replacements are debounced and reloads are serialized", async () => {
    controllers.length = 0;
    watchers.length = 0;
    let finishReload;
    const calls = [];
    reloadStep = (python, filename) => {
        calls.push({ python, filename });
        if (calls.length === 1) return new Promise(resolve => { finishReload = resolve; });
    };
    const provider = new StepEditorProvider({}, {}, {});
    let close;
    const panel = { webview: { postMessage: async () => true }, onDidDispose(callback) { close = callback; } };
    const token = { onCancellationRequested: () => ({ dispose() {} }) };
    const uri = { scheme: "file", fsPath: "C:\\folder\\part.step", toString: () => "file:part" };
    try {
        provider.resolveCustomEditor({ uri }, panel, token);
        await new Promise(resolve => setImmediate(resolve));
        const watcher = watchers[0];
        watcher.change({ fsPath: "C:\\folder\\other.step" });
        watcher.change(uri);
        watcher.create(uri);
        await new Promise(resolve => setTimeout(resolve, 350));
        assert.deepEqual(calls, [{ python: "C:\\Python\\python.exe", filename: uri.fsPath }]);
        watcher.change(uri);
        await new Promise(resolve => setTimeout(resolve, 350));
        assert.equal(calls.length, 1);
        finishReload();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(calls.length, 2);
        watcher.change(uri);
        close();
        await new Promise(resolve => setTimeout(resolve, 350));
        assert.equal(calls.length, 2);
        assert.equal(watcher.disposed, true);
    } finally {
        reloadStep = undefined;
    }
});

test("a change during startup reloads after the initial model finishes loading", async () => {
    controllers.length = 0;
    watchers.length = 0;
    let finishStartup;
    startStep = () => new Promise(resolve => { finishStartup = resolve; });
    const provider = new StepEditorProvider({}, {}, {});
    let close;
    const panel = { webview: { postMessage: async () => true }, onDidDispose(callback) { close = callback; } };
    const token = { onCancellationRequested: () => ({ dispose() {} }) };
    const uri = { scheme: "file", fsPath: "C:\\part.step", toString: () => "file:part" };
    try {
        provider.resolveCustomEditor({ uri }, panel, token);
        await new Promise(resolve => setImmediate(resolve));
        watchers[0].change(uri);
        await new Promise(resolve => setTimeout(resolve, 350));
        assert.equal(controllers[0].reloads, undefined);
        finishStartup();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(controllers[0].reloads, 1);
    } finally {
        close();
        startStep = undefined;
    }
});

test("reload failures are reported and a later change retries", async () => {
    controllers.length = 0;
    watchers.length = 0;
    errors.length = 0;
    let attempts = 0;
    reloadStep = () => {
        if (++attempts === 1) throw new Error("invalid STEP");
    };
    const messages = [];
    const provider = new StepEditorProvider({}, {}, {});
    let close;
    const panel = {
        webview: { postMessage: async message => { messages.push(message); return true; } },
        onDidDispose(callback) { close = callback; }
    };
    const token = { onCancellationRequested: () => ({ dispose() {} }) };
    const uri = { scheme: "file", fsPath: "C:\\part.step", toString: () => "file:part" };
    try {
        provider.resolveCustomEditor({ uri }, panel, token);
        await new Promise(resolve => setImmediate(resolve));
        watchers[0].change(uri);
        await new Promise(resolve => setTimeout(resolve, 350));
        assert.match(errors[0], /invalid STEP/);
        assert.deepEqual(messages, [{ type: "stepUnavailable" }]);
        watchers[0].create(uri);
        await new Promise(resolve => setTimeout(resolve, 350));
        assert.equal(attempts, 2);
    } finally {
        close();
        reloadStep = undefined;
    }
});
