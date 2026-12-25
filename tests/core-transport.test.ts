import { once } from "node:events";
import { request } from "node:http";
import { FastMCP } from "fastmcp";
import { expect, it } from "vitest";

it("refuses a public bind address", async () => {
  const { startHttpTransport } = await import("../src/shared/transport.js");
  const mcp = new FastMCP({ name: "fixture", version: "1.0.0" });
  await expect(startHttpTransport(mcp, { host: "0.0.0.0", port: 0 })).rejects.toThrow(/loopback/i);
});

it("admits local MCP clients and rejects disallowed origins and oversized bodies before parsing", async () => {
  const { startHttpTransport } = await import("../src/shared/transport.js");
  const mcp = new FastMCP({ name: "fixture", version: "1.0.0" });
  mcp.addTool({ name: "fixture_tool", description: "Fixture tool", execute: async () => "ok" });
  const server = await startHttpTransport(mcp, { port: 0, maxBodyBytes: 512 });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("expected a TCP listener");
    expect(address.address).toBe("127.0.0.1");
    const url = `http://127.0.0.1:${address.port}/mcp`;
    const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fixture", version: "1" } },
    });
    const denied = await fetch(url, { method: "POST", headers: { ...headers, Origin: "https://example.test" }, body });
    expect(denied.status).toBe(403);
    await denied.body?.cancel();
    const oversized = await fetch(url, { method: "POST", headers, body: " ".repeat(513) });
    expect(oversized.status).toBe(413);
    await oversized.body?.cancel();
    const chunked = request(url, { method: "POST", headers });
    chunked.on("error", () => {});
    const received = once(chunked, "response");
    chunked.write(" ".repeat(400));
    chunked.end(" ".repeat(120));
    const [response] = await received;
    expect(response.statusCode).toBe(413);
    response.resume();
    const initialized = await fetch(url, { method: "POST", headers, body });
    expect(initialized.status).toBe(200);
    const sessionId = initialized.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();
    expect(await initialized.text()).toContain('"serverInfo"');
    const sessionHeaders = { ...headers, Origin: new URL(url).origin, "Mcp-Session-Id": sessionId! };
    const list = await fetch(url, { method: "POST", headers: sessionHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(list.status).toBe(200);
    expect(await list.text()).toContain('"tools"');
    const closed = await fetch(url, { method: "DELETE", headers: sessionHeaders });
    expect(closed.status).toBe(200);
    const missing = await fetch(url, { method: "DELETE", headers: sessionHeaders });
    expect(missing.status).toBe(404);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.all(mcp.sessions.map(session => session.close()));
  }
});
