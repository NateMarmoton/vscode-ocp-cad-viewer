const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const fs = require("node:fs");
const test = require("node:test");

let override = "";
let workspaceStateData = {};
let selected;
let environmentsInstalled = false;
let environmentSelection;
const projectRequests = [];
const updates = [];
const commands = new Map();
const errors = [];
const workspaceConfig = {
    get: (_name, fallback) => fallback,
    async update(name, value, target) {
        updates.push({ name, value, target });
    }
};
const workspaceState = {
    get: (key, fallback) => workspaceStateData[key] ?? fallback,
    async update(key, value) {
        if (value === undefined) {
            delete workspaceStateData[key];
        } else {
            workspaceStateData[key] = value;
        }
    }
};
class EventEmitter {
    event() {}
    fire() {}
    dispose() {}
}
class TreeItem {
    constructor(label) { this.label = label; }
}
class TabInputCustom {
    constructor(uri) { this.uri = uri; }
}
class TabInputText {
    constructor(uri) { this.uri = uri; }
}
const activeTabGroup = { activeTab: undefined };
let messages = [];
let receive;
const webview = {
    cspSource: "vscode-resource:",
    asWebviewUri: () => "vscode-resource:manager.js",
    onDidReceiveMessage(callback) { receive = callback; },
    async postMessage(message) { messages.push(message); return true; }
};
const statusManager = {
    installed: false, running: false, port: "", version: "4.3.0", libraries: [],
    onDidChangeTreeData: () => ({ dispose() {} })
};
function register(resetState = true) {
    if (resetState) {
        workspaceStateData = {};  // Reset state for each test unless specified
    }
    const provider = registerStepPython(
        { extensionUri: {}, subscriptions: [], workspaceState }, statusManager,
        async () => { refreshes++; }
    );
    provider.resolveWebviewView({ webview, onDidDispose() {} });
    return provider;
}
async function state(provider) {
    messages = [];
    provider.refresh();
    for (let i = 0; i < 50 && !messages.length; i++) {
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(messages.length, "viewer manager should receive state");
    return messages.at(-1);
}
const vscode = {
    EventEmitter, TreeItem, TabInputCustom, TabInputText, ThemeIcon: class {},
    Uri: { joinPath: () => ({}) },
    ConfigurationTarget: { Global: 1, Workspace: 1 },
    extensions: { getExtension: () => environmentsInstalled ? {
        isActive: true,
        exports: {
            onDidChangeEnvironment: () => ({ dispose() {} }),
            getEnvironment: async resource => {
                projectRequests.push(resource);
                return environmentSelection;
            }
        }
    } : undefined },
    workspace: {
        workspaceFolders: [],
        getConfiguration: () => workspaceConfig,
        getWorkspaceFolder: resource => vscode.workspace.workspaceFolders.find(folder => folder.uri === resource),
        onDidChangeConfiguration: () => ({ dispose() {} })
    },
    window: {
        tabGroups: {
            activeTabGroup,
            onDidChangeTabs: () => ({ dispose() {} }),
            onDidChangeTabGroups: () => ({ dispose() {} })
        },
        registerWebviewViewProvider: () => ({ dispose() {} }),
        onDidChangeActiveTextEditor: () => ({ dispose() {} }),
        showOpenDialog: async () => selected,
        showInformationMessage: async () => undefined,
        showErrorMessage: async message => { errors.push(message); }
    },
    commands: {
        registerCommand(name, callback) {
            commands.set(name, callback);
            return { dispose() {} };
        }
    }
};
const pythonApi = {
    environments: {
        getActiveEnvironmentPath(resource) {
            projectRequests.push(resource);
            return resource?.python;
        },
        async resolveEnvironment(python) {
            return python ? { executable: { uri: { fsPath: python } } } : undefined;
        }
    }
};
let refreshes = 0;
const originalLoad = Module._load;
Module._load = function (request, parent, ...rest) {
    if (/[\\/]out[\\/](stepPython|utils)\.js$/.test(parent?.filename || "")) {
        if (request === "vscode") return vscode;
        if (request === "@vscode/python-extension") return { PythonExtension: { api: async () => pythonApi } };
        if (request === "./output") return { info() {}, debug() {}, error() {} };
    }
    return originalLoad.call(this, request, parent, ...rest);
};
const { registerStepPython } = require("../out/stepPython");
const { getPythonPath, getPythonPathForResource, getPythonOverride } = require("../out/utils");
test.after(() => { Module._load = originalLoad; });

test("specified interpreter is shared by the extension and reset restores folder defaults", async () => {
    const first = { scheme: "file", fsPath: "C:\\first", name: "first", python: "C:\\first\\python\\first-python.exe", uri: { fsPath: "C:\\first" } };
    const second = { scheme: "file", fsPath: "C:\\second", name: "second", python: "C:\\second\\python\\second-python.exe", uri: { fsPath: "C:\\second" } };
    vscode.workspace.workspaceFolders = [{ uri: first, name: "first" }, { uri: second, name: "second" }];
    projectRequests.length = 0;
    updates.length = 0;
    const provider = register();
    activeTabGroup.activeTab = { input: new TabInputCustom(first) };
    assert.match(webview.html, /Specify Python Interpreter/);
    assert.match(webview.html, /Use Default Project Interpreter/);
    assert.equal((await state(provider)).python, "C:\\first\\python\\first-python.exe");
    // Use a path that's similar to the workspace but beyond it (like a parent directory path)
    // This tests that getVariableForm handles paths outside workspace folders
    selected = [{ fsPath: process.execPath }];
    await commands.get("ocpCadViewer.selectPython")();
    // Since process.execPath is not within first.fsPath, it stays as absolute path
    assert.equal(workspaceStateData["OcpCadViewer.stepPythonPath"], process.execPath);
    assert.equal(await getPythonPath(), process.execPath);
    assert.equal(await getPythonPathForResource(second), process.execPath);
    let displayed = await state(provider);
    assert.equal(displayed.python, process.execPath);
    assert.match(displayed.mode, /workspace state/);
    await commands.get("ocpCadViewer.resetPython")();
    assert.equal(workspaceStateData["OcpCadViewer.stepPythonPath"], undefined);
    assert.equal(await getPythonPathForResource(second), "C:\\second\\python\\second-python.exe");
    activeTabGroup.activeTab = { input: new TabInputText(second) };
    assert.equal(await getPythonPath(), "C:\\second\\python\\second-python.exe");
    assert.equal((await state(provider)).python, "C:\\second\\python\\second-python.exe");
    activeTabGroup.activeTab = { input: {} };
    assert.equal(await getPythonPath(), "C:\\second\\python\\second-python.exe");
    assert.ok(projectRequests.includes(first) && projectRequests.includes(second));
    vscode.workspace.workspaceFolders = [];
});

test("workspace settings override takes precedence over project selection", async () => {
    const first = { scheme: "file", fsPath: "C:\\first", python: "C:\\first\\python\\first-python.exe" };
    const second = { scheme: "file", fsPath: "C:\\second", python: "C:\\second\\python\\second-python.exe" };
    vscode.workspace.workspaceFolders = [{ uri: first }, { uri: second }];
    activeTabGroup.activeTab = { input: {} };
    workspaceStateData["OcpCadViewer.stepPythonPath"] = process.execPath;  // Use existing path
    updates.length = 0;
    const before = refreshes;
    register(false);  // Don't reset state
    assert.equal((await getPythonOverride()).source, "workspaceState");
    assert.equal(await getPythonPath(), process.execPath);
    assert.equal(await getPythonPathForResource(second), process.execPath);
    workspaceStateData = {};
    vscode.workspace.workspaceFolders = [];
});

test("invalid overrides fail explicitly without falling back to project Python", async () => {
    const before = projectRequests.length;
    workspaceStateData["OcpCadViewer.stepPythonPath"] = path.join(path.dirname(process.execPath), "missing-ocp-python-executable");
    await assert.rejects(getPythonPathForResource({ python: "project" }), /Cannot access OCP Python interpreter/);
    await assert.rejects(getPythonPath(), /Cannot access OCP Python interpreter/);
    const provider = register(false);  // Don't reset state
    const item = await state(provider);
    assert.equal(item.python, workspaceStateData["OcpCadViewer.stepPythonPath"]);
    assert.match(item.mode, /Cannot access OCP Python interpreter/);
    assert.equal(projectRequests.length, before);
    workspaceStateData["OcpCadViewer.stepPythonPath"] = "relative-python";
    await assert.rejects(getPythonPath(), /must be absolute/);
    workspaceStateData = {};
});

test("cancelling or selecting an invalid executable does not change the setting", async () => {
    register();
    const before = updates.length;
    selected = undefined;
    await commands.get("ocpCadViewer.selectPython")();
    selected = [{ fsPath: path.dirname(process.execPath) }];
    await commands.get("ocpCadViewer.selectPython")();
    assert.equal(updates.length, before);
    assert.match(errors.at(-1), /not a file/);
});

test("default resolution uses the workspace folder when an external file is active", async () => {
    const folder = { scheme: "file", fsPath: "C:\\project", python: "project-python" };
    const external = { scheme: "file", fsPath: "C:\\other\\model.step" };
    vscode.workspace.workspaceFolders = [{ uri: folder }];
    activeTabGroup.activeTab = { input: new TabInputCustom(external) };
    try {
        assert.equal(await getPythonPath(), "project-python");
        assert.equal(await getPythonPathForResource(external), "project-python");
        assert.equal(projectRequests.at(-1), folder);
    } finally {
        vscode.workspace.workspaceFolders = [];
    }
});

test("missing and ambiguous project selections never fall back to global Python", async () => {
    const first = { scheme: "file", fsPath: "C:\\one" };
    const second = { scheme: "file", fsPath: "C:\\two" };
    vscode.workspace.workspaceFolders = [{ uri: first }];
    activeTabGroup.activeTab = { input: {} };
    await assert.rejects(getPythonPath(), /Select a valid project Python interpreter/);
    vscode.workspace.workspaceFolders.push({ uri: second });
    await assert.rejects(getPythonPath(), /Open a file in a project folder/);
    vscode.workspace.workspaceFolders = [];
});

test("Viewer Manager only executes its supported actions", async () => {
    const calls = [];
    vscode.commands.executeCommand = async (...args) => { calls.push(args); };
    register();
    await receive({ command: "quickstartBuild123d" });
    await receive({ command: "installDependencies" });
    await receive({ command: "toString" });
    assert.deepEqual(calls, [
        ["ocpCadViewer.quickstart", "build123d"],
        ["ocpCadViewer.installDependencies"]
    ]);
});

test("workspace settings override takes precedence over Python Environments", async () => {
    const folder = { scheme: "file", fsPath: "C:\\project", python: "global-python" };
    vscode.workspace.workspaceFolders = [{ uri: folder }];
    activeTabGroup.activeTab = { input: {} };
    workspaceStateData["OcpCadViewer.stepPythonPath"] = process.execPath;
    environmentsInstalled = true;
    const originalEnv = { displayName: ".venv", execInfo: { run: { executable: "project-venv" } } };
    environmentSelection = originalEnv;
    try {
        assert.equal(await getPythonPath(), process.execPath);
        environmentSelection = { displayName: ".venv-ocp", execInfo: { run: { executable: "project-ocp" } } };
        assert.equal(await getPythonPathForResource(folder), process.execPath);
        workspaceStateData = {};
        environmentSelection = originalEnv;
        assert.equal(await getPythonPath(), "project-venv");
        environmentSelection = undefined;
        await assert.rejects(getPythonPath(), /No Python environment is selected/);
        environmentSelection = { displayName: "broken", error: "missing executable" };
        await assert.rejects(getPythonPath(), /missing executable/);
        environmentSelection = { displayName: "custom", execInfo: { run: { executable: "python", args: ["-I"] } } };
        await assert.rejects(getPythonPath(), /requires interpreter arguments/);
    } finally {
        environmentsInstalled = false;
        environmentSelection = undefined;
        workspaceStateData = {};
        vscode.workspace.workspaceFolders = [];
    }
});
