const assert = require("node:assert/strict");
const Module = require("node:module");
const test = require("node:test");

const selections = [];
const starts = [];
const errors = [];
let notifyStart;
const environments = new Map([
    ["first", "C:\\Python first\\python.exe"],
    ["second", "C:\\Python second\\python.exe"]
]);
let override = "";
const vscode = {
    extensions: { getExtension: () => undefined },
    Uri: { file: fsPath => ({ fsPath }) },
    RelativePattern: class {},
    workspace: {
        isTrusted: true,
        createFileSystemWatcher: () => ({ onDidChange() {}, onDidCreate() {}, dispose() {} }),
        getConfiguration: () => ({ get: (_name, fallback) => override || fallback }),
        getWorkspaceFolder: resource => ({ uri: resource })
    },
    window: { showErrorMessage: async message => { errors.push(message); } }
};
const pythonApi = {
    environments: {
        getActiveEnvironmentPath(resource) {
            selections.push(resource);
            return resource.root;
        },
        async resolveEnvironment(name) {
            const executable = environments.get(name);
            return executable ? { path: executable, executable: { uri: { fsPath: executable } } } : undefined;
        }
    }
};
class Controller {
    async startStep(_panel, python, filename) {
        starts.push({ python, filename });
        notifyStart?.();
    }
    async dispose() {}
}

const originalLoad = Module._load;
Module._load = function (request, parent, ...rest) {
    if (/[\\/]out[\\/](stepEditor|stepPython|utils)\.js$/.test(parent?.filename || "")) {
        if (request === "vscode") return vscode;
        if (request === "@vscode/python-extension") return { PythonExtension: { api: async () => pythonApi } };
        if (request === "./controller") return { OCPCADController: Controller };
        if (request === "./output") return { info() {}, debug() {}, error() {} };
    }
    return originalLoad.call(this, request, parent, ...rest);
};
const { StepEditorProvider } = require("../out/stepEditor");
Module._load = originalLoad;

test("STEP documents use the interpreter selected for their own workspace folder", async () => {
    const provider = new StepEditorProvider({}, {}, {});
    const first = { scheme: "file", fsPath: "C:\\first folder\\part.step", root: "first" };
    const second = { scheme: "file", fsPath: "C:\\second folder\\part.stp", root: "second" };
    const token = { onCancellationRequested: () => ({ dispose() {} }) };
    for (const uri of [first, second]) {
        provider.resolveCustomEditor({ uri }, { webview: {}, onDidDispose() {} }, token);
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(selections, [first, second]);
    assert.deepEqual(starts, [
        { python: environments.get("first"), filename: first.fsPath },
        { python: environments.get("second"), filename: second.fsPath }
    ]);
});

test("a STEP document without a selected interpreter fails rather than using another folder", async () => {
    starts.length = 0;
    const provider = new StepEditorProvider({}, {}, {});
    const panel = { webview: {}, onDidDispose() {} };
    const token = { onCancellationRequested: () => ({ dispose() {} }) };
    const uri = { scheme: "file", fsPath: "C:\\third\\part.step", root: "missing" };
    provider.resolveCustomEditor({ uri }, panel, token);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(starts.length, 0);
    assert.match(panel.webview.html, /Select a valid project Python interpreter/);
    assert.match(errors.at(-1), /Select a valid project Python interpreter/);
});

test("the STEP editor uses the override without changing project selections", { timeout: 5000 }, async () => {
    starts.length = 0;
    selections.length = 0;
    override = process.execPath;
    const provider = new StepEditorProvider({}, {}, {});
    const token = { onCancellationRequested: () => ({ dispose() {} }) };
    const uri = { scheme: "file", fsPath: "C:\\first\\part.step", root: "first" };
    const started = new Promise(resolve => { notifyStart = resolve; });
    try {
        provider.resolveCustomEditor({ uri }, { webview: {}, onDidDispose() {} }, token);
        await started;
        assert.deepEqual(starts, [{ python: override, filename: uri.fsPath }]);
        assert.deepEqual(selections, []);
    } finally {
        notifyStart = undefined;
        override = "";
    }
});
