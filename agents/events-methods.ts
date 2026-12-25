/**
 * The `events/*` JSON-RPC methods, for both ways in: the session server that
 * `initialize` clients talk to (agents/mcp.ts) and the stateless one for
 * protocol 2026-07-28 (workers/mcp-modern.ts). They differ in error codes and
 * in what unsubscribing twice means, so each call says which it is.
 *
 * Imports nothing from the `agents` package, so it is testable in Vitest.
 */
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { AgentError, AgentIdentity } from "../app/shared/agent-protocol";
import { isValidDocumentId } from "../app/shared/constants";
import type { DocStub } from "./mcp-tools";
import { DRAFT_ERROR_CODES, EVENTS_DRAFT_META_KEY, EVENTS_DRAFT_VERSION, EVENTS_ERROR_CODES, eventCatalog } from "./events";

/** `draft` is the design sketch, which ChatGPT follows; `final` is SEP-3415. */
export type EventsDialect = "draft" | "final";

export interface EventsContext {
  dialect: EventsDialect;
  identity(): Promise<AgentIdentity>;
  getStub(docId: string): Promise<DocStub>;
}

export function eventsError(dialect: EventsDialect, error: AgentError): McpError {
  const codes = dialect === "final" ? EVENTS_ERROR_CODES : DRAFT_ERROR_CODES;
  return new McpError(codes[error.code] ?? -32603, error.message, error.data);
}

/** The value, or the document's error thrown as the JSON-RPC one. */
export function unwrap<T>(dialect: EventsDialect, result: T | { error: AgentError }): T {
  if (result && typeof result === "object" && "error" in result) {
    throw eventsError(dialect, (result as { error: AgentError }).error);
  }
  return result as T;
}

const subscription = {
  name: z.string(),
  arguments: z.object({ doc_id: z.string().refine(isValidDocumentId, "not a document id") }),
};
const replay = {
  cursor: z.string().nullable().optional(),
  maxAgeMs: z.number().int().nonnegative().optional(),
};

const pollParams = z.object({ ...subscription, ...replay, maxEvents: z.number().optional() });
const subscribeParams = z.object({
  ...subscription,
  ...replay,
  delivery: z.object({ mode: z.literal("webhook"), url: z.string(), secret: z.string() }),
  ttlMs: z.number().nullable().optional(),
});
const unsubscribeParams = z.object({ ...subscription, delivery: z.object({ url: z.string() }) });
export const streamParams = z.object({ ...subscription, ...replay, heartbeatMs: z.number().positive().optional() });

export function parseParams<T extends z.ZodType>(schema: T, params: unknown): z.infer<T> {
  const parsed = schema.safeParse(params);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw new McpError(-32602, `${issue.path.join(".") || "params"}: ${issue.message}`);
}

/** The methods answered with one result; `events/stream` is the transport's. */
export const EVENTS_METHODS = ["events/list", "events/poll", "events/subscribe", "events/unsubscribe"] as const;
export type EventsMethod = (typeof EVENTS_METHODS)[number];

export async function callEventsMethod(
  method: EventsMethod,
  params: unknown,
  ctx: EventsContext,
): Promise<Record<string, unknown>> {
  switch (method) {
    case "events/list": {
      // Streams need protocol 2026-07-28, so older clients are not offered them.
      const events =
        ctx.dialect === "final"
          ? eventCatalog()
          : eventCatalog().map((e) => ({ ...e, delivery: e.delivery.filter((mode) => mode !== "push") }));
      return { events, ...(ctx.dialect === "draft" ? { _meta: { [EVENTS_DRAFT_META_KEY]: EVENTS_DRAFT_VERSION } } : {}) };
    }
    case "events/poll": {
      const { name, arguments: a, cursor, maxAgeMs, maxEvents } = parseParams(pollParams, params);
      const stub = await ctx.getStub(a.doc_id);
      const result = await stub.eventsPoll(await ctx.identity(), { name, cursor, maxAgeMs, maxEvents, fromNow: true });
      return unwrap(ctx.dialect, result) as Record<string, unknown>;
    }
    case "events/subscribe": {
      const { name, arguments: a, delivery, cursor, maxAgeMs, ttlMs } = parseParams(subscribeParams, params);
      const stub = await ctx.getStub(a.doc_id);
      const result = await stub.eventsSubscribe(await ctx.identity(), {
        name,
        url: delivery.url,
        secret: delivery.secret,
        cursor,
        maxAgeMs,
        ttlMs,
      });
      return unwrap(ctx.dialect, result) as Record<string, unknown>;
    }
    case "events/unsubscribe": {
      const { name, arguments: a, delivery } = parseParams(unsubscribeParams, params);
      const stub = await ctx.getStub(a.doc_id);
      const result = (await stub.eventsUnsubscribe(await ctx.identity(), { name, url: delivery.url })) as
        | { ok: true }
        | { error: AgentError };
      // ChatGPT asks for this to be idempotent; SEP-3415 for NotFound.
      if (ctx.dialect === "draft" && "error" in result && result.error.code === "not_found") return {};
      unwrap(ctx.dialect, result);
      return {};
    }
  }
}
