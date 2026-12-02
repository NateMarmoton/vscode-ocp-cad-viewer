const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function createViewer(isStep) {
    const buttons = {};
    for (const name of ["distance", "properties"]) {
        const input = { disabled: false };
        buttons[name] = {
            html: { querySelector: () => input },
            state: false,
            get() { return this.state; },
            set(value) { this.state = value; },
            action(_name, value) { this.actionValue = value; },
            input
        };
    }
    const elements = {
        "cad_viewer": { inert: false },
        "step-loading": { hidden: true, textContent: "" }
    };
    const handlers = {};
    const messages = [];
    const rendered = [];
    class Display {
        constructor() { this.clickButtons = buttons; }
        _toggleClickButton(name) {
            buttons[name].set(!buttons[name].get());
            buttons[name].action(name, buttons[name].get());
        }
    }
    const page = {
        showSplash() { page.display = new page.Display(); },
        handleMessage(message) { rendered.push(message); },
        resize() {},
        setTheme() {}
    };
    const context = {
        acquireVsCodeApi: () => ({ postMessage: (message) => messages.push(message) }),
        document: {
            getElementById: (id) => elements[id],
            createElement: () => ({}),
            head: { appendChild() {} },
            body: { className: "" }
        },
        window: { addEventListener: (name, callback) => { handlers[name] = callback; } },
        MutationObserver: class { observe() {} },
        setTimeout() {},
        renderer: { Viewer: class {}, Display, Timer: class {} },
        core: { createPage(options) { page.Display = options.Display; return page; } }
    };
    const html = fs.readFileSync(path.join(__dirname, "..", "resources", "viewer.html"), "utf8");
    const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1]
        .replace("await import(paths.renderer)", "renderer")
        .replace("await import(paths.core)", "core");
    vm.runInNewContext(script, context);
    const send = (data) => handlers.message({ data });
    send({ type: "init", paths: {}, settings: { isStep } });
    return { send, buttons, elements, messages, rendered, page };
}

test("STEP model remains interactive while measurement tools wait", async () => {
    const viewer = createViewer(true);
    await new Promise(resolve => setImmediate(resolve));
    const { buttons, elements, send, rendered, page } = viewer;
    assert.equal(buttons.distance.input.disabled, true);
    assert.equal(buttons.properties.input.disabled, true);
    assert.equal(elements["cad_viewer"].inert, false);
    assert.equal(elements["step-loading"].hidden, false);
    page.display._toggleClickButton("distance");
    assert.equal(buttons.distance.state, false);

    send({ type: "data", data: { shapes: { parts: [{}] } } });
    assert.equal(rendered.length, 1);
    assert.equal(buttons.distance.input.disabled, true);
    send({ type: "stepReady" });
    assert.equal(buttons.distance.input.disabled, false);
    assert.equal(buttons.properties.input.disabled, false);
    assert.equal(elements["step-loading"].hidden, true);

    page.display._toggleClickButton("distance");
    assert.equal(buttons.distance.state, true);
    send({ type: "stepLoading" });
    assert.equal(buttons.distance.input.disabled, true);
    assert.equal(buttons.distance.state, false);
    assert.match(elements["step-loading"].textContent, /loading/i);
    send({ type: "stepReady" });
    assert.equal(buttons.distance.input.disabled, false);
    page.display._toggleClickButton("distance");
    send({ type: "stepUnavailable" });
    assert.equal(buttons.distance.input.disabled, true);
    assert.equal(buttons.distance.state, false);
    assert.equal(buttons.distance.actionValue, false);
    assert.equal(elements["cad_viewer"].inert, false);
    assert.match(elements["step-loading"].textContent, /unavailable/i);
});

test("normal Python viewer leaves measurement controls unchanged", async () => {
    const viewer = createViewer(false);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(viewer.buttons.distance.input.disabled, false);
    assert.equal(viewer.buttons.properties.input.disabled, false);
    assert.equal(viewer.elements["step-loading"].hidden, true);
});
