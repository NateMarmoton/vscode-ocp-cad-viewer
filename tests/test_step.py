import json
import os
import queue
import subprocess
import sys
import threading

import build123d as bd
import orjson
import pytest
from ocp_tessellate.kernels import encode_kernel_shapes
from ocp_viewer_core.backend import ViewerBackend
from ocp_viewer_core.codec import default
from websockets.sync.server import serve

from ocp_vscode import show
from ocp_vscode.step import load_step


@pytest.fixture
def assembly_file(tmp_path):
    box = bd.Box(2, 3, 4)
    box.label = "box"
    box.color = bd.Color("red")
    moved = bd.Pos(8, 0, 0) * bd.Box(2, 3, 4)
    moved.label = "moved"
    moved.color = bd.Color("blue")
    assembly = bd.Compound(label="assembly", children=[box, moved])
    filename = tmp_path / "folder with spaces" / "assembly.STP"
    filename.parent.mkdir()
    bd.export_step(assembly, str(filename))
    return filename


def test_assembly_is_drawn_and_measurable(assembly_file, monkeypatch):
    monkeypatch.setenv("OCP_VIEWER_PYTEST", "1")
    model = load_step(assembly_file)
    assert model.count_shapes() == 2

    data, mapping = show(model, progress=None)
    assert data[3] == 2
    bounds = data[1]["bb"]
    assert bounds["xmin"] == pytest.approx(-1)
    assert bounds["xmax"] == pytest.approx(9)
    group = data[1]["parts"][0]
    parts = group["parts"]
    assert [part["name"] for part in parts] == ["box", "moved"]
    assert [part["color"] for part in parts] == ["#ff0000", "#0000ff"]

    # Round-trip the shape mapping as it travels over the wire before measuring.
    backend = ViewerBackend()
    backend.load_model(orjson.loads(orjson.dumps(encode_kernel_shapes(mapping), default=default)))
    box_id, moved_id = (part["id"] for part in parts)
    props = backend.handle_properties(box_id)
    assert props["result"][0]["volume"] == pytest.approx(24)
    distance = backend.handle_distance(box_id, moved_id, False)
    assert distance["result"][0]["distance"] == pytest.approx(6)


def test_missing_invalid_and_empty_step(tmp_path):
    with pytest.raises(FileNotFoundError, match="STEP file not found"):
        load_step(tmp_path / "missing.step")
    with pytest.raises(ValueError, match="Not a STEP file"):
        load_step(tmp_path / "not-step.txt")
    broken = tmp_path / "broken.step"
    broken.write_text("not a STEP file", encoding="utf-8")
    with pytest.raises(ValueError, match="no shapes"):
        load_step(broken)


def test_cli_failure_has_nonzero_exit(tmp_path):
    env = os.environ.copy()
    env.pop("OCP_VIEWER_PYTEST", None)
    result = subprocess.run(
        [
            sys.executable,
            "-I",
            "-m",
            "ocp_vscode",
            "--show-step",
            str(tmp_path / "missing file.step"),
            "--port",
            "3939",
        ],
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )
    assert result.returncode != 0
    assert "STEP file not found" in result.stderr


@pytest.mark.parametrize("step_mode", [True, False])
def test_backend_measures_over_transport(assembly_file, tmp_path, monkeypatch, step_mode):
    monkeypatch.setenv("OCP_VIEWER_PYTEST", "1")
    data, mapping = show(load_step(assembly_file), progress=None)
    parts = data[1]["parts"][0]["parts"]
    box_id, moved_id = (part["id"] for part in parts)
    model = orjson.loads(orjson.dumps(encode_kernel_shapes(mapping), default=default))
    messages = queue.Queue()

    def handle(socket):
        first = socket.recv()
        if isinstance(first, bytes):
            first = first.decode()
        if first.startswith("L:"):
            messages.put(("listener", socket))
            for _ in socket:
                pass
        else:
            messages.put((first[:1], json.loads(first[2:])))

    with serve(handle, "127.0.0.1", 0) as server:
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        process = subprocess.Popen(
            [sys.executable, "-I", "-u", "-m", "ocp_vscode",
             "--step-backend" if step_mode else "--backend",
             "--port", str(server.socket.getsockname()[1])],
            cwd=tmp_path,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
        )
        try:
            kind, listener = messages.get(timeout=60)
            assert kind == "listener"
            if step_mode:
                listener.send(json.dumps({"model": {"parts": [{"id": "bad", "shape": {}, "loc": None}]}}))
                kind, failure = messages.get(timeout=30)
                assert kind == "A"
                assert failure["ok"] is False
                assert failure["error"]

                listener.send(json.dumps({
                    "model": {"parts": [{
                        "id": "missing", "shape": {"kernel": "unregistered", "obj": ""},
                        "loc": None,
                    }]},
                }))
                kind, failure = messages.get(timeout=30)
                assert kind == "A"
                assert failure["ok"] is False
                assert "missing" in failure["error"]

            listener.send(json.dumps({"model": model}))
            if step_mode:
                kind, success = messages.get(timeout=60)
                assert (kind, success) == ("A", {"ok": True})

            listener.send(json.dumps({
                "command": "status",
                "text": {
                    "activeTool": "DistanceMeasurement",
                    "selectedShapeIDs": [box_id, moved_id, False],
                },
            }))
            kind, response = messages.get(timeout=30)
            assert kind == "R"
            assert response["result"][0]["distance"] == pytest.approx(6)
        finally:
            process.terminate()
            process.communicate(timeout=30)
            server.shutdown()
            thread.join(timeout=30)
