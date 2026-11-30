const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const test = require("node:test");

let override = "";
let selected;
let environmentsInstalled = false;
let environmentSelection;
const projectRequests = [];
const updates = [];
const commands = new Map();
const errors = [];
const workspaceConfig = {
    get: (_name, fallback) => override || fallback,
    async update(name, value, target) {
        updates.push({ name, value, target });
        if (target === 1) {
            override = value ?? "";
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
function register() {
    const provider = registerStepPython(
        { extensionUri: {}, subscriptions: [] }, statusManager,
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
    const first = { scheme: "file", fsPath: "first", name: "first", python: "first-python", uri: { fsPath: "first" } };
    const second = { scheme: "file", fsPath: "second", name: "second", python: "second-python", uri: { fsPath: "second" } };
    vscode.workspace.workspaceFolders = [{ uri: first, name: "first" }, { uri: second, name: "second" }];
    projectRequests.length = 0;
    updates.length = 0;
    const provider = register();
    activeTabGroup.activeTab = { input: new TabInputCustom(first) };
    assert.match(webview.html, /Specify Python Interpreter/);
    assert.match(webview.html, /Use Default Project Interpreter/);
    assert.equal((await state(provider)).python, "first-python");
    selected = [{ fsPath: process.execPath }];
    await commands.get("ocpCadViewer.selectPython")();
    const update = updates.at(-1);
    assert.equal(update.name, "stepPythonPath");
    assert.equal(update.target, 1);
    assert.equal(await getPythonPath(), process.execPath);
    assert.equal(await getPythonPathForResource(second), process.execPath);
    let displayed = await state(provider);
    assert.equal(displayed.python, process.execPath);
    assert.match(displayed.mode, /\.code-workspace/);
    await commands.get("ocpCadViewer.resetPython")();
    assert.equal(updates.at(-1).value, "");
    assert.equal(await getPythonPathForResource(second), "second-python");
    activeTabGroup.activeTab = { input: new TabInputText(second) };
    assert.equal(await getPythonPath(), "second-python");
    assert.equal((await state(provider)).python, "second-python");
    activeTabGroup.activeTab = { input: {} };
    assert.equal(await getPythonPath(), "second-python");
    assert.ok(projectRequests.includes(first) && projectRequests.includes(second));
    override = "";
    vscode.workspace.workspaceFolders = [];
});

test("workspace settings override takes precedence over project selection", async () => {
    const first = { scheme: "file", fsPath: "first", python: "first-python" };
    const second = { scheme: "file", fsPath: "second", python: "second-python" };
    vscode.workspace.workspaceFolders = [{ uri: first }, { uri: second }];
    activeTabGroup.activeTab = { input: {} };
    override = process.execPath;
    updates.length = 0;
    const before = refreshes;
    register();
    assert.equal((await getPythonOverride()).source, "workspace");
    assert.equal(await getPythonPath(), process.execPath);
    assert.equal(await getPythonPathForResource(second), process.execPath);
    override = "";
    vscode.workspace.workspaceFolders = [];
});

test("invalid overrides fail explicitly without falling back to project Python", async () => {
    const before = projectRequests.length;
    override = path.join(path.dirname(process.execPath), "missing-ocp-python-executable");
    await assert.rejects(getPythonPathForResource({ python: "project" }), /Cannot access OCP Python interpreter/);
    await assert.rejects(getPythonPath(), /Cannot access OCP Python interpreter/);
    const provider = register();
    const item = await state(provider);
    assert.equal(item.python, override);
    assert.match(item.mode, /Cannot access OCP Python interpreter/);
    assert.equal(projectRequests.length, before);
    override = "relative-python";
    await assert.rejects(getPythonPath(), /must be absolute/);
    override = "";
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
    override = process.execPath;
    environmentsInstalled = true;
    const originalEnv = { displayName: ".venv", execInfo: { run: { executable: "project-venv" } } };
    environmentSelection = originalEnv;
    try {
        assert.equal(await getPythonPath(), process.execPath);
        environmentSelection = { displayName: ".venv-ocp", execInfo: { run: { executable: "project-ocp" } } };
        assert.equal(await getPythonPathForResource(folder), process.execPath);
        override = "";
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
        override = "";
        vscode.workspace.workspaceFolders = [];
    }
});
