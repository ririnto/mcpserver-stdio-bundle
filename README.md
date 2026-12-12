# mcpserver-stdio-bundle

Use the bundled `shadowJar` to connect an MCP client over stdio.
The bundle forwards requests to the JetBrains IDE MCP Server.

## How it works

```text
MCP Client <-> (stdio) <-> mcpserver-stdio-bundle
mcpserver-stdio-bundle <-> (SSE/HTTP) <-> JetBrains IDE MCP Server
```

> [!IMPORTANT]
> Enable the IDE MCP Server in your JetBrains IDE before starting the bundle.
> The bundle connects to that server and opens no IDE MCP Server port.

The bundle packages `com.jetbrains.intellij.mcpserver:mcpserver-stdio`.
See the [upstream dependency] for published versions.

For 263 builds, the bundle connects the SDK transports directly.
When either side closes, the bridge shuts down both transports.
Other builds use the JetBrains runner.

---

## Quick Start (MCP Config)

For GitHub Copilot, add a stdio configuration in one of these files.

* `.mcp.json` at your workspace root
* Your user `mcp-config.json`

The default user path is `~/.copilot/mcp-config.json`.
See the [Copilot MCP configuration reference] for the portable format and paths.

> [!WARNING]
>
> The original `v263.8311.190` JAR lacks Ktor HTTP classes.
> Its Docker image uses Java 21, but the runner requires Java 25.
> [Build from source](#build-from-source) with JDK 25 to run this version.

### Local JAR (recommended for direct exec)

Run a prebuilt artifact directly.

* Set `IJ_MCP_SERVER_PORT` to the **JetBrains IDE MCP Server** port.
* Use an **absolute path** to the JAR.
* Check the [Java requirements](#requirements) for your bundle version.
* Find `mcpserver-stdio-<version>-bundle.jar` in [GitHub Releases].

```json
{
  "mcpServers": {
    "jetbrains": {
      "type": "stdio",
      "command": "java",
      "env": {
        "IJ_MCP_SERVER_PORT": "64342"
      },
      "args": [
        "-jar",
        "/absolute/path/to/mcpserver-stdio-<version>-bundle.jar"
      ],
      "tools": ["*"]
    }
  }
}
```

### Docker (GHCR)

> [!CAUTION]
> Pass `--network host` to reach the JetBrains IDE MCP Server on the host.
> Without host networking, `127.0.0.1` points to the container.
> Use the Local JAR configuration if Docker cannot share the host network.

* On Linux, use Docker Engine.
* On Docker Desktop 4.34 or later, enable host networking.
* Follow the [Docker host networking setup and limitations].
* Set `IJ_MCP_SERVER_PORT` explicitly to match your IDE configuration.
* `TZ` and `LANG` are optional but help with consistent timestamps and UTF-8 output.

```json
{
  "mcpServers": {
    "jetbrains": {
      "type": "stdio",
      "command": "docker",
      "env": {
        "IJ_MCP_SERVER_PORT": "64342",
        "TZ": "Asia/Seoul",
        "LANG": "en_US.UTF-8"
      },
      "args": [
        "run",
        "--rm",
        "-i",
        "--network",
        "host",
        "-e",
        "IJ_MCP_SERVER_PORT",
        "-e",
        "TZ",
        "-e",
        "LANG",
        "ghcr.io/ririnto/mcpserver-stdio-bundle:latest"
      ],
      "tools": ["*"]
    }
  }
}
```

Avoid setting `LC_ALL` unless you need to override the other locale settings.
That override can cause unexpected behavior.

---

## What is `IJ_MCP_SERVER_PORT`?

Set `IJ_MCP_SERVER_PORT` to the JetBrains IDE MCP Server port.
The server can run in IntelliJ IDEA, PyCharm, or WebStorm.
This bundle opens no port of its own.

You can confirm the port in your IDE:

1. Open **Settings > Tools > MCP Server**.
2. Check the endpoint shown next to **Enable MCP Server**.

For example, the endpoint can be `http://127.0.0.1:64342/sse`.

If your IDE shows a different port, use that value for `IJ_MCP_SERVER_PORT`.

### Important behavior difference (Docker vs Local JAR)

* The Docker image defaults `IJ_MCP_SERVER_PORT` to `64342`.
* The Local JAR configuration requires an explicit `IJ_MCP_SERVER_PORT`.

---

## Requirements

* Use JDK 25 for `263.8311.190` and JDK 21 or later for `253.28294.334`.

---

## Check a bundle offline

Use a [source build](#build-from-source) that includes `doctor`.
Older JARs may ignore the argument and start the bridge.
Run this command separately from your MCP client with Java 17 or later.

```sh
jar=build/libs/mcpserver-stdio-263.8311.190-bundle.jar
IJ_MCP_SERVER_PORT=64342 java -jar "$jar" doctor
IJ_MCP_SERVER_PORT=64342 java -jar "$jar" doctor --json
```

The report goes to stdout and the process exits without starting stdio.
It checks the runner, transport classes, HTTP module and engine registration.
It never connects to the IDE or tests whether the port is reachable.
It reports port syntax without printing the value, headers or paths.

```json
{
  "status": "ok",
  "version": "263.8311.190",
  "runner": "bridge",
  "java": 25,
  "requiredJava": 25,
  "port": "valid",
  "transport": "stdio-sse"
}
```

| Exit | Status | Meaning |
| --- | --- | --- |
| 0 | `ok` | The offline checks passed. |
| 2 | `invalid` | Check the options and set a decimal port from 1 to 65535. |
| 3 | `unsupported` | Use the required Java version or newer. |
| 4 | `unavailable` | Check the JAR contents and the Java HTTP module. |

The port field distinguishes `missing`, `invalid` and `valid`.
The 263 runner is `bridge` and other builds use `jetbrains`.
If several checks fail, fix invalid input first, then missing components.
Omit `doctor` for normal MCP startup.

## Troubleshooting

### 1) `UnsupportedClassVersionError` / Java version mismatch

Symptoms:

* `UnsupportedClassVersionError`
* Startup fails due to class file version

Fix:

* Check `java -version` in the environment that starts the client.
* Use JDK 25 for class file version 69.

### 2) JAR path not found (Local JAR)

Symptoms:

* `Error: Unable to access jarfile ...`
* `NoSuchFileException`

Fix:

* Use an absolute path in your MCP config.
* Check that the file name is `mcpserver-stdio-<version>-bundle.jar`.

### 3) Wrong `IJ_MCP_SERVER_PORT` (most common)

Symptoms:

* The bundle starts but cannot communicate with the **JetBrains IDE MCP Server**.
* Connection errors or immediate exit (depending on client behavior).

Fix:

1. Open **Settings > Tools > MCP Server** in your IDE.
2. Read the port shown next to **Enable MCP Server**.
3. Set `IJ_MCP_SERVER_PORT` to that port, such as `64342`.

### 4) Docker networking issues

Symptoms:

* Works locally, fails in Docker.
* Container cannot reach the **JetBrains IDE MCP Server**.

Fix:

* Ensure `--network host` is present (required for this setup).
* Check the platform requirements and fallback in [Docker configuration](#docker-ghcr).

### 5) “It runs but nothing happens”

Checklist:

* MCP config uses `"type": "stdio"`.
* Include Docker’s `-i` option to connect stdin and stdout.

---

## Build from source

Install JDK 25 and use the checked-in Gradle wrapper.
Choose a published `mcpserver-stdio` dependency version, such as `263.8311.190`.
Gradle requires the `mcpVersion` project property and sets no default.
PR validation now sets `ORG_GRADLE_PROJECT_mcpVersion`, not `MCP_VERSION`.
The example below passes the property explicitly with `-PmcpVersion`.

```sh
mcp_version=263.8311.190
./gradlew --no-daemon clean shadowJar -PmcpVersion="$mcp_version"
test -f "build/libs/mcpserver-stdio-${mcp_version}-bundle.jar"
```

Gradle writes `build/libs/mcpserver-stdio-<version>-bundle.jar`.
The JAR includes dependencies and merged service files.
Run that JAR using the Local JAR configuration above.

For a local Docker build, pass the versioned JAR path to `JAR_FILE`.

```sh
docker build \
  --build-arg "JAR_FILE=build/libs/mcpserver-stdio-${mcp_version}-bundle.jar" \
  -t "mcpserver-stdio-bundle:${mcp_version}" .
```

In the [Docker configuration](#docker-ghcr), replace the GHCR image
with your local image, such as `mcpserver-stdio-bundle:263.8311.190`.
The Dockerfile's default `JAR_FILE` omits the version.
The release workflow supplies this build argument.
A successful build does not verify a live IDE connection.

---

## Release

Use Git tags named `v<version>`, for example `v253.28294.334`.
The release workflow removes `v` before passing the dependency version to Gradle.
It publishes the versioned bundle JAR and Linux amd64/arm64 Docker images.

| Reference | Meaning |
| :--- | --- |
| Git tag `v<version>` | The release workflow builds this tagged source. |
| Image tag `<version>` | Use this tag for the bundled dependency version. |
| Image tag `v<version>` | Use this alias matching the Git tag. |
| Image tag `latest` | This alias tracks the last published image. |

The [auto-tag workflow] checks upstream metadata every 12 hours.
For a new version, it creates a Git tag and dispatches the [release workflow].
The release workflow also accepts tag pushes and manual dispatch with a tag.
See [GitHub Releases] for published versions and artifact names.

## Contributing

Read the [contributor guide](CONTRIBUTING.md) for checks and writing conventions.
It also links to the issue and PR templates.

---

## License

Distributed under the Apache License, Version 2.0.
The [JetBrains `intellij-community` repository] uses the same license.

[upstream dependency]: https://mvnrepository.com/artifact/com.jetbrains.intellij.mcpserver/mcpserver-stdio
[Copilot MCP configuration reference]: https://code.visualstudio.com/docs/agents/reference/mcp-configuration#portable-configuration
[GitHub Releases]: https://github.com/ririnto/mcpserver-stdio-bundle/releases
[Docker host networking setup and limitations]: https://docs.docker.com/engine/network/drivers/host/
[auto-tag workflow]: .github/workflows/auto-tag-upstream.yaml
[release workflow]: .github/workflows/release-on-tag.yaml
[JetBrains `intellij-community` repository]: https://github.com/JetBrains/intellij-community
