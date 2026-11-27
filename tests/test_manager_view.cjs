const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");

class Element {
    constructor() {
        this.children = [];
        this.listeners = {};
        this.classList = { add: name => { this.className += ` ${name}`; } };
        this.dataset = {};
        this.textContent = "";
    }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    addEventListener(name, callback) { this.listeners[name] = callback; }
    click() { this.listeners.click(); }
}

test("Viewer Manager displays the path and routes its buttons and existing actions", () => {
    const sent = [];
    const nodes = Object.fromEntries(["status", "python-path", "python-mode"].map(id => [id, new Element()]));
    const select = new Element();
    const reset = new Element();
    const install = new Element();
    select.dataset.command = "selectPython";
    reset.dataset.command = "resetPython";
    install.dataset.command = "installDependencies";
    let update;
    const context = {
        acquireVsCodeApi: () => ({ postMessage: message => sent.push(message) }),
        document: {
            getElementById: id => nodes[id],
            createElement: () => new Element(),
            querySelectorAll: () => [select, reset, install]
        },
        window: { addEventListener: (_name, listener) => { update = listener; } }
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, "..", "resources", "manager.js"), "utf8"), context);
    select.click();
    reset.click();
    install.click();
    assert.deepEqual(sent.map(message => message.command), ["ready", "selectPython", "resetPython", "installDependencies"]);
    update({ data: { python: "C:\\project\\.venv\\python.exe", mode: "Project default", installed: false } });
    assert.equal(nodes["python-path"].textContent, "C:\\project\\.venv\\python.exe");
    const quickstart = nodes.status.children.find(child => child.textContent === "Quickstart build123d");
    quickstart.click();
    assert.equal(sent.at(-1).command, "quickstartBuild123d");
    update({ data: {
        python: "selected", mode: "Specified interpreter", installed: true,
        running: true, version: "4.3", port: "1234", libraries: ["ocp_vscode", "build123d"],
        hasJupyterExtension: false
    } });
    const library = nodes.status.children.find(child => child.children[0]?.textContent === "build123d");
    library.children.find(child => child.textContent === "Paste").click();
    assert.equal(sent.at(-1).library, "build123d");
    assert.equal(sent.at(-1).command, "paste");
});
