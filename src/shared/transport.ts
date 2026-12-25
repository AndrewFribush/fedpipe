import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { FastMCP } from "fastmcp";

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_SESSIONS = 128;

class RequestFailure extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function reply(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    ...(status >= 400 && { Connection: "close" }),
  }).end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message } }));
}

function readJson(request: IncomingMessage, maximum: number): Promise<unknown> {
  const length = request.headers["content-length"];
  if (length && Number(length) > maximum) throw new RequestFailure(413, "Request body too large");
  if (request.headers["content-encoding"] && request.headers["content-encoding"] !== "identity") {
    throw new RequestFailure(415, "Unsupported request content encoding");
  }
  if (request.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new RequestFailure(415, "Expected application/json");
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => {
      request.pause();
      finish(new RequestFailure(408, "Request body timed out"));
    }, 10_000);
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > maximum) {
        request.pause();
        finish(new RequestFailure(413, "Request body too large"));
      } else {
        chunks.push(chunk);
      }
    };
    const onEnd = () => {
      let payload: unknown;
      try { payload = JSON.parse(Buffer.concat(chunks, size).toString("utf8")); } catch {
        finish(new RequestFailure(400, "Invalid JSON request"));
        return;
      }
      finish(undefined, payload);
    };
    const onError = () => finish(new RequestFailure(400, "Incomplete request"));
    function finish(error?: RequestFailure, payload?: unknown) {
      clearTimeout(timer);
      request.off("data", onData).off("end", onEnd).off("error", onError).off("aborted", onError);
      if (error) reject(error);
      else resolve(payload);
    }
    request.on("data", onData).once("end", onEnd).once("error", onError).once("aborted", onError);
  });
}

export async function startHttpTransport(
  mcp: FastMCP,
  options: { host?: string; port: number; maxBodyBytes?: number },
) {
  const { host: configuredHost = "127.0.0.1", port, maxBodyBytes = MAX_BODY_BYTES } = options;
  const host = configuredHost === "localhost" ? "127.0.0.1" : configuredHost;
  if (host !== "127.0.0.1" && host !== "::1") throw new Error("HTTP transport requires a loopback bind address");
  const sessions = new Map<string, { transport: StreamableHTTPServerTransport; lastUsed: number }>();
  let opening = 0;
  const server = createServer({ headersTimeout: 10_000, requestTimeout: 15_000, maxHeaderSize: 16 * 1024 }, (request, response) => {
    void handle(request, response).catch(error => {
      if (response.headersSent) response.destroy();
      else if (error instanceof RequestFailure) reply(response, error.status, error.message);
      else reply(response, 500, "MCP request failed");
    });
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("HTTP listener is unavailable");
    const authorities = [`localhost:${address.port}`, `127.0.0.1:${address.port}`, `[::1]:${address.port}`];
    const authority = request.headers.host?.toLowerCase();
    if (!authority || !authorities.includes(authority) ||
        (request.headers.origin !== undefined && request.headers.origin !== `http://${authority}`)) {
      throw new RequestFailure(403, "HTTP host or origin is not allowed");
    }
    if (request.url !== "/mcp") throw new RequestFailure(404, "Unknown endpoint");
    if (!["GET", "POST", "DELETE"].includes(request.method ?? "")) {
      response.setHeader("Allow", "GET, POST, DELETE");
      throw new RequestFailure(405, "Method not allowed");
    }
    const body = request.method === "POST" ? await readJson(request, maxBodyBytes) : undefined;
    const id = request.headers["mcp-session-id"];
    const active = typeof id === "string" ? sessions.get(id) : undefined;
    if (active) {
      active.lastUsed = Date.now();
      await active.transport.handleRequest(request, response, body);
      return;
    }
    if (id !== undefined) throw new RequestFailure(404, "Unknown MCP session");
    if (!isInitializeRequest(body)) throw new RequestFailure(400, "Expected MCP initialization");
    if (sessions.size + opening >= MAX_SESSIONS) throw new RequestFailure(503, "MCP session limit reached");

    opening++;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: sessionId => { sessions.set(sessionId, { transport, lastUsed: Date.now() }); },
    });
    transport.onclose = () => { if (transport.sessionId) sessions.delete(transport.sessionId); };
    try {
      await mcp.connect(transport);
      await transport.handleRequest(request, response, body);
    } finally {
      opening--;
      if (!transport.sessionId) await transport.close();
    }
  }

  const sweeper = setInterval(() => {
    const cutoff = Date.now() - 30 * 60_000;
    for (const { transport, lastUsed } of sessions.values()) {
      if (lastUsed < cutoff) void transport.close().catch(() => {});
    }
  }, 60_000);
  sweeper.unref();
  server.once("close", () => clearInterval(sweeper));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  }).catch(error => { clearInterval(sweeper); throw error; });
  return server;
}
