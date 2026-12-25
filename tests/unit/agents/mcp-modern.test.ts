/**
 * workers/mcp-modern.ts: the 2026-07-28 envelope on /mcp, with a real
 * McpServer behind tools/* and fakes for the document and its socket.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AgentIdentity } from "~/shared/agent-protocol";
import type { DocStub } from "../../../agents/mcp-tools";
import { decodeMirroredHeader, handleModernMcp, isModernMcp } from "../../../workers/mcp-modern";

const VERSION = "2026-07-28";
const DOC = "abcd2345";
const identity = { kind: "principal", id: "p", name: "ada", owner: "p", caps: [] } as AgentIdentity;

class FakeSocket extends EventTarget {
  accepted = false;
  closed = false;
  accept() { this.accepted = true; }
  close() { this.closed = true; }
  say(data: unknown) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) })); }
  end(code: number) { this.dispatchEvent(Object.assign(new Event("close"), { code })); }
}

function setup(stub: Record<string, unknown> = {}) {
  const socket = new FakeSocket();
  const names: (string | undefined)[] = [];
  const deps = {
    serverInfo: { name: "vapor", version: "1" },
    instructions: "hello",
    vapor: (clientName: string | undefined) => {
      names.push(clientName);
      const server = new McpServer({ name: "vapor", version: "1" });
      server.registerTool("ping", { description: "p" }, async () => ({ content: [{ type: "text", text: "pong" }] }));
      return { server, identity: async () => identity, getStub: async () => stub as unknown as DocStub };
    },
    openListener: vi.fn(async () => socket as unknown as WebSocket),
  };
  const call = (method: string, params: Record<string, unknown> = {}, headers: Record<string, string | null> = {}, meta: Record<string, unknown> = {}) => {
    const h = new Headers({ "MCP-Protocol-Version": VERSION, "Mcp-Method": method });
    if (typeof params.name === "string") h.set("Mcp-Name", params.name);
    for (const [k, v] of Object.entries(headers)) if (v === null) h.delete(k); else h.set(k, v);
    const _meta = {
      "io.modelcontextprotocol/protocolVersion": VERSION,
      "io.modelcontextprotocol/clientInfo": { name: "claude-code", version: "2" },
      "io.modelcontextprotocol/clientCapabilities": {},
      ...meta,
    };
    return handleModernMcp(
      new Request("https://v.example/mcp", { method: "POST", headers: h, body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params: { ...params, _meta } }) }),
      deps,
    );
  };
  return { call, deps, names, socket };
}

const read = async (r: Response) => (await r.json()) as { id?: unknown; result?: Record<string, unknown>; error?: { code: number; data?: unknown } };

describe("which requests are its own", () => {
  const post = (version?: string, method = "POST") =>
    isModernMcp(new Request("https://v.example/mcp", { method, headers: version ? { "MCP-Protocol-Version": version } : {} }));
  it("takes the new revision and leaves sessions alone", () => {
    expect(post(VERSION)).toBe(true);
    expect(post("2099-01-01")).toBe(true);
    for (const v of [undefined, "2025-03-26", "2025-06-18", "2025-11-25"]) expect(post(v)).toBe(false);
    expect(post(VERSION, "GET")).toBe(false);
  });
});

describe("the envelope", () => {
  it("discovers with both ways of declaring events", async () => {
    const { call } = setup();
    expect((await read(await call("server/discover"))).result).toMatchObject({
      resultType: "complete",
      supportedVersions: [VERSION],
      capabilities: { tools: {}, events: {}, extensions: { "io.modelcontextprotocol/events": {} } },
      ttlMs: expect.any(Number),
      cacheScope: "public",
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "vapor" } },
    });
  });

  it("refuses an unknown version with the ones it has", async () => {
    const res = await setup().call("server/discover", {}, { "MCP-Protocol-Version": "2099-01-01" });
    expect(res.status).toBe(400);
    expect((await read(res)).error).toMatchObject({ code: -32022, data: { supported: expect.arrayContaining([VERSION]), requested: "2099-01-01" } });
  });

  it("refuses headers that disagree with the body, and missing metadata", async () => {
    const { call } = setup();
    const cases: [Promise<Response>, number][] = [
      [call("tools/call", { name: "ping" }, { "Mcp-Name": "other" }), -32020],
      [call("tools/call", { name: "ping" }, { "Mcp-Name": null }), -32020],
      [call("tools/list", {}, { "Mcp-Method": null }), -32020],
      [call("tools/list", {}, {}, { "io.modelcontextprotocol/protocolVersion": "2025-11-25" }), -32020],
      [call("tools/list", {}, {}, { "io.modelcontextprotocol/clientCapabilities": undefined }), -32602],
    ];
    for (const [pending, code] of cases) {
      const res = await pending;
      expect(res.status).toBe(400);
      expect((await read(res)).error?.code).toBe(code);
    }
  });

  it("answers 404 for an unknown method and 202 for a notification", async () => {
    const { call, deps } = setup();
    expect((await call("resources/list")).status).toBe(404);
    const note = new Request("https://v.example/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", method: "x" }) });
    expect((await handleModernMcp(note, deps)).status).toBe(202);
  });

  it("decodes the Base64 form of a mirrored header", () => {
    expect(decodeMirroredHeader("plain")).toBe("plain");
    expect(decodeMirroredHeader("=?base64?SGVsbG8sIOS4lueVjA==?=")).toBe("Hello, 世界");
    expect(decodeMirroredHeader("=?base64?%%%?=")).toBeNull();
    expect(decodeMirroredHeader(null)).toBeNull();
  });
});

describe("tools and one-shot event methods", () => {
  it("runs tools as the client named in the request, with no session", async () => {
    const { call, names } = setup();
    expect((await read(await call("tools/list"))).result).toMatchObject({ resultType: "complete", tools: [{ name: "ping" }], cacheScope: "public" });
    expect((await read(await call("tools/call", { name: "ping", arguments: {} }))).result).toMatchObject({ content: [{ text: "pong" }] });
    expect(names).toEqual(["claude-code", "claude-code"]);
  });

  it("uses the final error codes and rejects arguments that are not a document", async () => {
    const eventsPoll = vi.fn(async () => ({ error: { code: "not_found", message: "?" } }));
    const { call } = setup({ eventsPoll });
    expect((await read(await call("events/poll", { name: "x", arguments: { doc_id: DOC } }))).error?.code).toBe(-32023);
    expect((await read(await call("events/poll", { name: "x", arguments: { doc_id: "nope" } }))).error?.code).toBe(-32602);
    expect(eventsPoll).toHaveBeenCalledTimes(1);
  });
});

describe("events/stream", () => {
  afterEach(() => vi.useRealTimers());

  const eventsStream = vi.fn(async () => ({ ticket: "tk", cursor: "s4", truncated: false }) as unknown);
  async function open(params: Record<string, unknown> = {}) {
    const s = setup({ eventsStream });
    const res = await s.call("events/stream", { name: "comment.created", arguments: { doc_id: DOC }, ...params });
    const reader = res.body!.getReader();
    const next = async () => {
      const { value, done } = await reader.read();
      return done ? null : (JSON.parse(new TextDecoder().decode(value).replace(/^data: /, "")) as Record<string, unknown>);
    };
    return { ...s, res, reader, next };
  }
  const _meta = { "io.modelcontextprotocol/subscriptionId": 7 };

  it("confirms, delivers, and keeps the cursor on heartbeats", async () => {
    vi.useFakeTimers();
    const { res, next, socket, deps } = await open({ heartbeatMs: 10 });
    expect(res.headers.get("Content-Type")).toBe("text/event-stream");
    expect(deps.openListener).toHaveBeenCalledWith(DOC, "tk");
    expect(socket.accepted).toBe(true);
    expect(await next()).toMatchObject({ method: "notifications/events/active", params: { cursor: "s4", heartbeatMs: 5000, _meta } });
    socket.say({ type: "cf_agent_identity" });
    socket.say({ occurrence: { eventId: "e", name: "comment.created", data: { text: "Hi" }, cursor: "s5" } });
    expect(await next()).toMatchObject({ method: "notifications/events/event", params: { data: { text: "Hi" }, cursor: "s5", _meta } });
    vi.advanceTimersByTime(5_000);
    expect(await next()).toMatchObject({ method: "notifications/events/heartbeat", params: { cursor: "s5", _meta } });
  });

  it.each([
    [4403, -32024],
    [1000, -32023],
    [1006, null],
  ])("closing the socket with %i ends the stream", async (close, code) => {
    const { next, socket } = await open();
    await next();
    socket.end(close);
    if (code !== null) expect(await next()).toMatchObject({ method: "notifications/events/terminated", params: { error: { code } } });
    expect(await next()).toEqual({ jsonrpc: "2.0", id: 7, result: { resultType: "complete", _meta } });
    expect(await next()).toBeNull();
  });

  it("closes the document's socket when the client leaves", async () => {
    const { reader, socket } = await open();
    await reader.cancel();
    expect(socket.closed).toBe(true);
  });

  it("answers a refusal with an error and no stream", async () => {
    eventsStream.mockResolvedValueOnce({ error: { code: "doc_not_found", message: "gone" } });
    const s = setup({ eventsStream });
    const res = await s.call("events/stream", { name: "mention", arguments: { doc_id: DOC } });
    expect((await read(res)).error?.code).toBe(-32023);
    expect(s.deps.openListener).not.toHaveBeenCalled();
  });
});
