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
const term = { show() {}, sendText(command) { sent = command; } };
const python = "C:\\Python with spaces\\python.exe";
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
                        installCommands: {}
                    })
                },
                window: {
                    showQuickPick: async () => "yes",
                    createTerminal(options) { terminalOptions = options; return term; },
                    onDidCloseTerminal(callback) {
                        onClose = callback;
                        return { dispose() {} };
                    }
                }
            };
        }
        if (request === "./utils") {
            return { getPythonPath: async () => python, isUvVenv: async () => false };
        }
        if (request === "./system/shell") {
            return { getAutomationShellConfig: () => ({ shellPath: "powershell.exe" }) };
        }
        if (request === "./system/terminal") return {};
        if (request === "./output") return { info() {} };
    }
    return originalLoad.call(this, request, parent, ...rest);
};
const { installLib, LibraryManagerProvider } = require("../out/libraryManager");
Module._load = originalLoad;

test("Windows installs use cmd syntax and react only to their own terminal", {
    skip: process.platform !== "win32"
}, async () => {
    const commands = [`"${python}" -m pip install build123d`];
    let refreshed = 0;
    let completed = 0;
    const manager = {
        getInstallLibCmds: async () => commands,
        refresh() { refreshed++; }
    };
    await installLib(manager, "", [], "", () => { completed++; });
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
            getInstallLibCmds: async () => commands,
            refresh() {}
        });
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
