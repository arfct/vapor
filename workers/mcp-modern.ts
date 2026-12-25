/**
 * `/mcp` for protocol revision 2026-07-28: no `initialize`, no session, every
 * request carrying its own version and client in `_meta`. This is what lets a
 * client hold `events/stream` open and hear about a comment as it is written.
 *
 * The SDK vapor uses predates the revision, so the envelope is handled here
 * and `tools/*` is passed to an ordinary McpServer in the same process.
 *
 * The response stream lives in the Worker, which is billed for CPU and not
 * for waiting. The document is told about it over a WebSocket it can sleep
 * behind; see DocumentAgent.eventsStream.
 */
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpError, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AgentError, AgentIdentity } from "../app/shared/agent-protocol";
import type { DocStub } from "../agents/mcp-tools";
import { EVENTS_CAPABILITIES, EVENTS_ERROR_CODES } from "../agents/events";
import {
  callEventsMethod,
  EVENTS_METHODS,
  parseParams,
  streamParams,
  unwrap,
  type EventsMethod,
} from "../agents/events-methods";

export const MODERN_PROTOCOL_VERSION = "2026-07-28";
/** Revisions the session server answers. Anything else dated is refused here, with what is supported. */
const SESSION_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const META = "io.modelcontextprotocol/";
const HEADER_MISMATCH = -32020;
const UNSUPPORTED_VERSION = -32022;

const HEARTBEAT_DEFAULT_MS = 30_000;
const HEARTBEAT_MIN_MS = 5_000;
const HEARTBEAT_MAX_MS = 60_000;

/** How long a client may reuse the tool and event lists, which only change on a deploy. */
const LIST_CACHE = { ttlMs: 5 * 60_000, cacheScope: "public" };

type RequestId = string | number;

/** What one request needs from vapor; a VaporServer, in production. */
export interface ModernVapor {
  /** With its tools registered and not yet connected. */
  server: McpServer;
  identity(): Promise<AgentIdentity>;
  getStub(docId: string): Promise<DocStub>;
}

export interface ModernDeps {
  serverInfo: Record<string, unknown>;
  instructions: string;
  /** Built per request, since the client's name arrives in the body. */
  vapor(clientName: string | undefined): ModernVapor;
  /** Opens the document's listener socket for a ticket from eventsStream. */
  openListener(docId: string, ticket: string): Promise<WebSocket | null>;
}

/** Whether a request to /mcp is for this handler and not the session server. */
export function isModernMcp(request: Request): boolean {
  const version = request.headers.get("MCP-Protocol-Version");
  return request.method === "POST" && version !== null && !SESSION_PROTOCOL_VERSIONS.includes(version);
}

const CORS = { "Access-Control-Allow-Origin": "*" };

function reply(message: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", ...message }), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS },
  });
}

function refuse(id: RequestId | undefined, status: number, code: number, message: string, data?: unknown): Response {
  return reply({ ...(id !== undefined ? { id } : {}), error: { code, message, ...(data !== undefined ? { data } : {}) } }, status);
}

/** A mirrored header's value, decoded from the Base64 form used for non-ASCII. */
export function decodeMirroredHeader(value: string | null): string | null {
  const encoded = value === null ? null : /^=\?base64\?(.*)\?=$/.exec(value);
  if (!encoded) return value;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(encoded[1]), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

export async function handleModernMcp(request: Request, deps: ModernDeps): Promise<Response> {
  let message: { id?: unknown; method?: unknown; params?: Record<string, unknown> };
  try {
    message = (await request.json()) as typeof message;
  } catch {
    return refuse(undefined, 400, -32700, "Parse error");
  }
  if (typeof message !== "object" || message === null || typeof message.method !== "string") {
    return refuse(undefined, 400, -32600, "Expected one JSON-RPC request");
  }
  const { method } = message;
  if (message.id === undefined) return new Response(null, { status: 202, headers: CORS });
  if (typeof message.id !== "string" && typeof message.id !== "number") {
    return refuse(undefined, 400, -32600, "id must be a string or a number");
  }
  const id = message.id;
  const params = message.params ?? {};
  const meta = (params._meta ?? {}) as Record<string, unknown>;

  const version = request.headers.get("MCP-Protocol-Version");
  if (version !== MODERN_PROTOCOL_VERSION) {
    return refuse(id, 400, UNSUPPORTED_VERSION, "Unsupported protocol version", {
      supported: [MODERN_PROTOCOL_VERSION, ...SESSION_PROTOCOL_VERSIONS],
      requested: version,
    });
  }
  const capabilities = meta[`${META}clientCapabilities`];
  if (typeof meta[`${META}protocolVersion`] !== "string" || typeof capabilities !== "object" || capabilities === null) {
    return refuse(id, 400, -32602, `_meta must carry ${META}protocolVersion and ${META}clientCapabilities`);
  }

  const named = method === "tools/call" || (method.startsWith("events/") && method !== "events/list");
  const mirrored: [string, unknown, string | null][] = [
    ["MCP-Protocol-Version", meta[`${META}protocolVersion`], version],
    ["Mcp-Method", method, request.headers.get("Mcp-Method")],
    ...(named ? [["Mcp-Name", params.name, decodeMirroredHeader(request.headers.get("Mcp-Name"))] as [string, unknown, string | null]] : []),
  ];
  for (const [header, expected, actual] of mirrored) {
    if (actual !== expected) {
      return refuse(id, 400, HEADER_MISMATCH, `Header mismatch: ${header} is ${JSON.stringify(actual)} and the body says ${JSON.stringify(expected)}`);
    }
  }

  const complete = (result: Record<string, unknown>) =>
    reply({
      id,
      result: {
        resultType: "complete",
        ...result,
        _meta: { ...(result._meta as object | undefined), [`${META}serverInfo`]: deps.serverInfo },
      },
    });
  const clientInfo = meta[`${META}clientInfo`] as { name?: unknown } | undefined;
  const vapor = () => deps.vapor(typeof clientInfo?.name === "string" ? clientInfo.name : undefined);

  try {
    if (method === "server/discover") {
      return complete({
        supportedVersions: [MODERN_PROTOCOL_VERSION],
        capabilities: { tools: {}, ...EVENTS_CAPABILITIES },
        instructions: deps.instructions,
        ...LIST_CACHE,
      });
    }
    if (method === "tools/list" || method === "tools/call") {
      const answer = await callServer(vapor().server, { jsonrpc: "2.0", id, method, params } as JSONRPCMessage);
      if ("error" in answer) return reply({ id, error: answer.error });
      return complete({ ...answer.result, ...(method === "tools/list" ? LIST_CACHE : {}) });
    }
    if (method === "events/stream") return await openStream(id, params, vapor(), deps);
    if ((EVENTS_METHODS as readonly string[]).includes(method)) {
      const v = vapor();
      const result = await callEventsMethod(method as EventsMethod, params, {
        dialect: "final",
        identity: () => v.identity(),
        getStub: (docId) => v.getStub(docId),
      });
      return complete({ ...result, ...(method === "events/list" ? LIST_CACHE : {}) });
    }
  } catch (err) {
    if (err instanceof McpError) return refuse(id, 200, err.code, err.message, err.data);
    console.error(`${method} failed:`, err);
    return refuse(id, 200, -32603, "Internal error");
  }
  return refuse(id, 404, -32601, "Method not found");
}

type Answer = { result: Record<string, unknown> } | { error: Record<string, unknown> };

/** One request to an McpServer that has no client: it answers without an `initialize`. */
async function callServer(server: McpServer, request: JSONRPCMessage): Promise<Answer> {
  const [client, transport] = InMemoryTransport.createLinkedPair();
  const answer = new Promise<Answer>((resolve) => {
    client.onmessage = (message) => {
      if ("result" in message || "error" in message) resolve(message as unknown as Answer);
    };
  });
  await server.connect(transport);
  await client.start();
  try {
    await client.send(request);
    return await answer;
  } finally {
    await client.close();
  }
}

async function openStream(
  id: RequestId,
  params: Record<string, unknown>,
  vapor: ModernVapor,
  deps: ModernDeps,
): Promise<Response> {
  const { name, arguments: a, cursor: from, maxAgeMs, heartbeatMs: suggested } = parseParams(streamParams, params);
  const stub = await vapor.getStub(a.doc_id);
  const opened = unwrap(
    "final",
    (await stub.eventsStream(await vapor.identity(), { name, cursor: from, maxAgeMs })) as
      | { ticket: string; cursor: string; truncated: boolean }
      | { error: AgentError },
  );
  const socket = await deps.openListener(a.doc_id, opened.ticket);
  if (!socket) throw new McpError(-32603, "Could not reach the document");

  const heartbeatMs = Math.min(Math.max(suggested ?? HEARTBEAT_DEFAULT_MS, HEARTBEAT_MIN_MS), HEARTBEAT_MAX_MS);
  const _meta = { [`${META}subscriptionId`]: id };
  const encoder = new TextEncoder();
  let cursor = opened.cursor;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let over = false;

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (message: Record<string, unknown>) =>
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ jsonrpc: "2.0", ...message })}\n\n`));
      const notify = (kind: string, fields: Record<string, unknown>) =>
        send({ method: `notifications/events/${kind}`, params: { ...fields, _meta } });
      const beat = () => {
        clearInterval(heartbeat);
        heartbeat = setInterval(() => notify("heartbeat", { cursor }), heartbeatMs);
      };
      const finish = (error?: Record<string, unknown>) => {
        if (over) return;
        over = true;
        clearInterval(heartbeat);
        if (error) notify("terminated", { error });
        send({ id, result: { resultType: "complete", _meta } });
        controller.close();
      };

      notify("active", { cursor, truncated: opened.truncated, heartbeatMs });
      beat();

      socket.addEventListener("message", (event) => {
        if (over || typeof event.data !== "string") return;
        // The Agents SDK greets every socket with frames of its own.
        const occurrence = (JSON.parse(event.data) as { occurrence?: { cursor: string } & Record<string, unknown> }).occurrence;
        if (!occurrence) return;
        cursor = occurrence.cursor;
        notify("event", occurrence);
        beat();
      });
      socket.addEventListener("close", (event) => {
        if (event.code === 4403) {
          finish({ code: EVENTS_ERROR_CODES.capability_denied, message: "Forbidden", data: { reason: "Access revoked" } });
        } else if (event.code === 1000) {
          finish({ code: EVENTS_ERROR_CODES.doc_not_found, message: "NotFound", data: { reason: "The document expired" } });
        } else {
          // Lost, as on a deploy. The client reconnects from its cursor.
          finish();
        }
      });
      socket.addEventListener("error", () => finish());
      // Nothing is delivered before this, so `active` is always first.
      socket.accept();
    },
    cancel() {
      over = true;
      clearInterval(heartbeat);
      socket.close(1000, "Client left");
    },
  });

  return new Response(body, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
      ...CORS,
    },
  });
}
