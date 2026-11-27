"""Read a STEP file and send it to a specific VS Code viewer."""

import json
from pathlib import Path

import orjson
from ocp_tessellate.cad_objects import OcpGroup, OcpObject
from ocp_tessellate.ocp_utils import Placement
from ocp_tessellate.stepreader import StepReader
from ocp_viewer_core.codec import default
from ocp_viewer_core.comms import MessageType, Session
from ocp_viewer_core.config import Config
from ocp_viewer_core.show import Viewer
from websockets.sync.client import connect

from ocp_vscode.comms import VSCodeComms
from ocp_vscode.config import EXCLUDE_KEYS


class StepComms(VSCodeComms):
    """The one-shot loader must fail if sending to its viewer fails."""

    def _send(self, data, message_type, port=None, timeit=False):
        prefix = {
            MessageType.COMMAND: b"C:",
            MessageType.DATA: b"D:",
            MessageType.BACKEND: b"B:",
            MessageType.CONFIG: b"S:",
        }[message_type]
        port = self.port if port is None else port
        payload = prefix + orjson.dumps(data, default=default)
        with connect(f"{self.url}:{port}", max_size=2**28, open_timeout=10) as socket:
            socket.send(payload)
            if message_type == MessageType.COMMAND:
                return json.loads(socket.recv(timeout=30))
            if message_type == MessageType.BACKEND:
                # The controller confirms forwarding to a connected backend, not deserialization.
                reply = json.loads(socket.recv(timeout=30))
                if not reply.get("ok"):
                    raise RuntimeError("The measurement backend is not connected")
        return None


def load_step(filename):
    path = Path(filename)
    if path.suffix.lower() not in (".step", ".stp"):
        raise ValueError(f"Not a STEP file: {path}")
    if not path.is_file():
        raise FileNotFoundError(f"STEP file not found: {path}")

    reader = StepReader()
    reader.load(str(path))
    if not reader.assemblies:
        raise ValueError(f"STEP file contains no shapes: {path}")

    # Preserve the STEP assembly hierarchy, placements and colors for the shared viewer.
    def convert(item):
        loc = item["loc"]
        placement = None if loc is None else Placement.from_occt(loc)
        children = item["shapes"]
        if children is not None:
            group = OcpGroup([convert(child) for child in children], item["name"], placement)
            return group.make_unique_names()
        shape = item["shape"]
        if shape is None or shape.IsNull():
            raise ValueError(f"STEP component has no shape: {item['name']}")
        return OcpObject(
            "solid", obj=shape, name=item["name"], loc=placement, color=item["color"]
        )

    group = OcpGroup([convert(item) for item in reader.assemblies], path.stem)
    group.make_unique_names()
    if group.count_shapes() == 0:
        raise ValueError(f"STEP file contains no shapes: {path}")
    return group


def show_step(filename, port):
    model = load_step(filename)
    comms = StepComms()
    comms.set_port(port)
    # The shared show pipeline sends both tessellation and measurement geometry.
    viewer = Viewer(Config(Session(comms), EXCLUDE_KEYS))
    viewer.show(model, port=port, progress=None)
