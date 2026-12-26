import json
import subprocess
import unittest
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


class StdioSmoke(unittest.TestCase):
    def __init__(self, jar: Path, java: Path, disconnect_sse: bool = False, close_stdin_while_connecting: bool = False,
                 reject_post: bool = False):
        super().__init__()
        self.command = [str(java), "-jar", str(jar)]
        self.disconnect_sse = disconnect_sse
        self.close_stdin_while_connecting = close_stdin_while_connecting
        self.reject_post = reject_post

    def runTest(self):
        response = SimpleQueue()
        initialized = Event()
        sse_open = Event()
        hold_endpoint = self.close_stdin_while_connecting
        reject_post = self.reject_post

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
                if hold_endpoint:
                    self.wfile.write(b": connecting\n\n")
                else:
                    self.wfile.write(b"event: endpoint\ndata: /message\n\n")
                sse_open.set()
                try:
                    while (message := response.get(timeout=None if hold_endpoint or reject_post else _TIMEOUT)) is not None:
                        self.wfile.write(f"event: message\ndata: {json.dumps(message)}\n\n".encode())
                except Empty:
                    return

            def do_POST(self):
                if self.path != "/message":
                    self.send_error(404)
                    return
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                method = request.get("method")
                if reject_post and (
                    method == "notifications/cancelled" or
                    (method == "tools/call" and request["params"]["name"] == "reject")
                ):
                    self.send_error(500, "fixture private body")
                    return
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

        server = self.enterContext(ThreadingHTTPServer(("127.0.0.1", 0), Handler))
        server.daemon_threads = False
        thread = Thread(target=server.serve_forever)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        self.addCleanup(response.put, None)
        port = server.server_port
        stdout_reader = self.enterContext(ThreadPoolExecutor(max_workers=1))
        process = self.enterContext(subprocess.Popen(
            self.command,
            env={"IJ_MCP_SERVER_PORT": str(port)},
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
            encoding="utf-8",
        ))
        self.addCleanup(process.kill)
        print(f"Running {self.command!r} (PID {process.pid}, fixture 127.0.0.1:{port})", flush=True)

        def send(request_id, method, params):
            process.stdin.write(json.dumps({
                "jsonrpc": "2.0", "id": request_id, "method": method, "params": params,
            }) + "\n")
            process.stdin.flush()

        def reply_to(request_id, method, params):
            send(request_id, method, params)
            try:
                line = stdout_reader.submit(process.stdout.readline).result(timeout=_TIMEOUT)
            except TimeoutError:
                self.fail(f"timed out waiting for {method}")
            self.assertTrue(line, f"stdout closed before {method} response")
            try:
                reply = json.loads(line)
            except ValueError:
                self.fail(f"invalid {method} response {line!r}")
            self.assertIsInstance(reply, dict)
            self.assertEqual(reply.get("jsonrpc"), "2.0")
            self.assertEqual(reply.get("id"), request_id)
            return reply

        def request(request_id, method, params):
            reply = reply_to(request_id, method, params)
            self.assertNotIn("error", reply)
            self.assertIsInstance(reply.get("result"), dict)
            return reply["result"]

        initialize = {
            "protocolVersion": _PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {"name": "stdio-smoke", "version": "1"},
        }
        if hold_endpoint:
            self.assertTrue(sse_open.wait(_TIMEOUT), "fixture SSE stream did not open")
            send(1, "initialize", initialize)
            process.stdin.close()
            self.assert_exits_cleanly(process, "stdin EOF before the SSE endpoint")
            self.assertEqual(process.stdout.read(), "")
            return

        result = request(1, "initialize", initialize)
        self.assertEqual(result.get("protocolVersion"), _PROTOCOL_VERSION)
        self.assertEqual(result.get("serverInfo", {}).get("name"), _SERVER_NAME)
        print(f"Received initialize result: {result}", flush=True)
        process.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
        process.stdin.flush()
        self.assertTrue(initialized.wait(_TIMEOUT), "fixture did not receive notifications/initialized")
        result = request(2, "tools/call", {"name": "echo", "arguments": {"text": "안녕하세요"}})
        self.assertFalse(result.get("isError"), result)
        self.assertIn("안녕하세요", [
            item.get("text") for item in result.get("content", []) if item.get("type") == "text"
        ])
        if reject_post:
            for request_id in (3, "3"):
                reply = reply_to(request_id, "tools/call", {"name": "reject"})
                self.assertNotIn("result", reply)
                self.assertEqual(reply.get("error", {}).get("code"), -32603)
                self.assertIn("HTTP 500", reply["error"]["message"])
                self.assertNotIn("fixture private body", json.dumps(reply))
            process.stdin.write('{"jsonrpc":"2.0","method":"notifications/cancelled",'
                                '"params":{"requestId":"unused"}}\n')
            process.stdin.flush()
            result = request(4, "tools/call", {"name": "echo", "arguments": {"text": "after rejection"}})
            self.assertEqual(result.get("content"), [{"type": "text", "text": "after rejection"}])
        trigger = "SSE disconnect" if self.disconnect_sse else "stdin EOF"
        self.assertIsNone(process.poll(), f"exited before {trigger}")
        if self.disconnect_sse:
            response.put(None)
        else:
            process.stdin.close()
        self.assert_exits_cleanly(process, trigger)

    def assert_exits_cleanly(self, process, trigger):
        try:
            code = process.wait(timeout=_TIMEOUT)
        except subprocess.TimeoutExpired:
            self.fail(f"did not exit after {trigger} within {_TIMEOUT} seconds")
        self.assertEqual(code, 0, f"exit status after {trigger}")
        print(f"PID {process.pid} exited with status 0 after {trigger}", flush=True)


if __name__ == "__main__":
    parser = ArgumentParser(
        description="Exercise the bundle's stdio lifecycle against a loopback SSE server."
    )
    parser.add_argument("jar", type=Path)
    parser.add_argument("--java", type=Path, required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--disconnect-sse", action="store_true", help="Close the SSE stream while stdin stays open.")
    mode.add_argument("--close-stdin-while-connecting", action="store_true", help="Close stdin before the server advertises the SSE endpoint.")
    mode.add_argument("--reject-post", action="store_true", help="Reject tool and notification POSTs with HTTP 500.")
    args = parser.parse_args()
    if not args.jar.is_file():
        parser.error(f"bundle JAR does not exist: {args.jar}")
    result = unittest.TextTestRunner().run(StdioSmoke(
        args.jar.resolve(), args.java.resolve(), args.disconnect_sse, args.close_stdin_while_connecting,
        args.reject_post,
    ))
    raise SystemExit(not result.wasSuccessful())
