const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const python = process.env.OCP_BUILD_PYTHON || "python";
const version = require(path.join(root, "package.json")).version;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ocp-backend-build-"));
try {
    for (const name of ["pyproject.toml", "README.md", "LICENSE", "ocp_vscode"]) {
        fs.cpSync(path.join(root, name), path.join(temp, name), {
            recursive: true,
            filter: source => path.basename(source) !== "__pycache__"
        });
    }
    const result = spawnSync(python, [
        "-m", "pip", "wheel", "--no-cache-dir", "--no-deps", "--no-build-isolation",
        "--wheel-dir", path.join(temp, "wheel"), temp
    ], { stdio: "inherit", shell: false });
    if (result.error) throw result.error;
    if (result.status !== 0) {
        throw new Error("Backend wheel build failed. OCP_BUILD_PYTHON must have pip, setuptools>=80, and wheel installed.");
    }
    const filename = `ocp_vscode-${version}-py3-none-any.whl`;
    const built = path.join(temp, "wheel", filename);
    if (!fs.existsSync(built)) {
        throw new Error(`Expected ${filename}. Check that the extension and Python package versions match.`);
    }
    const destination = path.join(root, "resources", "backend");
    fs.mkdirSync(destination, { recursive: true });
    fs.copyFileSync(built, path.join(destination, filename));
    console.log(`Bundled Python backend: ${filename}`);
} finally {
    fs.rmSync(temp, { recursive: true, force: true });
}
