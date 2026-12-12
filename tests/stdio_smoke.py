import json
import subprocess
from argparse import ArgumentParser
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from queue import Empty, SimpleQueue
from threading import Event, Thread
from typing import Final

_TIMEOUT: Final = 15
_PROTOCOL_VERSION: Final = "2024-11-05"
_SERVER_NAME: Final = "loopback-fixture"


def _smoke(jar: Path, java: Path) -> None:
    response = SimpleQueue()
    initialized = Event()

    class Handler(BaseHTTPRequestHandler):
        def setup(self):
            self.request.settimeout(_TIMEOUT)
            super().setup()

        def do_GET(self):
            if self.path != "/sse":
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.wfile.write(b"event: endpoint\ndata: /message\n\n")
            try:
                while (message := response.get(timeout=_TIMEOUT)) is not None:
                    self.wfile.write(f"event: message\ndata: {json.dumps(message)}\n\n".encode())
            except Empty:
                return

        def do_POST(self):
            if self.path != "/message":
                self.send_error(404)
                return
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            method = request.get("method")
            if method not in ("initialize", "notifications/initialized", "tools/call"):
                self.send_error(400)
                return
            self.send_response(202)
            self.end_headers()
            if method == "initialize":
                response.put({
                    "jsonrpc": "2.0",
                    "id": request["id"],
                    "result": {
                        "protocolVersion": request["params"]["protocolVersion"],
                        "capabilities": {"tools": {}},
                        "serverInfo": {"name": _SERVER_NAME, "version": "1"},
                    },
                })
            elif method == "notifications/initialized":
                initialized.set()
            elif request["params"]["name"] == "echo":
                response.put({
                    "jsonrpc": "2.0",
                    "id": request["id"],
                    "result": {"content": [{"type": "text", "text": request["params"]["arguments"]["text"]}]},
                })

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        server.daemon_threads = False
        thread = Thread(target=server.serve_forever)
        thread.start()
        port = server.server_port
        try:
            command = [str(java), "-jar", str(jar)]
            with ThreadPoolExecutor(max_workers=1) as stdout_reader, subprocess.Popen(
                command,
                env={"IJ_MCP_SERVER_PORT": str(port)},
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                text=True,
                encoding="utf-8",
            ) as process:
                try:
                    print(f"Running {command!r} (PID {process.pid}, fixture 127.0.0.1:{port})", flush=True)

                    def request(request_id, method, params):
                        process.stdin.write(json.dumps({
                            "jsonrpc": "2.0", "id": request_id, "method": method, "params": params,
                        }) + "\n")
                        process.stdin.flush()
                        try:
                            line = stdout_reader.submit(process.stdout.readline).result(timeout=_TIMEOUT)
                        except TimeoutError:
                            raise SystemExit(f"{jar}: timed out waiting for {method}")
                        try:
                            reply = json.loads(line)
                        except ValueError as error:
                            raise SystemExit(f"{jar}: invalid {method} response {line!r}") from error
                        match reply:
                            case {"jsonrpc": "2.0", "id": reply_id, "result": dict() as result} if (
                                reply_id == request_id and "error" not in reply
                            ):
                                return result
                            case _:
                                raise SystemExit(f"{jar}: unexpected {method} response {line!r}")

                    result = request(1, "initialize", {
                        "protocolVersion": _PROTOCOL_VERSION,
                        "capabilities": {},
                        "clientInfo": {"name": "stdio-smoke", "version": "1"},
                    })
                    if (
                        result.get("protocolVersion") != _PROTOCOL_VERSION
                        or result.get("serverInfo", {}).get("name") != _SERVER_NAME
                    ):
                        raise SystemExit(f"{jar}: unexpected initialize result {result!r}")
                    print(f"Received initialize result: {result}", flush=True)
                    process.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
                    process.stdin.flush()
                    if not initialized.wait(_TIMEOUT):
                        raise SystemExit(f"{jar}: fixture did not receive notifications/initialized")
                    result = request(2, "tools/call", {"name": "echo", "arguments": {"text": "안녕하세요"}})
                    if result.get("isError") or not any(
                        item.get("type") == "text" and item.get("text") == "안녕하세요"
                        for item in result.get("content", [])
                    ):
                        raise SystemExit(f"{jar}: unexpected echo result {result!r}")
                    if process.poll() is not None:
                        raise SystemExit(f"{jar}: exited before stdin EOF")
                    process.stdin.close()
                    try:
                        code = process.wait(timeout=_TIMEOUT)
                    except subprocess.TimeoutExpired:
                        raise SystemExit(f"{jar}: did not exit after stdin EOF within {_TIMEOUT} seconds")
                    if code != 0:
                        raise SystemExit(f"{jar}: exited with status {code} after stdin EOF")
                    print(f"PID {process.pid} exited with status 0 after stdin EOF", flush=True)
                finally:
                    if process.poll() is None:
                        process.kill()
        finally:
            response.put(None)
            server.shutdown()
            thread.join()
    print(f"Fixture listener 127.0.0.1:{port} closed")


if __name__ == "__main__":
    parser = ArgumentParser(
        description="Exercise the bundle's stdio lifecycle against a loopback SSE server."
    )
    parser.add_argument("jar", type=Path)
    parser.add_argument("--java", type=Path, required=True)
    args = parser.parse_args()
    if not args.jar.is_file():
        parser.error(f"bundle JAR does not exist: {args.jar}")
    _smoke(args.jar.resolve(), args.java.resolve())
