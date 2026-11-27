const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

function requiredPath(name, kind) {
    const value = process.env[name];
    if (!value || !path.isAbsolute(value) || !fs.existsSync(value)) {
        throw new Error(`${name} must be the absolute path to ${kind}.`);
    }
    return value;
}

async function main() {
    const code = requiredPath("OCP_TEST_VSCODE", "a VS Code executable");
    const python = requiredPath("OCP_TEST_PYTHON", "a Python interpreter with ocp_vscode and build123d");
    const secondPython = process.env.OCP_TEST_PYTHON_2
        ? requiredPath("OCP_TEST_PYTHON_2", "a second Python interpreter with ocp_vscode and build123d")
        : python;
    const pythonExtension = requiredPath("OCP_TEST_PYTHON_EXTENSION", "the installed Python extension directory");
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ocp-cad-live-"));
    try {
        const home = path.join(temp, "home");
        const profile = path.join(temp, "profile");
        const extensions = path.join(temp, "extensions");
        const first = path.join(temp, "first folder");
        const second = path.join(temp, "second folder");
        for (const dir of [home, extensions, first, second, path.join(profile, "User")]) {
            fs.mkdirSync(dir, { recursive: true });
        }
        fs.cpSync(pythonExtension, path.join(extensions, path.basename(pythonExtension)), { recursive: true });
        if (process.env.OCP_TEST_PYTHON_ENVS_EXTENSION) {
            const envs = requiredPath("OCP_TEST_PYTHON_ENVS_EXTENSION", "the Python Environments extension directory");
            fs.cpSync(envs, path.join(extensions, path.basename(envs)), { recursive: true });
        }

        const settings = {
            "python.defaultInterpreterPath": python,
            "python.terminal.activateEnvironment": false,
            "OcpCadViewer.advanced.autostart": false
        };
        if (process.platform === "win32") {
            settings["terminal.integrated.automationProfile.windows"] = { path: process.env.ComSpec || "cmd.exe" };
        }
        fs.writeFileSync(path.join(profile, "User", "settings.json"), JSON.stringify(settings));
        const workspace = path.join(temp, "test.code-workspace");
        fs.writeFileSync(workspace, JSON.stringify({ folders: [{ path: first }, { path: second }] }));

        const fixtureScript = [
            "import sys",
            "import build123d as bd",
            "box = bd.Box(2, 3, 4)",
            "box.label = 'box'",
            "moved = bd.Pos(8, 0, 0) * bd.Box(2, 3, 4)",
            "moved.label = 'moved'",
            "bd.export_step(bd.Compound(label='assembly', children=[box, moved]), sys.argv[1])"
        ].join("\n");
        const env = { ...process.env, HOME: home, USERPROFILE: home, PYTHONDONTWRITEBYTECODE: "1" };
        for (const name of ["OCP_PORT", "OCP_VIEWER_PYTEST", "OCP_VSCODE_PYTEST", "PYTHONPATH", "PYTHONHOME"]) {
            delete env[name];
        }
        const checkoutPackage = path.join(__dirname, "..", "..", "ocp_vscode");
        for (const interpreter of new Set([python, secondPython])) {
            const check = spawnSync(interpreter, ["-I", "-B", "-c", "import ocp_vscode; print(ocp_vscode.__file__)"], {
                cwd: temp, env, encoding: "utf8", timeout: 30000
            });
            if (check.error || check.status !== 0) {
                throw new Error(`Cannot import ocp_vscode with '${interpreter}': ${check.error || check.stderr}`);
            }
            const packageFile = check.stdout.trim().split(/\r?\n/).at(-1);
            const packageDir = packageFile && path.dirname(packageFile);
            const matching = packageDir && fs.readdirSync(checkoutPackage)
                .filter(name => name.endsWith(".py"))
                .every(name => fs.existsSync(path.join(packageDir, name)) &&
                    fs.readFileSync(path.join(packageDir, name)).equals(fs.readFileSync(path.join(checkoutPackage, name))));
            if (!matching) {
                throw new Error(`'${interpreter}' does not import an ocp_vscode backend matching this checkout.`);
            }
        }
        const fixture = path.join(first, "assembly.step");
        const generated = spawnSync(python, ["-I", "-B", "-c", fixtureScript, fixture], {
            cwd: temp, env, encoding: "utf8", timeout: 120000
        });
        if (generated.error || generated.status !== 0) {
            throw new Error(`Could not generate the STEP fixture: ${generated.error || generated.stderr}`);
        }
        fs.copyFileSync(fixture, path.join(second, "assembly.stp"));
        fs.writeFileSync(path.join(first, "sitecustomize.py"), [
            "from pathlib import Path",
            "Path(__file__).with_name('unexpected-execution').write_text('executed')"
        ].join("\n"));
        fs.writeFileSync(path.join(first, "script.py"), "# Python viewer coexistence test\n");

        const args = [
            workspace,
            `--user-data-dir=${profile}`,
            `--extensions-dir=${extensions}`,
            `--extensionDevelopmentPath=${path.resolve(__dirname, "..", "..")}`,
            `--extensionTestsPath=${path.join(__dirname, "suite.cjs")}`,
            "--disable-updates",
            "--disable-workspace-trust",
            "--skip-welcome",
            "--skip-release-notes"
        ];
        await new Promise((resolve, reject) => {
            const child = spawn(code, args, {
                env: { ...env, OCP_TEST_ROOT: temp, OCP_TEST_PYTHON: python, OCP_TEST_PYTHON_2: secondPython },
                stdio: "inherit",
                shell: false
            });
            child.once("error", reject);
            child.once("exit", (exitCode, signal) => {
                if (exitCode === 0) resolve();
                else reject(new Error(`Live VS Code test exited with ${exitCode ?? signal}.`));
            });
        });
        if (!fs.existsSync(path.join(temp, "passed"))) {
            throw new Error("VS Code exited without completing the live test suite.");
        }
    } finally {
        fs.rmSync(temp, { recursive: true, force: true });
    }
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
