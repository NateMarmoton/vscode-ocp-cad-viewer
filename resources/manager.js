const vscode = acquireVsCodeApi();
const status = document.getElementById("status");

function command(name, library) {
    vscode.postMessage({ command: name, library });
}

function button(text, name, library, primary = false) {
    const result = document.createElement("button");
    result.className = primary ? "primary" : "action";
    result.textContent = text;
    result.addEventListener("click", () => command(name, library));
    return result;
}

function row(label, description) {
    const result = document.createElement("div");
    result.className = "row";
    const name = document.createElement("span");
    name.textContent = label;
    result.append(name);
    if (description) {
        const detail = document.createElement("span");
        detail.className = "muted";
        detail.textContent = description;
        result.append(detail);
    }
    return result;
}

document.querySelectorAll("[data-command]").forEach(element => {
    element.addEventListener("click", () => command(element.dataset.command));
});

window.addEventListener("message", event => {
    const state = event.data;
    document.getElementById("python-path").textContent = state.python;
    document.getElementById("python-mode").textContent = state.mode;
    status.replaceChildren();
    if (!state.installed) {
        const heading = document.createElement("p");
        heading.textContent = "Quickstarts";
        status.append(heading);
        status.append(button("Quickstart build123d", "quickstartBuild123d", undefined, true));
        status.append(button("Quickstart CadQuery", "quickstartCadquery", undefined, true));
        const text = document.createElement("p");
        text.textContent = "Further libraries can be installed in the Library Manager.";
        status.append(text, button("Open OCP CAD Viewer Preferences", "preferences"));
        return;
    }
    const viewer = row("ocp_vscode", state.running ? "RUNNING" : "STOPPED");
    viewer.append(button("Open", "openViewer"), button("Paste", "paste", "ocp_vscode"));
    status.append(viewer);
    const version = document.createElement("div");
    version.className = "detail";
    version.textContent = `Version: ${state.version}${state.running ? `  |  Port: ${state.port}` : ""}`;
    status.append(version);
    [...state.libraries].sort().forEach(library => {
        if (library === "ocp_vscode") return;
        const item = row(library);
        if (library === "jupyter_console" && state.hasJupyterExtension) {
            item.append(button("Open console", "openConsole"));
        } else if (library !== "jupyter_console" &&
            (library !== "jupyter" || state.hasJupyterExtension)) {
            item.append(button("Paste", "paste", library));
        }
        status.append(item);
        if (library === "jupyter") {
            const extension = row("Jupyter extension", state.hasJupyterExtension ? "installed" : "not installed");
            extension.classList.add("detail");
            if (!state.hasJupyterExtension) {
                extension.append(button("Install", "installJupyter"));
            }
            status.append(extension);
        }
    });
});

command("ready");
