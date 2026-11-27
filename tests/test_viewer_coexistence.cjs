const assert = require("node:assert/strict");
const Module = require("node:module");
const test = require("node:test");

function panel() {
    let disposed = false;
    const callbacks = [];
    return {
        webview: { html: "", onDidReceiveMessage() {} },
        onDidDispose(callback) { callbacks.push(callback); },
        reveal() {},
        dispose() {
            if (disposed) return;
            disposed = true;
            callbacks.forEach(callback => callback());
        },
        get disposed() { return disposed; }
    };
}
const singletonPanel = panel();
const vscode = {
    window: {
        tabGroups: { all: [] },
        createWebviewPanel: () => singletonPanel
    }
};
const originalLoad = Module._load;
Module._load = function (request, parent, ...rest) {
    if (/[\\/]out[\\/]viewer\.js$/.test(parent?.filename || "")) {
        if (request === "vscode") return vscode;
        if (request === "./output") return { debug() {} };
    }
    return originalLoad.call(this, request, parent, ...rest);
};
const { OCPCADViewer } = require("../out/viewer");
Module._load = originalLoad;

test("STEP panel lifecycle leaves the Python singleton viewer running", async () => {
    const normalController = { disposals: 0, async dispose() { this.disposals++; } };
    const stepController = { disposals: 0, async dispose() { this.disposals++; } };
    const stepPanel = panel();
    try {
        await OCPCADViewer.createOrShow({}, normalController, 1);
        const normal = OCPCADViewer.currentPanel;
        const step = OCPCADViewer.attach(stepPanel, stepController);
        assert.equal(OCPCADViewer.currentPanel, normal);
        assert.equal(OCPCADViewer.controller, normalController);

        await step.dispose();
        assert.equal(stepPanel.disposed, true);
        assert.equal(singletonPanel.disposed, false);
        assert.equal(normalController.disposals, 0);
        assert.equal(OCPCADViewer.currentPanel, normal);
        assert.equal(OCPCADViewer.controller, normalController);
    } finally {
        await OCPCADViewer.currentPanel?.dispose();
    }
});
