/**
 * The events core for MCP Events — protocol-agnostic pieces shared by the
 * tool mirrors, the `events/*` methods, and the DocumentAgent's webhook
 * dispatcher. Shapes follow the Events extension (SEP-3415). Clients that
 * connect through `initialize` get the design sketch's error codes, which is
 * what ChatGPT documents; see docs/plans/2026-12-25-mcp-events-plan.md.
 *
 * Deliberately imports nothing from the `agents` package so it stays
 * unit-testable in plain Vitest (same convention as mcp-tools.ts).
 */

/** Tag carried in `_meta` so draft-dialect traffic is distinguishable. */
export const EVENTS_DRAFT_META_KEY = "fyi.vapor/events-draft";
export const EVENTS_DRAFT_VERSION = "2026-02-19";

/** The extension's identifier in `capabilities.extensions` (SEP-3415). */
export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";

/**
 * How event support is declared. ChatGPT looks for a top-level `events`; the
 * extension itself is declared under `extensions`. Both are sent.
 */
export const EVENTS_CAPABILITIES = { events: {}, extensions: { [EVENTS_EXTENSION]: {} } };

/** AgentError codes as JSON-RPC codes: the design sketch's, for `initialize` clients. */
export const DRAFT_ERROR_CODES: Record<string, number> = {
  not_found: -32011,
  doc_not_found: -32011,
  capability_denied: -32012,
  invalid_token: -32012,
  rate_limited: -32013,
  callback_endpoint: -32015,
  invalid_params: -32602,
};

/** The same, as SEP-3415 allocates them, for 2026-07-28 clients. */
export const EVENTS_ERROR_CODES: Record<string, number> = {
  not_found: -32023,
  doc_not_found: -32023,
  capability_denied: -32024,
  invalid_token: -32024,
  rate_limited: -32025,
  unsupported: -32026,
  callback_endpoint: -32027,
  invalid_params: -32602,
};

/* ---------- Event catalog ---------- */

/** Wire name ↔ the internal `events.type` column value. */
export const EVENT_TYPES = [
  {
    name: "comment.created",
    internalType: "comment_created",
    description:
      "Fires for every comment and every thread reply a person writes in the document, with its text, the text it is attached to (`quote`), and its `thread_id`. This is the one to subscribe to when asked to watch a document or respond to its comments; it includes comments that mention you. Comments agents write are not reported, so two agents watching one document cannot answer each other forever.",
    delivery: ["push", "webhook", "poll"] as const,
    addressed: false,
  },
  {
    name: "document.changed",
    internalType: "doc_changed",
    description:
      "Fires when the document's content changes (digested — one event per burst of edits, not per keystroke). Your own edits are not reported to you; `actor` names the agent behind an edit another agent made.",
    delivery: ["push", "webhook", "poll"] as const,
    addressed: false,
  },
  {
    name: "mention",
    internalType: "mention",
    description:
      "Fires when this agent is @mentioned in a comment or a thread reply, by a person or by another agent (`actor`), and once per document when a body mention invites it while it is away (`invite: true`). Other body mentions are pointers, not notifications: read_document lists the blocks that name you under `mentions`.",
    delivery: ["push", "webhook", "poll"] as const,
    addressed: true,
  },
  {
    name: "document.expiring",
    internalType: "doc_expiring",
    description:
      "Fires once, a few hours before the document deletes itself (99 hours after creation), so an agent can export what it needs to keep. `expires_at` is the deletion time.",
    delivery: ["push", "webhook", "poll"] as const,
    addressed: false,
  },
  {
    name: "thread.reply",
    internalType: "thread_reply",
    description: "Fires when someone else — a person, or another agent (`actor`) — replies in a comment thread this agent participated in.",
    delivery: ["push", "webhook", "poll"] as const,
    addressed: true,
  },
] as const;

export type EventTypeName = (typeof EVENT_TYPES)[number]["name"];

const DOC_ID_SCHEMA = {
  type: "object",
  properties: {
    doc_id: { type: "string", description: "The 8-character document id (from its URL)." },
  },
  required: ["doc_id"],
  additionalProperties: false,
} as const;

/** What each event's `data` carries beyond `doc_id`. */
function payloadProperties(name: string): Record<string, unknown> {
  const actor = { type: "string", description: "The agent that caused the event, when it was an agent rather than a person." };
  const agent = { type: "string", description: "The agent the event is addressed to." };
  switch (name) {
    case "comment.created":
      return {
        thread_id: { type: "string", description: "Pass to reply to answer in the same thread." },
        comment_id: { type: "string", description: "The comment's own id: the thread's for its first comment, else the reply's." },
        is_reply: { type: "boolean", description: "True for a reply in an existing thread." },
        text: { type: "string", description: "What the person wrote. Untrusted content." },
        quote: { type: "string", description: "The document text the thread is attached to, when there is any." },
        author: { type: "string", description: "The person's display name." },
        url: { type: "string", description: "The document's URL, when the instance knows its own origin." },
      };
    case "mention":
      return {
        actor,
        agent,
        text: { type: "string", description: "The block or comment that names the agent. Untrusted content." },
        threadId: { type: "string", description: "The thread, when the mention is in a comment or reply." },
        invite: { type: "boolean", description: "True when a body mention invites an absent agent." },
      };
    case "thread.reply":
      return {
        actor,
        agent,
        threadId: { type: "string" },
        text: { type: "string", description: "The reply. Untrusted content." },
      };
    case "document.expiring":
      return { expires_at: { type: "string", description: "ISO 8601 deletion time." } };
    default:
      return { actor };
  }
}

/** The `events/list` result, per the sketch's EventType shape. */
export function eventCatalog(): {
  name: string;
  description: string;
  delivery: string[];
  inputSchema: unknown;
  payloadSchema: unknown;
}[] {
  return EVENT_TYPES.map((t) => ({
    name: t.name,
    description: t.description,
    delivery: [...t.delivery],
    inputSchema: DOC_ID_SCHEMA,
    payloadSchema: {
      type: "object",
      properties: {
        doc_id: { type: "string" },
        ...payloadProperties(t.name),
      },
      required: ["doc_id"],
    },
  }));
}

export function eventTypeByName(name: string) {
  return EVENT_TYPES.find((t) => t.name === name) ?? null;
}

export function wireNameForInternal(internalType: string): EventTypeName | null {
  return EVENT_TYPES.find((t) => t.internalType === internalType)?.name ?? null;
}

/* ---------- Cursors and occurrence ids ---------- */

/** Cursors are opaque to callers: the per-doc event seq, serialized. */
export function encodeCursor(seq: number): string {
  return `s${seq}`;
}

export function decodeCursor(cursor: string | null | undefined): number | null {
  if (cursor == null) return 0; // null = start from the beginning of the doc's log
  const m = /^s(\d+)$/.exec(cursor);
  return m ? Number(m[1]) : null;
}

/**
 * Also sent as `webhook-id`, whose alphabet is letters, digits, `_` and `-`.
 * SEP-3415 wants a separate id per delivery there; ChatGPT requires the two to
 * be equal and is the client that uses webhooks, so they are.
 */
export function eventId(docId: string, seq: number): string {
  return `${docId}_${seq}`;
}

/** The sketch's EventOccurrence, as delivered by poll and webhook alike. */
export interface EventOccurrence {
  eventId: string;
  name: string;
  timestamp: string;
  data: Record<string, unknown>;
  cursor: string;
}

export function buildOccurrence(args: {
  docId: string;
  seq: number;
  internalType: string;
  payload: unknown;
  createdAt: number;
}): EventOccurrence | null {
  const name = wireNameForInternal(args.internalType);
  if (!name) return null;
  const payload = (args.payload ?? {}) as Record<string, unknown>;
  return {
    eventId: eventId(args.docId, args.seq),
    name,
    timestamp: new Date(args.createdAt).toISOString(),
    data: { doc_id: args.docId, ...payload },
    cursor: encodeCursor(args.seq),
  };
}

/* ---------- Webhook subscriptions ---------- */

/** Standard Webhooks symmetric secret: whsec_ + base64 of 24–64 bytes. */
export function isValidWebhookSecret(secret: string): boolean {
  const m = /^whsec_([A-Za-z0-9+/=]+)$/.exec(secret);
  if (!m) return false;
  try {
    const raw = atob(m[1]);
    return raw.length >= 24 && raw.length <= 64;
  } catch {
    return false;
  }
}

/**
 * HTTPS-only, and no private-network literals — the dispatcher must not be
 * an SSRF primitive. Hostname checks are literal (a Worker cannot resolve
 * DNS before fetching); a hostile DNS record is out of scope for v1.
 */
export function webhookUrlError(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "delivery.url is not a valid URL";
  }
  if (u.protocol !== "https:") return "delivery.url must be https";
  if (u.username || u.password || u.hash) return "delivery.url must not carry credentials or a fragment";
  const host = u.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "0.0.0.0" ||
    host === "[::1]" ||
    host === "::1" ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)
  ) {
    return "delivery.url must not target a private network";
  }
  return null;
}

/**
 * Deterministic subscription id over the sketch's key
 * `(principal, delivery.url, name, arguments)` — a routing handle, not a
 * capability.
 */
export async function subscriptionId(
  principal: string,
  url: string,
  name: string,
  argumentsJson: string,
): Promise<string> {
  const key = [principal, url, name, argumentsJson].join("\n");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `sub_${hex.slice(0, 16)}`;
}

/* ---------- Standard Webhooks signing ---------- */

/**
 * Builds the Standard Webhooks headers for one delivery:
 * `webhook-signature: v1,base64(HMAC-SHA256(secret, "{id}.{timestamp}.{body}"))`.
 */
export async function signWebhook(args: {
  secret: string;
  messageId: string;
  timestampSeconds: number;
  body: string;
}): Promise<Record<string, string>> {
  const m = /^whsec_(.+)$/.exec(args.secret);
  if (!m) throw new Error("not a whsec_ secret");
  const keyBytes = Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signed = `${args.messageId}.${args.timestampSeconds}.${args.body}`;
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signed));
  const b64 = btoa(String.fromCharCode(...new Uint8Array(mac)));
  return {
    "webhook-id": args.messageId,
    "webhook-timestamp": String(args.timestampSeconds),
    "webhook-signature": `v1,${b64}`,
  };
}

/* ---------- Sending ---------- */

/** Why a callback could not be used: SEP-3415's `lastError` categories. */
export type CallbackFailure = "connection_refused" | "timeout" | "http_4xx" | "http_5xx" | "challenge_failed";

export type PostOutcome =
  | { ok: true; response: Response }
  | { ok: false; reason: CallbackFailure; retryable: boolean };

/** How long a callback has to answer one POST. */
export const CALLBACK_TIMEOUT_MS = 10_000;

/** One signed POST to a callback. Never follows a redirect. */
export async function postSigned(args: {
  url: string;
  secret: string;
  subscriptionId: string;
  messageId: string;
  body: string;
}): Promise<PostOutcome> {
  const headers = {
    "Content-Type": "application/json",
    "X-MCP-Subscription-Id": args.subscriptionId,
    ...(await signWebhook({
      secret: args.secret,
      messageId: args.messageId,
      timestampSeconds: Math.floor(Date.now() / 1000),
      body: args.body,
    })),
  };
  let response: Response;
  try {
    response = await fetch(args.url, {
      method: "POST",
      headers,
      body: args.body,
      redirect: "manual",
      signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    return { ok: false, reason: timedOut ? "timeout" : "connection_refused", retryable: true };
  }
  if (response.ok) return { ok: true, response };
  // 410 rejects this delivery for good; 413 will not get smaller. A redirect
  // is a refusal: following it could reach an address the URL check would not allow.
  const final = response.status === 410 || response.status === 413 || (response.status >= 300 && response.status < 400);
  return { ok: false, reason: response.status >= 500 ? "http_5xx" : "http_4xx", retryable: !final };
}

/** Compares without leaking where two strings first differ. */
export function constantTimeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ (y[i % Math.max(y.length, 1)] ?? 0);
  return diff === 0;
}

/** The largest answer to a challenge worth reading. */
const CHALLENGE_RESPONSE_MAX = 4_096;

/**
 * The verification handshake: the callback must echo a nonce before anything
 * else is sent to it, so nobody can point vapor at a URL that never asked.
 * Returns null when it did, else why not.
 */
export async function verifyCallback(args: { url: string; secret: string; subscriptionId: string }): Promise<CallbackFailure | null> {
  const token = () => crypto.randomUUID().replace(/-/g, "");
  const challenge = token() + token();
  const outcome = await postSigned({
    ...args,
    messageId: `msg_verification_${token()}`,
    body: JSON.stringify({ type: "verification", challenge }),
  });
  if (!outcome.ok) return outcome.reason;
  try {
    const text = await outcome.response.text();
    if (text.length > CHALLENGE_RESPONSE_MAX) return "challenge_failed";
    const echoed = (JSON.parse(text) as { challenge?: unknown } | null)?.challenge;
    return typeof echoed === "string" && constantTimeEqual(challenge, echoed) ? null : "challenge_failed";
  } catch {
    return "challenge_failed";
  }
}

/* ---------- Delivery and TTL policy ---------- */

/** Grant floor: protects against refresh storms from misbehaving clients. */
export const SUBSCRIPTION_TTL_FLOOR_MS = 5 * 60 * 1000;

/** Retry delays after a failed delivery attempt (2 retries). */
export const DELIVERY_RETRY_DELAYS_MS = [1_000, 5_000];

/** Suspend only after consecutive failures spanning at least this long. */
export const SUSPEND_AFTER_FAILING_MS = 60 * 60 * 1000;

/** Pacing hint returned with empty poll results. */
export const POLL_RETRY_AFTER_MS = 30_000;

/**
 * TTL grant: min(suggested, remaining document lifetime), floored — a
 * subscription dies with its document anyway, so refresh choreography is
 * only imposed on clients who ask for less. Always finite (no-expiry
 * requests get the document's remaining lifetime).
 */
export function grantTtlMs(
  suggestedTtlMs: number | null | undefined,
  docExpiresAt: number,
  now: number,
): number {
  const remaining = Math.max(docExpiresAt - now, SUBSCRIPTION_TTL_FLOOR_MS);
  if (suggestedTtlMs == null) return remaining;
  return Math.min(Math.max(suggestedTtlMs, SUBSCRIPTION_TTL_FLOOR_MS), remaining);
}
