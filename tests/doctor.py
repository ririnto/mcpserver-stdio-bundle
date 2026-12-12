import json
import re
import select
import socket
import subprocess
import tempfile
import unittest
import zipfile
from argparse import ArgumentParser
from pathlib import Path


class DoctorTest(unittest.TestCase):
    java = None
    jar = None
    version = None
    older_java = None

    @classmethod
    def setUpClass(cls):
        result = subprocess.run(
            [str(cls.java), "-XshowSettings:properties", "-version"],
            capture_output=True, text=True, timeout=15, check=True, env={},
        )
        match = re.search(r"^\s*java\.specification\.version\s*=\s*(?P<feature>\d+)\s*$", result.stderr, re.MULTILINE)
        if not match:
            raise RuntimeError("Java specification version unavailable")
        cls.java_version = int(match["feature"])
        cls.required_java = 25 if cls.version.startswith("263.") else 21
        cls.runner = "bridge" if cls.version.startswith("263.") else "jetbrains"

    def invoke(self, *args, port=None, java=None, jar=None, vm_args=()):
        env = {"IJ_MCP_HEADER_AUTHORIZATION": "synthetic-secret-header"}
        if port is not None:
            env["IJ_MCP_SERVER_PORT"] = port
        return subprocess.run(
            [str(java or self.java), *vm_args, "-jar", str(jar or self.jar), "doctor", *args],
            env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=15,
        )

    def assert_report(self, result, status, port, transport="stdio-sse", java=None):
        self.assertEqual(result.returncode, {"ok": 0, "invalid": 2, "unsupported": 3, "unavailable": 4}[status], result.stderr)
        self.assertEqual(json.loads(result.stdout), {
            "status": status,
            "version": self.version,
            "runner": self.runner,
            "java": java if java is not None else self.java_version,
            "requiredJava": self.required_java,
            "port": port,
            "transport": transport,
        })
        self.assertEqual(result.stderr, "")

    def test_valid_ports_and_human_output(self):
        for port in ("1", "65535"):
            with self.subTest(port=port):
                self.assert_report(self.invoke("--json", port=port), "ok", "valid")
        result = self.invoke(port="48672")
        self.assertEqual(result.returncode, 0, result.stderr)
        for fact in ("ok", self.version, self.runner, str(self.java_version), str(self.required_java), "valid", "stdio-sse"):
            self.assertIn(fact.lower(), result.stdout.lower())
        for secret in ("48672", "synthetic-secret-header", str(self.jar)):
            self.assertNotIn(secret, result.stdout + result.stderr)

    def test_missing_and_invalid_port(self):
        self.assert_report(self.invoke("--json"), "invalid", "missing")
        for port in ("", "0", "65536", "+1", " 123", "１２３", "synthetic-secret-port"):
            with self.subTest(port=port):
                result = self.invoke("--json", port=port)
                self.assert_report(result, "invalid", "invalid")
                if port == "synthetic-secret-port":
                    self.assertNotIn(port, result.stdout + result.stderr)

    def test_unknown_option_does_not_echo_input(self):
        result = self.invoke("--synthetic-secret-option", port="48672")
        self.assertEqual(result.returncode, 2)
        for secret in ("synthetic-secret-option", "48672", "synthetic-secret-header", str(self.jar)):
            self.assertNotIn(secret, result.stdout + result.stderr)

    def test_no_connection_to_configured_port(self):
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            port = str(listener.getsockname()[1])
            result = self.invoke("--json", port=port)
            self.assert_report(result, "ok", "valid")
            self.assertNotIn(port, result.stdout + result.stderr)
            self.assertFalse(select.select([listener], [], [], 0)[0], "doctor connected to configured port")

    def test_java_without_http_module(self):
        result = self.invoke("--json", port="48672", vm_args=("--limit-modules", "java.base"))
        self.assert_report(result, "unavailable", "valid", "unavailable")

    def test_incomplete_bundle(self):
        for name, replacement in (
            ("io/ktor/http/Url.class", None),
            ("META-INF/services/io.ktor.client.HttpClientEngineContainer", b""),
        ):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as directory:
                jar = Path(directory) / "missing-transport.jar"
                with zipfile.ZipFile(self.jar) as source, zipfile.ZipFile(jar, "w") as target:
                    self.assertIn(name, source.namelist())
                    for entry in source.infolist():
                        if entry.filename != name:
                            target.writestr(entry, source.read(entry))
                        elif replacement is not None:
                            target.writestr(entry, replacement)
                self.assert_report(self.invoke("--json", port="48672", jar=jar), "unavailable", "valid", "unavailable")

    def test_older_java_is_unsupported(self):
        if not self.older_java or not self.version.startswith("263."):
            self.skipTest("requires an older Java for the 263 bundle")
        result = self.invoke("--json", port="48672", java=self.older_java)
        self.assert_report(result, "unsupported", "valid", java=21)


if __name__ == "__main__":
    parser = ArgumentParser(description="Exercise offline doctor against a built bundle.")
    parser.add_argument("--java", type=Path, required=True)
    parser.add_argument("jar", type=Path)
    parser.add_argument("--version", required=True)
    parser.add_argument("--older-java", type=Path)
    args = parser.parse_args()
    DoctorTest.java = args.java.resolve()
    DoctorTest.jar = args.jar.resolve()
    DoctorTest.version = args.version
    DoctorTest.older_java = args.older_java.resolve() if args.older_java else None
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(DoctorTest)
    raise SystemExit(not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful())
