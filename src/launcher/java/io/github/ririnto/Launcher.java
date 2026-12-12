package io.github.ririnto;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.lang.invoke.MethodHandles;
import java.lang.invoke.MethodType;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Locale;

public final class Launcher {
    private enum Generation {
        BRIDGE("bridge", "io.github.ririnto.StdioBridge", 25),
        JETBRAINS("jetbrains", "com.intellij.mcpserver.stdio.McpStdioRunnerKt", 21);

        final String name;
        final String mainClass;
        final int requiredJava;

        Generation(String name, String mainClass, int requiredJava) {
            this.name = name;
            this.mainClass = mainClass;
            this.requiredJava = requiredJava;
        }
    }

    private enum Status {
        OK(0), INVALID(2), UNSUPPORTED(3), UNAVAILABLE(4);

        final int exit;

        Status(int exit) {
            this.exit = exit;
        }
    }

    private Launcher() {}

    public static void main(String[] args) throws Throwable {
        String version = Launcher.class.getPackage().getImplementationVersion();
        Generation generation = version != null && version.startsWith("263.") ? Generation.BRIDGE : Generation.JETBRAINS;
        if (args.length > 0 && args[0].equals("doctor")) {
            doctor(args, version, generation);
            return;
        }
        Class<?> runner = Class.forName(generation.mainClass, false, Launcher.class.getClassLoader());
        MethodHandles.publicLookup().findStatic(runner, "main", MethodType.methodType(void.class, String[].class))
                .invokeExact(args);
    }

    private static String portStatus(String value) {
        if (value == null) {
            return "missing";
        }
        if (!value.matches("0*[0-9]{1,5}")) {
            return "invalid";
        }
        int port = Integer.parseInt(value);
        return port > 0 && port <= 65535 ? "valid" : "invalid";
    }

    private static boolean hasResource(String resource) {
        return Launcher.class.getClassLoader().getResource(resource) != null;
    }

    private static boolean hasHttpEngine() {
        if (ModuleLayer.boot().findModule("java.net.http").isEmpty()) {
            return false;
        }
        var service = Launcher.class.getResourceAsStream("/META-INF/services/io.ktor.client.HttpClientEngineContainer");
        if (service == null) {
            return false;
        }
        try (var lines = new BufferedReader(new InputStreamReader(service, StandardCharsets.UTF_8))) {
            String line;
            while ((line = lines.readLine()) != null) {
                if (line.split("#", 2)[0].strip().equals("io.ktor.client.engine.java.JavaHttpEngineContainer")) {
                    return hasResource("io/ktor/client/engine/java/JavaHttpEngineContainer.class")
                            && hasResource("io/ktor/client/engine/java/JavaHttpEngine.class");
                }
            }
        } catch (IOException ignored) {
            return false;
        }
        return false;
    }

    private static void doctor(String[] args, String version, Generation generation) {
        boolean json = Arrays.asList(args).contains("--json");
        boolean validOptions = args.length == 1 || (args.length == 2 && args[1].equals("--json"));
        boolean knownVersion = version != null && version.matches("[0-9]+(?:\\.[0-9]+)*+");
        String port = portStatus(System.getenv("IJ_MCP_SERVER_PORT"));
        boolean transportAvailable = hasResource("io/ktor/http/Url.class")
                && hasResource("io/ktor/client/HttpClient.class")
                && hasHttpEngine()
                && hasResource("io/modelcontextprotocol/kotlin/sdk/client/SseClientTransport.class")
                && hasResource("io/modelcontextprotocol/kotlin/sdk/server/StdioServerTransport.class");
        boolean runnerAvailable = knownVersion && hasResource(generation.mainClass.replace('.', '/') + ".class");
        int javaVersion = Runtime.version().feature();
        Status status;
        if (!validOptions || !port.equals("valid")) {
            status = Status.INVALID;
        } else if (!runnerAvailable || !transportAvailable) {
            status = Status.UNAVAILABLE;
        } else if (javaVersion < generation.requiredJava) {
            status = Status.UNSUPPORTED;
        } else {
            status = Status.OK;
        }
        String label = status.name().toLowerCase(Locale.ROOT);
        String safeVersion = knownVersion ? version : "unavailable";
        String runner = runnerAvailable ? generation.name : "unavailable";
        String requiredJava = knownVersion ? Integer.toString(generation.requiredJava) : "null";
        String transport = transportAvailable ? "stdio-sse" : "unavailable";
        if (json) {
            System.out.printf(Locale.ROOT, "{\"status\":\"%s\",\"version\":\"%s\",\"runner\":\"%s\",\"java\":%d,\"requiredJava\":%s,\"port\":\"%s\",\"transport\":\"%s\"}%n",
                    label, safeVersion, runner, javaVersion, requiredJava, port, transport);
        } else {
            System.out.printf(Locale.ROOT, "Status: %s%nBundle version: %s%nRunner: %s%nJava: %d%nRequired Java: %s%nPort: %s%nTransport: %s%n",
                    label, safeVersion, runner, javaVersion, knownVersion ? requiredJava : "unavailable", port, transport);
            if (!validOptions) {
                System.out.println("Use doctor or doctor --json.");
            } else if (!port.equals("valid")) {
                System.out.println("Set IJ_MCP_SERVER_PORT to a decimal port from 1 to 65535.");
            } else if (status == Status.UNSUPPORTED) {
                System.out.println("Run with the required Java version or newer.");
            } else if (status == Status.UNAVAILABLE) {
                System.out.println("Use a complete bundle with valid version metadata.");
            }
        }
        if (status != Status.OK) {
            System.exit(status.exit);
        }
    }
}
