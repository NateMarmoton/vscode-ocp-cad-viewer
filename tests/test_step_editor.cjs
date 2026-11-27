const assert = require("node:assert/strict");
const Module = require("node:module");
const test = require("node:test");

let resolvePython;
const selectedPython = new Promise(resolve => { resolvePython = resolve; });
let opened;
class Controller {
    async startStep(_panel, python, filename) { opened = { python, filename }; }
    async dispose() {}
}

const originalLoad = Module._load;
Module._load = function (request, parent, ...rest) {
    if (parent?.filename.endsWith("\\out\\stepEditor.js") || parent?.filename.endsWith("/out/stepEditor.js")) {
        if (request === "vscode") return { workspace: { isTrusted: true } };
        if (request === "./controller") return { OCPCADController: Controller };
        if (request === "./utils") return { getPythonPathForResource: () => selectedPython };
        if (request === "./output") return {};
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
