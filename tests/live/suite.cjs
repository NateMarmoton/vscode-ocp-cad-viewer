const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");
const vscode = require("vscode");

const execFileAsync = promisify(execFile);
const root = process.env.OCP_TEST_ROOT;
const python = process.env.OCP_TEST_PYTHON;
const secondPython = process.env.OCP_TEST_PYTHON_2;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const canonical = filename => process.platform === "win32"
    ? path.resolve(filename).toLowerCase()
    : path.resolve(filename);

async function until(predicate, description, timeout = 90000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        const result = predicate();
        if (result) return result;
        await sleep(100);
    }
    throw new Error(`Timed out waiting for ${description}.`);
}

function loadedModule(suffix) {
    const module = Object.values(require.cache).find(entry => entry.filename.toLowerCase().endsWith(suffix));
    if (!module) throw new Error(`Extension module is not loaded: ${suffix}`);
    return module.exports;
}

function leaves(group) {
    if (Array.isArray(group.parts)) return group.parts.flatMap(leaves);
    return [group.id];
}

exports.run = async function () {
    await vscode.extensions.getExtension("bernhard-42.ocp-cad-viewer").activate();
    const { PythonExtension } = require(path.join(vscode.extensions.getExtension("bernhard-42.ocp-cad-viewer").extensionPath, "node_modules", "@vscode", "python-extension"));
    const pythonApi = await PythonExtension.api();
    const first = vscode.Uri.file(path.join(root, "first folder"));
    const second = vscode.Uri.file(path.join(root, "second folder"));
    await pythonApi.environments.updateActiveEnvironmentPath(python, first);
    await pythonApi.environments.updateActiveEnvironmentPath(secondPython, second);

    const { OCPCADController } = loadedModule(`${path.sep}out${path.sep}controller.js`);
    const { OCPCADViewer } = loadedModule(`${path.sep}out${path.sep}viewer.js`);
    const startStep = OCPCADController.prototype.startStep;
    const startServer = OCPCADController.prototype.startCommandServer;
    const controllers = new Map();
    const messages = new WeakMap();
    OCPCADController.prototype.startStep = async function (panel, selectedPython, filename) {
        controllers.set(canonical(filename), { controller: this, selectedPython });
        return startStep.call(this, panel, selectedPython, filename);
    };
    OCPCADController.prototype.startCommandServer = async function () {
        const started = await startServer.call(this);
        if (started) {
            const incoming = [];
            messages.set(this, incoming);
            this.wss.on("connection", socket => {
                socket.on("message", data => {
                    const raw = data.toString();
                    if (["B", "D", "R"].includes(raw[0])) {
                        incoming.push({ type: raw[0], data: JSON.parse(raw.slice(2)) });
                    }
                });
            });
        }
        return started;
    };

    try {
        const document = await vscode.workspace.openTextDocument(path.join(first.fsPath, "script.py"));
        await vscode.window.showTextDocument(document);
        await vscode.commands.executeCommand("ocpCadViewer.openViewer");
        const regular = await until(() => OCPCADViewer.controller?.isStarted() && OCPCADViewer.controller, "Python viewer");
        await until(() => regular.pythonListener, "Python viewer measurement backend");
        const singleton = OCPCADViewer.currentPanel;
        const statePath = path.join(os.homedir(), ".ocpvscode");
        await until(() => fs.existsSync(statePath) && JSON.parse(fs.readFileSync(statePath, "utf8")).services[regular.port] !== undefined, "Python viewer discovery state");

        const paths = [path.join(first.fsPath, "assembly.step"), path.join(second.fsPath, "assembly.stp")];
        for (const [index, filename] of paths.entries()) {
            await vscode.commands.executeCommand("vscode.openWith", vscode.Uri.file(filename), "ocpCadViewer.stepEditor", { preview: false });
            const entry = await until(() => controllers.get(canonical(filename)), `STEP controller for ${filename}`);
            assert.equal(canonical(entry.selectedPython), canonical(index === 0 ? python : secondPython));
            const controller = entry.controller;
            await until(() => {
                if (controller.sessionError || controller.measurementError) {
                    throw new Error(controller.sessionError || controller.measurementError);
                }
                return controller.modelLoaded && controller.measurementReady;
            }, `rendering and measurement readiness for ${filename}`);
            const model = await until(() => messages.get(controller).find(message => message.type === "B")?.data.model, "STEP measurement geometry");
            const [box, moved] = leaves(model);
            assert.ok(box && moved, "The assembly should contain two shapes");
            controller.pythonListener.send(JSON.stringify({
                command: "status",
                text: { activeTool: "DistanceMeasurement", selectedShapeIDs: [box, moved, false] }
            }));
            const response = await until(() => messages.get(controller).find(message =>
                message.type === "R" && message.data.tool_type === "DistanceMeasurement"
            ), "STEP distance response");
            assert.ok(Math.abs(response.data.result[0].distance - 6) < 1e-8);
            controller.pythonListener.send(JSON.stringify({
                command: "status",
                text: { activeTool: "PropertiesMeasurement", selectedShapeIDs: [box, false] }
            }));
            const properties = await until(() => messages.get(controller).find(message =>
                message.type === "R" && message.data.tool_type === "PropertiesMeasurement"
            ), "STEP properties response");
            assert.ok(Math.abs(properties.data.result[0].volume - 24) < 1e-8);
        }

        assert.equal(OCPCADViewer.currentPanel, singleton);
        const services = JSON.parse(fs.readFileSync(statePath, "utf8")).services;
        for (const { controller } of controllers.values()) {
            assert.equal(services[controller.port], undefined, "STEP sessions must not enter Python discovery");
        }
        const script = [
            "import build123d as bd",
            "from ocp_vscode import show",
            "show(bd.Box(2, 3, 4), progress=None)"
        ].join("\n");
        async function showInRegularViewer() {
            const count = messages.get(regular).filter(message => message.type === "D").length;
            await execFileAsync(python, ["-I", "-B", "-c", script], { cwd: root, timeout: 120000 });
            await until(() => messages.get(regular).filter(message => message.type === "D").length > count, "Python show() model");
        }
        await showInRegularViewer();
        for (const { controller } of controllers.values()) {
            assert.equal(controller.measurementReady, true);
        }
        const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs);
        await vscode.window.tabGroups.close(tabs.filter(tab => tab.input?.viewType === "ocpCadViewer.stepEditor"), true);
        await until(() => [...controllers.values()].every(entry => entry.controller.disposed), "STEP tab cleanup");
        assert.equal(OCPCADViewer.currentPanel, singleton);
        assert.equal(regular.isStarted(), true);
        assert.ok(regular.pythonListener);

        await showInRegularViewer();
        assert.equal(fs.existsSync(path.join(first.fsPath, "unexpected-execution")), false);
    } finally {
        OCPCADController.prototype.startStep = startStep;
        OCPCADController.prototype.startCommandServer = startServer;
        const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs);
        await vscode.window.tabGroups.close(tabs.filter(tab => tab.input?.viewType === "ocpCadViewer.stepEditor"), true);
        await OCPCADViewer.currentPanel?.dispose();
    }
    fs.writeFileSync(path.join(root, "passed"), "ok");
    console.log("Live STEP render, measurements, multi-root isolation, and Python show() coexistence passed.");
};
