package io.github.ririnto

import io.ktor.client.HttpClient
import io.ktor.client.plugins.sse.SSE
import io.ktor.client.request.header
import io.modelcontextprotocol.kotlin.sdk.client.SseClientTransport
import io.modelcontextprotocol.kotlin.sdk.server.StdioServerTransport
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import kotlinx.io.asSink
import kotlinx.io.asSource
import kotlinx.io.buffered

object StdioBridge {
    @JvmStatic
    fun main(args: Array<String>) {
        System.setProperty("kotlin-logging.logStartupMessage", "false")
        val port = System.getenv("IJ_MCP_SERVER_PORT")?.toIntOrNull()
        require(port != null && port in 1..65535) { "Set IJ_MCP_SERVER_PORT to the IDE MCP server port" }
        val debug = System.getenv("IJ_MCP_DEBUG").toBoolean()
        val stdio = StdioServerTransport(
            input = System.`in`.asSource().buffered(),
            output = System.out.asSink().buffered()
        )
        HttpClient { install(SSE) }.use { client ->
            val sse = SseClientTransport(client, "http://localhost:$port/sse") {
                System.getenv().forEach { (key, value) ->
                    if (key.startsWith("IJ_MCP_") && key != "IJ_MCP_DEBUG") {
                        header(key.removePrefix("IJ_MCP_HEADER_"), value)
                    }
                }
            }
            val finished = CompletableDeferred<Unit>()
            stdio.onClose { finished.complete(Unit) }
            sse.onClose { finished.complete(Unit) }
            stdio.onError { System.err.println("STDIO error: $it") }
            sse.onError { System.err.println("SSE error: $it") }
            stdio.onMessage {
                if (debug) {
                    System.err.println("STDIO -> SSE")
                }
                sse.send(it)
            }
            sse.onMessage {
                if (debug) {
                    System.err.println("SSE -> STDIO")
                }
                stdio.send(it)
            }
            runBlocking {
                try {
                    sse.start()
                    stdio.start()
                    finished.await()
                } finally {
                    sse.close()
                    stdio.close()
                }
            }
        }
    }
}
