const assert = require("node:assert/strict");
const Module = require("node:module");
const test = require("node:test");

let resolvePython;
const selectedPython = new Promise(resolve => { resolvePython = resolve; });
let opened;
let startupError;
const controllers = [];
class Controller {
    constructor() {
        this.updates = 0;
        controllers.push(this);
    }
    async startStep(_panel, python, filename) {
        if (startupError) throw startupError;
        opened = { python, filename };
    }
    async pushSettings() { this.updates++; }
    async dispose() { this.disposed = true; }
}

const originalLoad = Module._load;
Module._load = function (request, parent, ...rest) {
    if (parent?.filename.endsWith("\\out\\stepEditor.js") || parent?.filename.endsWith("/out/stepEditor.js")) {
        if (request === "vscode") return {
            workspace: { isTrusted: true },
            window: { showErrorMessage: async () => undefined }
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
