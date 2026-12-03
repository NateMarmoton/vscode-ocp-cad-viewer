const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

let terminalOptions;
let sent;
let onClose;
let metadata = "false";
let metadataError;
let warningChoice;
let warningCount = 0;
let terminalCount = 0;
let uvVenv = false;
let pythonError;
let shownError;
const configDefaults = require("../package.json").contributes.configuration.properties;
const defaults = {
    installCommands: configDefaults["OcpCadViewer.advanced.installCommands"].default,
    quickstartCommands: configDefaults["OcpCadViewer.advanced.quickstartCommands"].default
};
let installCommands = structuredClone(defaults.installCommands);
const automationShell = { shellPath: "powershell.exe", shellArgs: ["-NoProfile"] };
const term = { show() {}, sendText(command) { sent = command; } };
const python = "C:\\Python with spaces\\python.exe";
const extensionRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ocp extension test "));
const backendFolder = path.join(extensionRoot, "resources", "backend");
const wheel = path.join(backendFolder, `ocp_vscode-${require("../package.json").version}-py3-none-any.whl`);
fs.mkdirSync(backendFolder, { recursive: true });
fs.writeFileSync(wheel, "test wheel path");
test.after(() => fs.rmSync(extensionRoot, { recursive: true, force: true }));
function fakeExecFile() {}
fakeExecFile[Symbol.for("nodejs.util.promisify.custom")] = async (executable, args) => {
    assert.equal(executable, python);
    assert.deepEqual(args.slice(0, 2), ["-I", "-c"]);
    if (metadataError) throw metadataError;
    return { stdout: metadata, stderr: "" };
};
const originalLoad = Module._load;
Module._load = function (request, parent, ...rest) {
    if (parent?.filename === path.resolve(__dirname, "..", "out", "libraryManager.js")) {
        if (request === "vscode") {
            return {
                TreeItem: class {},
                EventEmitter: class { event() {} },
                workspace: {
                    getConfiguration: () => ({
                        terminalDelay: 0,
                        shellCommandPrefix: "",
                        installCommands,
                        inspect: (setting) => ({ defaultValue: defaults[setting] })
                    })
                },
                window: {
                    showQuickPick: async () => "yes",
                    showWarningMessage: async () => { warningCount++; return warningChoice; },
                    showErrorMessage(message) { shownError = message; },
                    showInformationMessage() {},
                    createTerminal(options) { terminalCount++; terminalOptions = options; return term; },
                    onDidCloseTerminal(callback) {
                        onClose = callback;
                        return { dispose() {} };
                    }
                }
            };
        }
        if (request === "./utils") {
            return {
                getPythonPath: async () => {
                    if (pythonError) throw pythonError;
                    return python;
                },
                isUvVenv: async () => uvVenv
            };
        }
        if (request === "./system/shell") {
            return { getAutomationShellConfig: () => automationShell };
        }
        if (request === "./system/terminal") return {};
        if (request === "./output") return { info() {}, error() {} };
        if (request === "child_process") return { execFile: fakeExecFile };
    }
    return originalLoad.call(this, request, parent, ...rest);
};
const { installLib, LibraryManagerProvider } = require("../out/libraryManager");
Module._load = originalLoad;

test("an invalid selected interpreter prevents installation and reports the error", async () => {
    pythonError = new Error("interpreter unavailable");
    const before = terminalCount;
    try {
        await installLib({}, "build123d");
        assert.match(shownError, /interpreter unavailable/);
        assert.equal(terminalCount, before);
    } finally {
        pythonError = undefined;
    }
});

test("Windows installs use cmd syntax and react only to their own terminal", {
    skip: process.platform !== "win32"
}, async () => {
    const commands = [`"${python}" -m pip install build123d`];
    let refreshed = 0;
    let completed = 0;
    const manager = {
        installCommands: defaults.installCommands,
        getInstallLibCmds: async () => commands,
        refresh() { refreshed++; }
    };
    await installLib(manager, "build123d", [], "", () => { completed++; });
    assert.equal(terminalOptions.shellPath, process.env.COMSPEC || "cmd.exe");
    assert.deepEqual(terminalOptions.shellArgs, []);
    assert.equal(sent, `"${python}" -m pip install build123d && exit`);
    assert.deepEqual(commands, [`"${python}" -m pip install build123d`]);
    onClose({});
    assert.equal(completed, 0);
    onClose(term);
    assert.equal(refreshed, 1);
    assert.equal(completed, 1);
});

test("quickstart asks before replacing an editable backend", async () => {
    const manager = {
        getInstallLibCmds: async (_library, _cmds, selectedPython) => {
            assert.equal(selectedPython, python);
            return ["install"];
        },
        refresh() {}
    };
    const cmds = ["{pip-install} ocp_vscode~=4.3.0 build123d"];
    metadata = "true";
    warningCount = 0;
    terminalCount = 0;
    try {
        warningChoice = undefined;
        await installLib(manager, "", cmds);
        assert.equal(warningCount, 1);
        assert.equal(terminalCount, 0);
        warningChoice = "Continue";
        await installLib(manager, "", cmds);
        assert.equal(warningCount, 2);
        assert.equal(terminalCount, 1);
    } finally {
        metadata = "false";
        warningChoice = undefined;
    }
});

test("a non-editable backend does not require the replacement warning", async () => {
    metadata = "false";
    warningCount = 0;
    terminalCount = 0;
    await installLib(
        { getInstallLibCmds: async () => ["install"], refresh() {} },
        "", ["{pip-install} ocp_vscode~=4.3.0 build123d"]
    );
    assert.equal(warningCount, 0);
    assert.equal(terminalCount, 1);
});

test("an editable-install check failure prevents backend installation", async () => {
    const manager = { installCommands: defaults.installCommands, getBundledBackendPath: () => wheel, getInstallLibCmds: async () => ["install"], refresh() {} };
    metadataError = new Error("metadata unavailable");
    terminalCount = 0;
    try {
        await installLib(manager, "ocp_vscode");
        assert.equal(terminalCount, 0);
    } finally {
        metadataError = undefined;
    }
});

test("CadQuery's conda-unset wrapper handles a temporary path with spaces", {
    skip: process.platform !== "win32"
}, async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "ocp install test "));
    const previous = process.env.TEMP;
    try {
        process.env.TEMP = folder;
        const manager = new LibraryManagerProvider({});
        const commands = await manager.getInstallLibCmds("", [
            "{unset_conda} echo installation-wrapper-ran"
        ]);
        const batch = path.join(folder, "__inst_with_pip__.cmd");
        assert.deepEqual(commands, [`"${batch}"`]);
        await installLib({
            installCommands: defaults.installCommands,
            getInstallLibCmds: async () => commands,
            refresh() {}
        }, "cadquery");
        const result = spawnSync(terminalOptions.shellPath, ["/d", "/q"], {
            input: sent + "\r\n",
            encoding: "utf8",
            shell: false
        });
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /installation-wrapper-ran/);
    } finally {
        if (previous === undefined) delete process.env.TEMP;
        else process.env.TEMP = previous;
        fs.unlinkSync(path.join(folder, "__inst_with_pip__.cmd"));
        fs.rmdirSync(folder);
    }
});

test("custom install recipes use the configured PowerShell and preserve shell syntax", {
    skip: process.platform !== "win32"
}, async () => {
    installCommands = {
        ...structuredClone(defaults.installCommands),
        build123d: ["Write-Output 'custom-shell-ran'", "Write-Output 'second-command-ran'"]
    };
    try {
        const manager = new LibraryManagerProvider({});
        await installLib(manager, "build123d");
        assert.deepEqual(terminalOptions, { name: "Library Installations", ...automationShell });
        const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", sent], {
            encoding: "utf8"
        });
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /custom-shell-ran/);
        assert.match(result.stdout, /second-command-ran/);
        await installLib(manager, "ocp_tessellate");
        assert.equal(terminalOptions.shellPath, process.env.COMSPEC || "cmd.exe");
    } finally {
        installCommands = structuredClone(defaults.installCommands);
    }
});

test("custom recipes preserve a configured cmd profile and its arguments", {
    skip: process.platform !== "win32"
}, async () => {
    const savedPath = automationShell.shellPath;
    const savedArgs = automationShell.shellArgs;
    automationShell.shellPath = process.env.COMSPEC || "cmd.exe";
    automationShell.shellArgs = ["/q"];
    try {
        const manager = new LibraryManagerProvider({});
        await installLib(manager, "", ["echo custom-cmd-ran"]);
        assert.deepEqual(terminalOptions, { name: "Library Installations", ...automationShell });
        const result = spawnSync(automationShell.shellPath, ["/d", "/q"], {
            input: sent + "\r\n",
            encoding: "utf8"
        });
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /custom-cmd-ran/);
    } finally {
        automationShell.shellPath = savedPath;
        automationShell.shellArgs = savedArgs;
    }
});

test("PowerShell placeholders invoke Python and preserve explicit call operators", {
    skip: process.platform !== "win32"
}, async () => {
    const manager = new LibraryManagerProvider({});
    const commands = await manager.getInstallLibCmds("", [
        "{pip-install} example", "{python} -m example", "& {python} -m other"
    ], python, true);
    assert.deepEqual(commands, [
        `& "${python}" -m pip install example`,
        `& "${python}" -m example`,
        `& "${python}" -m other`
    ]);
});

test("a failing PowerShell recipe does not run later commands", {
    skip: process.platform !== "win32"
}, async () => {
    const manager = new LibraryManagerProvider({});
    await installLib(manager, "", [
        '& $env:ComSpec /d /c "exit 7"', "Write-Output 'must-not-run'"
    ]);
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", sent], {
        encoding: "utf8"
    });
    assert.doesNotMatch(result.stdout, /must-not-run/);
});

test("custom Quickstart recipes use the configured shell; defaults use cmd", {
    skip: process.platform !== "win32"
}, async () => {
    const manager = new LibraryManagerProvider({}, { fsPath: extensionRoot });
    await installLib(manager, "", ["Write-Output 'custom-quickstart'"], "", () => {}, "build123d");
    assert.deepEqual(terminalOptions, { name: "Library Installations", ...automationShell });
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", sent], {
        encoding: "utf8"
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /custom-quickstart/);
    await installLib(manager, "", defaults.quickstartCommands.build123d, "", () => {}, "build123d");
    assert.equal(terminalOptions.shellPath, process.env.COMSPEC || "cmd.exe");
    assert.ok(sent.includes(`"${wheel}"`));
    assert.ok(sent.includes("--force-reinstall --no-deps"));
    assert.doesNotMatch(sent, /ocp_vscode~=/);
});

test("built-in backend installation uses its bundled wheel and preserves dependency resolution", async () => {
    const manager = new LibraryManagerProvider({}, { fsPath: extensionRoot });
    await installLib(manager, "ocp_vscode");
    assert.ok(sent.replace(/\s+/g, " ").includes(`-m pip install --upgrade "${wheel}"`));
    assert.ok(sent.includes(`-m pip install --force-reinstall --no-deps "${wheel}"`));
    assert.doesNotMatch(sent, /ocp_vscode~=/);
    assert.deepEqual(manager.installCommands, defaults.installCommands);
});

test("a missing bundled wheel prevents built-in installation explicitly", async () => {
    const manager = new LibraryManagerProvider({}, { fsPath: path.join(extensionRoot, "missing") });
    terminalCount = 0;
    await installLib(manager, "ocp_vscode");
    assert.equal(terminalCount, 0);
    assert.throws(() => manager.getBundledBackendPath(), /bundled Python backend is missing/);
});

test("custom backend recipes are not rewritten to use the bundled wheel", async () => {
    const manager = new LibraryManagerProvider({});
    const commands = ["{pip-install} --upgrade ocp_vscode~=4.3.0"];
    await installLib(manager, "", commands);
    assert.ok(sent.includes("ocp_vscode~=4.3.0"));
    assert.ok(!sent.includes(wheel));
});

test("bundled Quickstart recipes preserve CAD dependencies and use uv for both install steps", async () => {
    const manager = new LibraryManagerProvider({}, { fsPath: extensionRoot });
    const savedTemp = process.env.TEMP;
    try {
        uvVenv = true;
        process.env.TEMP = extensionRoot;
        for (const library of ["build123d", "cadquery"]) {
            const commands = await manager.getInstallLibCmds(
                "", defaults.quickstartCommands[library], python, false, false, wheel
            );
            const first = library === "cadquery" && process.platform === "win32"
                ? fs.readFileSync(path.join(extensionRoot, "__inst_with_pip__.cmd"), "utf8")
                : commands[0];
            assert.ok(first.includes(`uv pip install -p "${python}"`));
            assert.ok(first.includes(`"${wheel}"`));
            assert.ok(first.includes(library === "cadquery" ? "cadquery" : "git+https://github.com/gumyr/build123d"));
            assert.doesNotMatch(first, /ocp_vscode~=/);
            assert.ok(commands[1].replace(/\s+/g, " ").includes(
                `uv pip install -p "${python}" --force-reinstall --no-deps "${wheel}"`
            ));
        }
    } finally {
        uvVenv = false;
        if (savedTemp === undefined) delete process.env.TEMP;
        else process.env.TEMP = savedTemp;
    }
});

test("viewer dependency installation uses the bundled backend and includes the OCCT provider", async () => {
    const manager = new LibraryManagerProvider({}, { fsPath: extensionRoot });
    await installLib(manager, "", defaults.quickstartCommands.viewer, "", () => null, "viewer");
    assert.ok(sent.includes(`"${wheel}"`));
    assert.match(sent, /cadquery-ocp/);
    assert.doesNotMatch(sent, /ocp_vscode~=/);
    assert.ok(sent.includes("--force-reinstall --no-deps"));
    assert.ok(sent.includes(`"${python}" -m pip install`));
});

test("custom PowerShell recipes can invoke the conda-unset batch wrapper", {
    skip: process.platform !== "win32"
}, async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "ocp install test "));
    const previous = process.env.TEMP;
    installCommands = {
        ...structuredClone(defaults.installCommands),
        cadquery: ["{unset_conda} if defined CONDA_PREFIX (echo conda-still-set) else (echo custom-wrapper-ran)"]
    };
    try {
        process.env.TEMP = folder;
        const manager = new LibraryManagerProvider({});
        await installLib(manager, "cadquery");
        assert.deepEqual(terminalOptions, { name: "Library Installations", ...automationShell });
        const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", sent], {
            encoding: "utf8",
            env: { ...process.env, CONDA_PREFIX: "original" }
        });

        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /^custom-wrapper-ran\r?$/m);
        assert.doesNotMatch(result.stdout, /^conda-still-set\r?$/m);
    } finally {
        if (previous === undefined) delete process.env.TEMP;
        else process.env.TEMP = previous;
        installCommands = structuredClone(defaults.installCommands);
        fs.unlinkSync(path.join(folder, "__inst_with_pip__.cmd"));
        fs.rmdirSync(folder);
    }
});

test("custom Git Bash recipes can invoke the conda-unset batch wrapper", {
    skip: process.platform !== "win32" || !fs.existsSync("C:\\Program Files\\Git\\bin\\bash.exe")
}, async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "ocp install test's "));
    const previous = process.env.TEMP;
    const savedPath = automationShell.shellPath;
    const savedArgs = automationShell.shellArgs;
    automationShell.shellPath = "C:\\Program Files\\Git\\bin\\bash.exe";
    automationShell.shellArgs = [];
    installCommands = {
        ...structuredClone(defaults.installCommands),
        cadquery: ["{unset_conda} if defined CONDA_PREFIX (echo conda-still-set) else (echo bash-wrapper-ran)"]
    };
    try {
        process.env.TEMP = folder;
        const manager = new LibraryManagerProvider({});
        await installLib(manager, "cadquery");
        const result = spawnSync(automationShell.shellPath, ["-c", sent], {
            encoding: "utf8",
            env: { ...process.env, CONDA_PREFIX: "original" }
        });
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /^bash-wrapper-ran\r?$/m);
        assert.doesNotMatch(result.stdout, /^conda-still-set\r?$/m);
    } finally {
        if (previous === undefined) delete process.env.TEMP;
        else process.env.TEMP = previous;
        automationShell.shellPath = savedPath;
        automationShell.shellArgs = savedArgs;
        installCommands = structuredClone(defaults.installCommands);
        fs.unlinkSync(path.join(folder, "__inst_with_pip__.cmd"));
        fs.rmdirSync(folder);
    }
});
