"""`python -m ocp_vscode --backend`: the measurement backend for a VS Code viewer.

`controller.ts` spawns this with the port of the viewer it has just opened.
The backend itself is `ocp_viewer_core.backend`, shared with every host; what
this module supplies is the transport, which is the only part that is ours.

Run with no arguments it points at `ocp_viewer`, which is the standalone
viewer - that used to be started from here.
"""

#
# Copyright 2025 Bernhard Walter
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#    http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
#

import argparse
import json
import traceback

from ocp_viewer_core.backend import ViewerBackend
from ocp_viewer_core.comms import MessageType
from websockets.sync.client import connect

from ocp_vscode.comms import comms, set_port


MOVED = """
Standalone OCP viewer is now part of the package ocp_viewer

    Install it via `[uv] pip install ocp_viewer`
    Run it via     `python -m ocp_viewer`
    and use        `from ocp_viewer import show, ...`
"""


def step_backend_callback(backend, port):
    """Acknowledge STEP geometry only after the backend has loaded it."""

    def missing_parts(group):
        for part in group["parts"]:
            if part.get("parts") is not None:
                yield from missing_parts(part)
            elif part["id"] not in backend.model:
                yield part["id"]

    def handle_event(message, event_type):
        if event_type != MessageType.DATA:
            return backend.handle_event(message, event_type)
        try:
            backend.load_model(message)
            missing = next(missing_parts(message), None)
            if missing is not None:
                raise ValueError(f"Measurement geometry was not loaded for {missing}")
            result = {"ok": True}
        except Exception as exc:  # noqa: BLE001
            traceback.print_exc()
            result = {"ok": False, "error": str(exc)}
        with connect(f"ws://127.0.0.1:{port}", open_timeout=10) as socket:
            socket.send("A:" + json.dumps(result))
        return None

    return handle_event


def main():
    # MOVED as the epilog too, because `--help` exits inside parse_args, before
    # the no-arguments branch below can print it - and `--help` is the other
    # thing people type when the old command stops starting a viewer.
    parser = argparse.ArgumentParser(
        prog="python -m ocp_vscode",
        description="OCP CAD Viewer measurement backend",
        epilog=MOVED,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--backend",
        action="store_true",
        help="Run the measurement backend, which is what this module is for",
    )
    mode.add_argument("--show-step", metavar="FILE", help="Show a STEP file in a viewer")
    mode.add_argument(
        "--step-backend",
        action="store_true",
        help="Run a measurement backend with STEP load acknowledgements",
    )
    parser.add_argument("--port", type=int, help="Port the viewer listens on")
    args = parser.parse_args()

    # `python -m ocp_vscode` with no arguments started the standalone viewer for
    # years, so that is the command people will type. Say where it went rather
    # than answering with an argparse usage line.
    if args.show_step is not None:
        if args.port is None:
            parser.error("--show-step needs --port")
        from ocp_vscode.step import show_step

        show_step(args.show_step, args.port)
        return

    if not args.backend and not args.step_backend:
        print(MOVED)
        return

    if args.port is None:
        parser.error("--backend and --step-backend need --port")

    # The backend takes nothing: it computes an answer and returns it. Driving
    # it and delivering that answer are this host's, and both are the listener's
    # - it is the thing with a connection to the viewer.
    set_port(args.port)
    backend = ViewerBackend()

    try:
        backend.start()
        callback = step_backend_callback(backend, args.port) if args.step_backend else backend.handle_event
        comms.listener(callback)()
    except ConnectionRefusedError:
        print(
            f"Cannot connect to OCP CAD Viewer on port {args.port}.\n"
            "This is the measurement backend, and it connects to a viewer that "
            "is already running.\nFor the standalone viewer, use `python -m "
            "ocp_viewer`."
        )
    except Exception as ex:  # noqa: BLE001
        print(ex)


if __name__ == "__main__":
    main()
