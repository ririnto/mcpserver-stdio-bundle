package io.github.ririnto

import io.ktor.client.HttpClient
import io.ktor.client.plugins.HttpResponseValidator
import io.ktor.client.plugins.sse.SSE
import io.ktor.client.request.header
import io.ktor.client.statement.request
import io.ktor.http.HttpMethod
import io.ktor.http.isSuccess
import io.modelcontextprotocol.kotlin.sdk.client.SseClientTransport
import io.modelcontextprotocol.kotlin.sdk.server.StdioServerTransport
import io.modelcontextprotocol.kotlin.sdk.types.JSONRPCError
import io.modelcontextprotocol.kotlin.sdk.types.JSONRPCRequest
import io.modelcontextprotocol.kotlin.sdk.types.McpException
import io.modelcontextprotocol.kotlin.sdk.types.RPCError
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.withContext
import kotlinx.io.Buffer
import kotlinx.io.RawSource
import kotlinx.io.asSink
import kotlinx.io.asSource
import kotlinx.io.buffered

object StdioBridge {
    private class RejectedPost(override val message: String) :
        McpException(RPCError.ErrorCode.INTERNAL_ERROR, message)

    @JvmStatic
    fun main(args: Array<String>) {
        System.setProperty("kotlin-logging.logStartupMessage", "false")
        val port = System.getenv("IJ_MCP_SERVER_PORT")?.toIntOrNull()
        require(port != null && port in 1..65535) { "Set IJ_MCP_SERVER_PORT to the IDE MCP server port" }
        val debug = System.getenv("IJ_MCP_DEBUG").toBoolean()
        HttpClient {
            install(SSE)
            HttpResponseValidator {
                validateResponse { response ->
                    if (response.request.method == HttpMethod.Post && !response.status.isSuccess()) {
                        throw RejectedPost("SSE POST failed with HTTP ${response.status.value}")
                    }
                }
            }
        }.use { client ->
            val sse = SseClientTransport(client, "http://localhost:$port/sse") {
                for ((key, value) in System.getenv()) {
                    if (key.startsWith("IJ_MCP_") && key != "IJ_MCP_DEBUG") {
                        header(key.removePrefix("IJ_MCP_HEADER_"), value)
                    }
                }
            }
            runBlocking {
                val finished = CompletableDeferred<Unit>()
                val stdinEndedDuringStartup = CompletableDeferred<Unit>()
                val connecting = async { sse.start() }
                val input = System.`in`.asSource()
                val stdin = object : RawSource by input {
                    override fun readAtMostTo(sink: Buffer, byteCount: Long): Long {
                        val read = input.readAtMostTo(sink, byteCount)
                        // An initialize message may still be waiting for the endpoint when stdin closes.
                        if (read == -1L && !connecting.isCompleted) {
                            stdinEndedDuringStartup.complete(Unit)
                        }
                        return read
                    }
                }
                val stdio = StdioServerTransport(stdin.buffered(), System.out.asSink().buffered())
                stdio.onClose { finished.complete(Unit) }
                sse.onClose { finished.complete(Unit) }
                stdio.onError { System.err.println("STDIO error: $it") }
                sse.onError { System.err.println("SSE error: $it") }
                stdio.onMessage { message ->
                    connecting.await()
                    if (debug) {
                        System.err.println("STDIO -> SSE")
                    }
                    try {
                        sse.send(message)
                    } catch (error: RejectedPost) {
                        if (message is JSONRPCRequest) {
                            stdio.send(JSONRPCError(message.id, RPCError(error.code, error.message)))
                        }
                    }
                }
                sse.onMessage {
                    if (debug) {
                        System.err.println("SSE -> STDIO")
                    }
                    stdio.send(it)
                }
                try {
                    stdio.start()
                    select<Unit> {
                        connecting.onAwait { finished.await() }
                        stdinEndedDuringStartup.onAwait { }
                    }
                } finally {
                    withContext(NonCancellable) {
                        connecting.cancelAndJoin()
                        try {
                            sse.close()
                        } finally {
                            stdio.close()
                        }
                    }
                }
            }
        }
    }
}
