/**
 * DocumentAgent integration tests.
 *
 * Tests the actual DocumentAgent code with a mocked Agent base class.
 * The agents SDK uses cloudflare: protocol imports, so we mock the base
 * class and test lifecycle methods (onConnect, onMessage, onClose,
 * onRequest, alarm) directly.
 *
 * For Yjs sync tests, real Y.Doc clients exchange messages through the
 * actual agent code — testing the sync relay, SQL persistence, and
 * awareness propagation end-to-end.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as Y from "yjs";
import * as awarenessProtocol from "y-protocols/awareness";
import { DOCUMENT_TTL_MS, DOC_FORMAT_VERSION } from "~/shared/constants";
import { threadIdForComment } from "~/shared/thread-id";
import { YjsProvider } from "~/lib/yjs-provider";
import { MAX_AGENTS_PER_DOC, type AgentCapability, type AgentIdentity } from "~/shared/agent-protocol";
import { yDocToMarkdown } from "~/shared/rich-markdown";
import { RATE_LIMITS } from "~/shared/rate-limit-policy";
import type { ThreadData } from "~/shared/types";
import type { WakeEvent } from "~/shared/wake-policy";

/* ------------------------------------------------------------------ */
/*  Mock Agent base class                                              */
/* ------------------------------------------------------------------ */

let mockSqlStore: Map<string, ArrayBuffer>;
let mockConnectionMap: Map<string, MockConnection>;
let mockSetAlarm: ReturnType<typeof vi.fn>;
/**
 * Generic in-memory table store for tables other than `doc_state`
 * (currently `roster`, `performances`, `events`).
 * Keyed by table name -> array of row objects. Query-shaped, not a real
 * SQL engine: it pattern-matches the exact INSERT/SELECT/UPDATE/DELETE
 * forms the DO code uses, mirroring the `doc_state` fake above.
 */
let mockTables: Map<string, Array<Record<string, unknown>>>;

vi.mock("agents", () => ({
  Agent: class MockAgent {
    name = "test-doc";
    env = {};
    ctx = {
      storage: {
        get setAlarm() {
          return mockSetAlarm;
        },
      },
    };

    // Captured by reference at construction time (not a live binding to the
    // outer `let`), so each `new MockAgent()` gets whatever store the
    // module-level variables currently point to. The default `beforeEach`
    // creates one agent per test, so this is transparent there. Tests that
    // need several independent documents in a single test (agent-mutation
    // tests) reassign the module-level maps to fresh ones immediately
    // before constructing each additional agent, so its captured
    // references never alias an earlier agent's store. Conversely, the
    // "restore from persisted state" test constructs a second agent
    // *without* reassigning the maps in between, so it deliberately
    // shares the first agent's store (simulating a DO reload).
    private _sqlStore = mockSqlStore;
    private _tables = mockTables;
    private _connections = mockConnectionMap;

    sql(strings: TemplateStringsArray, ...values: unknown[]) {
      const raw = strings.join("$");
      const query = raw.toLowerCase().trim();

      if (query.includes("create table")) return [];

      if (query.includes("delete from doc_state")) {
        this._sqlStore.clear();
        return [];
      }

      if (query.includes("select") && query.includes("from doc_state")) {
        const match = query.match(/key\s*=\s*'(\w+)'/);
        if (match) {
          const buf = this._sqlStore.get(match[1]);
          if (buf) return [{ value: buf }];
        }
        return [];
      }

      if (query.includes("insert into doc_state")) {
        const match = query.match(/values\s*\(\s*'(\w+)'/i);
        if (match) {
          const val = values[0];
          if (val instanceof Uint8Array) {
            this._sqlStore.set(
              match[1],
              val.buffer.slice(val.byteOffset, val.byteOffset + val.byteLength),
            );
          }
        }
        return [];
      }

      // Generic table store, matched by table name in the query.
      const tableMatch = /(?:from|into|update)\s+(\w+)/.exec(query);
      if (tableMatch) {
        const table = tableMatch[1];
        if (!this._tables.has(table)) this._tables.set(table, []);
        const rows = this._tables.get(table)!;

        if (query.startsWith("insert into")) {
          const colsMatch = /\(([^)]+)\)\s*values/i.exec(raw);
          if (colsMatch) {
            const cols = colsMatch[1].split(",").map((c) => c.trim());
            const row: Record<string, unknown> = {};
            cols.forEach((col, i) => {
              row[col] = values[i];
            });
            // `events.seq` is an AUTOINCREMENT primary key the real schema
            // assigns; the DO code never supplies it explicitly (see
            // recordEvent), so synthesize a monotonically increasing one
            // here, matching real SQLite's behavior closely enough for
            // "insert then query by seq" tests.
            if ((table === "events" || table === "block_changes") && !("seq" in row)) {
              const maxSeq = rows.reduce((m, r) => Math.max(m, (r.seq as number) ?? 0), 0);
              row.seq = maxSeq + 1;
            }
            // Real SQLite rejects a duplicate PRIMARY KEY / UNIQUE value with
            // a constraint error, and code that assumes ids are free (e.g.
            // the performance-queue id counter resetting after an eviction
            // that left rows behind) is only wrong if the fake enforces that
            // too. Mirror the two constraints the schema actually declares
            // and the DO code actually supplies values for.
            const constrained: Record<string, string> = {
              performances: "id",
              roster: "name",
            };
            const uniqueCol = constrained[table];
            if (uniqueCol && rows.some((r) => r[uniqueCol] === row[uniqueCol])) {
              throw new Error(
                `UNIQUE constraint failed: ${table}.${uniqueCol} (${String(row[uniqueCol])})`,
              );
            }
            rows.push(row);
          }
          return [];
        }

        if (query.startsWith("update")) {
          const setMatch = /set\s+(\w+)\s*=/i.exec(raw);
          const whereMatch = /where\s+(\w+)\s*=/i.exec(raw);
          if (setMatch && whereMatch) {
            const [setVal, whereVal] = values;
            for (const row of rows) {
              if (row[whereMatch[1]] === whereVal) row[setMatch[1]] = setVal;
            }
          }
          return [];
        }

        if (query.startsWith("delete from")) {
          // Equality, and the `seq < ?` form the block_changes trim uses.
          const whereMatch = /where\s+(\w+)\s*(=|<|>)\s*/i.exec(raw);
          if (whereMatch) {
            const [, col, op] = whereMatch;
            const whereVal = values[0];
            this._tables.set(
              table,
              rows.filter((row) =>
                op === "<"
                  ? !((row[col] as number) < (whereVal as number))
                  : op === ">"
                    ? !((row[col] as number) > (whereVal as number))
                    : row[col] !== whereVal,
              ),
            );
          } else {
            this._tables.set(table, []);
          }
          return [];
        }

        if (query.startsWith("select")) {
          // Supports plain equality (`col = ?`) and, for the events cursor
          // query, a strictly-greater comparison (`seq > ?`).
          const whereMatch = /where\s+(\w+)\s*(=|>)\s*/i.exec(raw);
          let result = rows;
          if (whereMatch) {
            const [, col, op] = whereMatch;
            result = rows.filter((row) =>
              op === ">" ? (row[col] as number) > (values[0] as number) : row[col] === values[0],
            );
          }

          const orderMatch = /order by\s+(\w+)/i.exec(raw);
          if (orderMatch) {
            const col = orderMatch[1];
            result = [...result].sort((a, b) => {
              const av = a[col] as number;
              const bv = b[col] as number;
              return av < bv ? -1 : av > bv ? 1 : 0;
            });
          }

          return result.map((row) => ({ ...row }));
        }
      }

      return [];
    }

    getConnections() {
      return this._connections.values();
    }
  },
}));

/* ------------------------------------------------------------------ */
/*  Mock Connection (server-side WebSocket handle)                     */
/* ------------------------------------------------------------------ */

class MockConnection {
  id: string;
  closed = false;
  closeCode?: number;
  closeReason?: string;
  onSend?: (data: Uint8Array) => void;

  constructor(id: string) {
    this.id = id;
  }

  send(data: ArrayBuffer | Uint8Array) {
    const bytes =
      data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data);
    this.onSend?.(bytes);
  }

  close(code?: number, reason?: string) {
    this.closed = true;
    this.closeCode = code;
    this.closeReason = reason;
  }
}

/* ------------------------------------------------------------------ */
/*  Mock Socket (client-side WebSocket)                                */
/* ------------------------------------------------------------------ */

class MockSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readyState = MockSocket.OPEN;
  binaryType = "blob";
  sent: Uint8Array[] = [];
  onSend?: (data: Uint8Array) => void;

  send(data: Uint8Array | ArrayBuffer) {
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
    this.sent.push(bytes);
    this.onSend?.(bytes);
  }

  close() {
    this.readyState = MockSocket.CLOSED;
    this.dispatchEvent(new Event("close"));
  }

  receiveMessage(data: Uint8Array) {
    const copy = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    this.dispatchEvent(new MessageEvent("message", { data: copy }));
  }
}

Object.defineProperty(MockSocket.prototype, "OPEN", { value: 1 });
Object.defineProperty(MockSocket.prototype, "CONNECTING", { value: 0 });

/* ------------------------------------------------------------------ */
/*  Tests                                                              */
/* ------------------------------------------------------------------ */

describe("DocumentAgent", () => {
  let DocumentAgent: typeof import("../../../agents/document").default;
  let agent: InstanceType<typeof DocumentAgent>;
  let nextConnId: number;

  beforeEach(async () => {
    vi.stubGlobal("WebSocket", MockSocket);
    mockSqlStore = new Map();
    mockConnectionMap = new Map();
    mockTables = new Map();
    mockSetAlarm = vi.fn();
    nextConnId = 1;

    const mod = await import("../../../agents/document");
    DocumentAgent = mod.default;
    agent = new DocumentAgent({} as never, {} as never);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /* ---- Helpers ---- */

  /** Create a bare MockConnection registered in the connection map. */
  function createConnection(): MockConnection {
    const conn = new MockConnection(`conn-${nextConnId++}`);
    mockConnectionMap.set(conn.id, conn);
    return conn;
  }

  /**
   * Builds a verified `AgentIdentity` to pass as the first argument to any
   * agent RPC. Enrollment is implicit — the first RPC call for a given
   * `id` creates its roster row (name from `name`, owner from `owner`,
   * capabilities from `caps`). Distinct `id` values are what separate
   * roster entries; give collaborating "agents" in the same test distinct
   * ids even when they share a display `name`.
   */
  function identity(over: Partial<AgentIdentity> = {}): AgentIdentity {
    return {
      kind: "principal",
      id: "email:a@x.com",
      name: "scribe",
      owner: "email:a@x.com",
      caps: ["suggest", "comment", "write"],
      ...over,
    };
  }

  /**
   * Create a new DocumentAgent backed by its own fresh, isolated SQL store
   * — simulating a distinct document (distinct Durable Object instance)
   * rather than the single `agent` from `beforeEach`. See the MockAgent
   * comment above for how isolation is achieved.
   */
  function makeAgent(): InstanceType<typeof DocumentAgent> {
    mockSqlStore = new Map();
    mockTables = new Map();
    mockConnectionMap = new Map();
    return new DocumentAgent({} as never, {} as never);
  }

  /**
   * Connect a full Yjs client through the agent.
   *
   * Wiring:
   *   agent sends → connection.send → socket.receiveMessage → YjsProvider
   *   YjsProvider sends → socket.send → agent.onMessage
   */
  function connectYjsClient(targetAgent = agent) {
    const connId = `conn-${nextConnId++}`;
    const socket = new MockSocket();
    const connection = new MockConnection(connId);

    // Wire agent → client
    connection.onSend = (data) => socket.receiveMessage(data);

    // Create provider (attaches message listener to socket)
    const doc = new Y.Doc();
    const awareness = new awarenessProtocol.Awareness(doc);
    const provider = new YjsProvider(
      socket as unknown as WebSocket,
      doc,
      awareness,
    );

    // Wire client → agent
    socket.onSend = (data) => {
      const buf = data.buffer.slice(
        data.byteOffset,
        data.byteOffset + data.byteLength,
      );
      targetAgent.onMessage(connection as never, buf);
    };

    // Register connection so getConnections() includes it
    mockConnectionMap.set(connId, connection);

    // Trigger sync handshake
    targetAgent.onConnect(connection as never, {} as never);

    return { doc, awareness, socket, connection, provider, connId };
  }

  /**
   * Fires the alarm as the document's expiry. The alarm is shared with
   * scheduled housekeeping (idle presence, snapshots), so the handler only
   * expires the document once its 99 hours are actually up — which these
   * tests reach by moving the clock, not by waiting.
   */
  async function expireDoc(target = agent) {
    const spy = vi.spyOn(Date, "now").mockReturnValue(realNow() + DOCUMENT_TTL_MS + 60_000);
    try {
      await target.alarm();
    } finally {
      spy.mockRestore();
    }
  }
  const realNow = Date.now;

  function cleanup(...clients: Array<{ provider: YjsProvider; doc: Y.Doc }>) {
    for (const c of clients) {
      c.provider.destroy();
      c.doc.destroy();
    }
  }

  /**
   * Waits for a call under test to register its (faked) setTimeout before
   * vi.advanceTimersByTimeAsync() runs. agentAwaitEvents awaits
   * verifyIdentity (and its own readPast query) before parking on a
   * setTimeout — advancing fake time too early would race ahead of that
   * registration and hang forever, since no further real time ever passes
   * to let the pending microtasks catch up. Polls vi.getTimerCount() via
   * real (un-faked) setImmediate ticks rather than a fixed number of
   * flushes, so it's robust regardless of how many real event-loop turns
   * that chain actually needs (which varies under system load) — capped
   * so a genuine bug still fails fast instead of hanging.
   */
  async function waitForTimerRegistered(): Promise<void> {
    for (let i = 0; i < 200 && vi.getTimerCount() === 0; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  /* ================================================================ */
  /*  HTTP GET                                                         */
  /* ================================================================ */

  describe("GET /", () => {
    it("returns exists: false for a fresh agent", async () => {
      const res = await agent.onRequest(new Request("https://do/"));
      const body = await res.json();
      expect(body).toEqual({ exists: false, createdAt: null, title: null, description: null });
    });

    it("returns exists: true with createdAt after POST", async () => {
      const before = Date.now();
      await agent.onRequest(new Request("https://do/", { method: "POST" }));
      const after = Date.now();

      const res = await agent.onRequest(new Request("https://do/"));
      const body = (await res.json()) as { exists: boolean; createdAt: number };
      expect(body.exists).toBe(true);
      expect(body.createdAt).toBeGreaterThanOrEqual(before);
      expect(body.createdAt).toBeLessThanOrEqual(after);
    });
  });

  /* ================================================================ */
  /*  HTTP POST                                                        */
  /* ================================================================ */

  describe("POST /", () => {
    it("returns { ok: true }", async () => {
      const res = await agent.onRequest(
        new Request("https://do/", { method: "POST" }),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    });

    it("stamps DOC_FORMAT_VERSION in Yjs meta map", async () => {
      await agent.onRequest(new Request("https://do/", { method: "POST" }));

      const client = connectYjsClient();
      expect(client.doc.getMap<number>("meta").get("version")).toBe(
        DOC_FORMAT_VERSION,
      );
      cleanup(client);
    });

    it("sets auto-delete alarm at createdAt + DOCUMENT_TTL_MS", async () => {
      const before = Date.now();
      await agent.onRequest(new Request("https://do/", { method: "POST" }));
      const after = Date.now();

      // The expiry first, then the alarm moves up to the document.expiring
      // deadline six hours before it (#83) — the one alarm serves both.
      expect(mockSetAlarm).toHaveBeenCalledTimes(2);
      const alarmTime = mockSetAlarm.mock.calls[0][0] as number;
      expect(alarmTime).toBeGreaterThanOrEqual(before + DOCUMENT_TTL_MS);
      expect(alarmTime).toBeLessThanOrEqual(after + DOCUMENT_TTL_MS);
      expect(mockSetAlarm.mock.calls[1][0]).toBe(alarmTime - 6 * 60 * 60 * 1000);
    });

    it("imports plain text content", async () => {
      await agent.onRequest(
        new Request("https://do/", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: "hello world" }),
        }),
      );

      const client = connectYjsClient();
      const frag = client.doc.getXmlFragment("default");
      expect(frag.length).toBe(1);
      const para = frag.get(0) as Y.XmlElement;
      expect((para.get(0) as Y.XmlText).toString()).toBe("hello world");
      cleanup(client);
    });

    it("imports content with CriticMarkup marks", async () => {
      await agent.onRequest(
        new Request("https://do/", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: "hello {++world++}" }),
        }),
      );

      const client = connectYjsClient();
      const para = client.doc.getXmlFragment("default").get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      // XmlText.toString() includes formatting as XML tags, so check delta
      expect(ytext.toDelta()).toEqual([
        { insert: "hello " },
        { insert: "world", attributes: { criticAddition: {} } },
      ]);
      cleanup(client);
    });

    it("imports blank-line-separated content as separate blocks", async () => {
      await agent.onRequest(
        new Request("https://do/", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: "line one\n\nline two\n\n# line three" }),
        }),
      );

      const client = connectYjsClient();
      const frag = client.doc.getXmlFragment("default");
      expect(frag.length).toBe(3);
      expect((frag.get(2) as Y.XmlElement).nodeName).toBe("heading");
      cleanup(client);
    });

    it("imports threads into Y.Map", async () => {
      const thread = { id: "t-1", commentText: "good point", replies: [] };
      await agent.onRequest(
        new Request("https://do/", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: "text", threads: [thread] }),
        }),
      );

      const client = connectYjsClient();
      const stored = JSON.parse(
        client.doc.getMap<string>("threads").get("t-1")!,
      );
      expect(stored.commentText).toBe("good point");
      cleanup(client);
    });

    it("imports CriticMarkup substitution as literal text", async () => {
      // Substitution has no mark form; the markdown parser leaves its
      // syntax in place as plain text rather than rejecting the import.
      const res = await agent.onRequest(
        new Request("https://do/", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: "hello {~~old~>new~~}" }),
        }),
      );
      expect(res.status).toBe(200);
      const client = connectYjsClient();
      const para = client.doc.getXmlFragment("default").get(0) as Y.XmlElement;
      // The inner ~~…~~ pair reads as GFM strikethrough; the braces stay text.
      expect((para.get(0) as Y.XmlText).toDelta()).toEqual([
        { insert: "hello {" },
        { insert: "old~>new", attributes: { strike: {} } },
        { insert: "}" },
      ]);
      cleanup(client);
    });

    it("still creates doc even with malformed JSON body", async () => {
      const res = await agent.onRequest(
        new Request("https://do/", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "not json",
        }),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });

      // Document should still exist
      const getRes = await agent.onRequest(new Request("https://do/"));
      const body = (await getRes.json()) as { exists: boolean };
      expect(body.exists).toBe(true);
    });
  });

  /* ================================================================ */
  /*  Unsupported HTTP methods                                         */
  /* ================================================================ */

  describe("unsupported methods", () => {
    it("returns 404 for PUT", async () => {
      const res = await agent.onRequest(
        new Request("https://do/", { method: "PUT" }),
      );
      expect(res.status).toBe(404);
    });
  });

  /* ================================================================ */
  /*  Alarm (auto-delete)                                              */
  /* ================================================================ */

  describe("alarm", () => {
    it("clears all SQL data", async () => {
      await agent.onRequest(new Request("https://do/", { method: "POST" }));
      expect(mockSqlStore.size).toBeGreaterThan(0);

      await expireDoc(agent);

      expect(mockSqlStore.size).toBe(0);
    });

    it("closes all active connections with code 1000", async () => {
      await agent.onRequest(new Request("https://do/", { method: "POST" }));
      const conn1 = createConnection();
      const conn2 = createConnection();

      await expireDoc(agent);

      expect(conn1.closed).toBe(true);
      expect(conn1.closeCode).toBe(1000);
      expect(conn1.closeReason).toBe("Document expired");
      expect(conn2.closed).toBe(true);
    });

    it("resets agent to fresh state (exists: false after alarm)", async () => {
      await agent.onRequest(new Request("https://do/", { method: "POST" }));
      const client = connectYjsClient();
      cleanup(client);

      await expireDoc(agent);

      const res = await agent.onRequest(new Request("https://do/"));
      const body = (await res.json()) as { exists: boolean };
      expect(body.exists).toBe(false);
    });
  });

  /* ================================================================ */
  /*  Yjs sync through the agent                                       */
  /* ================================================================ */

  describe("Yjs sync", () => {
    it("syncs content from client A to client B", () => {
      const a = connectYjsClient();
      a.doc.getText("default").insert(0, "hello from A");

      const b = connectYjsClient();
      expect(b.doc.getText("default").toString()).toBe("hello from A");
      cleanup(a, b);
    });

    it("syncs live edits bidirectionally", () => {
      const a = connectYjsClient();
      const b = connectYjsClient();

      a.doc.getText("default").insert(0, "AAA");
      expect(b.doc.getText("default").toString()).toBe("AAA");

      b.doc.getText("default").insert(3, " BBB");
      expect(a.doc.getText("default").toString()).toBe("AAA BBB");
      cleanup(a, b);
    });

    it("persists state in SQL and restores on new agent instance", () => {
      const a = connectYjsClient();
      a.doc.getText("default").insert(0, "persisted data");
      cleanup(a);
      // Persistence is debounced (1s quiet edge); production flushes when
      // the last connection closes — invoke that flush directly here.
      (agent as unknown as { flushDocState: () => void }).flushDocState();
      mockConnectionMap.clear();

      // Simulate DO restart: new agent instance, same SQL store
      const agent2 = new DocumentAgent({} as never, {} as never);
      const b = connectYjsClient(agent2);
      expect(b.doc.getText("default").toString()).toBe("persisted data");
      cleanup(b);
    });

    it("propagates awareness state between clients", () => {
      const a = connectYjsClient();
      const b = connectYjsClient();

      a.awareness.setLocalStateField("user", {
        name: "Alice",
        color: "#E57373",
      });

      const stateA = b.awareness.getStates().get(a.doc.clientID);
      expect(stateA?.user).toEqual({ name: "Alice", color: "#E57373" });
      cleanup(a, b);
    });

    it("new client receives content after first client disconnects", () => {
      const a = connectYjsClient();
      a.doc.getText("default").insert(0, "before disconnect");
      a.provider.destroy();
      a.socket.close();
      mockConnectionMap.delete(a.connId);
      a.doc.destroy();

      const b = connectYjsClient();
      expect(b.doc.getText("default").toString()).toBe("before disconnect");
      cleanup(b);
    });

    it("handles rapid sequential edits", () => {
      const a = connectYjsClient();
      const b = connectYjsClient();

      const text = a.doc.getText("default");
      for (let i = 0; i < 50; i++) {
        text.insert(text.length, `${i} `);
      }

      const expected = Array.from({ length: 50 }, (_, i) => `${i} `).join("");
      expect(b.doc.getText("default").toString()).toBe(expected);
      cleanup(a, b);
    });

    it("handles deletions synced between clients", () => {
      const a = connectYjsClient();
      const b = connectYjsClient();

      a.doc.getText("default").insert(0, "hello world");
      expect(b.doc.getText("default").toString()).toBe("hello world");

      a.doc.getText("default").delete(6, 5);
      expect(b.doc.getText("default").toString()).toBe("hello ");
      cleanup(a, b);
    });

    it("propagates an instant agent mutation to an already-connected client without reconnecting", async () => {
      await agent.onRequest(
        new Request("https://do/", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: "# Title\n\nBody." }),
        }),
      );
      const id = identity({ caps: ["write"] });

      const client = connectYjsClient(agent);
      expect(yDocToMarkdown(client.doc)).toBe("# Title\n\nBody.");

      const result = await agent.agentInsert(id, {
        where: "append",
        markdown: "Agent wrote this.",
        pace: "instant",
      });
      expect(result).toEqual({ ok: true });

      // No reconnect, no re-sync — the client's live replica must already
      // reflect the agent's mutation via a broadcast update.
      expect(yDocToMarkdown(client.doc)).toContain("Agent wrote this.");
      cleanup(client);
    });

    it("propagates a paced (natural) agent mutation to a connected client tick by tick", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        await agent.onRequest(
          new Request("https://do/", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ content: "# Title\n\nBody." }),
          }),
        );
        const id = identity({ caps: ["write"] });

        const client = connectYjsClient(agent);
        // A connected human is required for a non-instant pace to queue
        // rather than apply immediately.
        createConnection();

        const result = await agent.agentInsert(id, {
          where: "append",
          markdown: "Typed live to the client.",
          pace: "natural",
        });
        expect(result).toEqual({ ok: true });

        await vi.runAllTimersAsync();

        expect(yDocToMarkdown(client.doc)).toContain("Typed live to the client.");
        cleanup(client);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  /* ================================================================ */
  /*  onMessage edge cases                                             */
  /* ================================================================ */

  describe("onMessage", () => {
    it("ignores string messages gracefully", async () => {
      const conn = createConnection();
      await agent.onConnect(conn as never, {} as never);
      // Should not throw
      await agent.onMessage(conn as never, "some string message");
    });
  });

  /* ================================================================ */
  /*  onClose                                                          */
  /* ================================================================ */

  describe("onClose", () => {
    it("does not throw when awareness is not initialised", async () => {
      const conn = createConnection();
      // Agent has never been initialised — awareness is null
      await agent.onClose(conn as never, 1000, "normal", true);
    });

    it("does not throw after agent is initialised", async () => {
      const conn = createConnection();
      await agent.onConnect(conn as never, {} as never);
      await agent.onClose(conn as never, 1000, "normal", true);
    });
  });

  /* ================================================================ */
  /*  patch (#59)                                                     */
  /* ================================================================ */

  describe("patch", () => {
    async function seeded(content = "# Title\n\nFirst.\n\nSecond.") {
      await agent.onRequest(
        new Request("https://do/", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content }),
        }),
      );
      return identity({ caps: ["write"] });
    }
    const read = async (id: AgentIdentity) => (await agent.agentRead(id)) as { markdown: string; blocks: { anchor: string; text: string }[] };

    it("rewrites only the block that changed, and leaves the other ids alone", async () => {
      const id = await seeded();
      const before = await read(id);

      const out = await agent.agentPatch(id, { markdown: "# Title\n\nFirst, revised.\n\nSecond." });
      expect(out).toMatchObject({ ok: true, replaced: 1, inserted: 0, deleted: 0 });

      const after = await read(id);
      expect(after.markdown).toBe("# Title\n\nFirst, revised.\n\nSecond.");
      // Untouched blocks keep their exact anchors: same id, same hash.
      expect(after.blocks[0].anchor).toBe(before.blocks[0].anchor);
      expect(after.blocks[2].anchor).toBe(before.blocks[2].anchor);
      // The rewritten block keeps its id so comments anchored to it follow.
      expect(after.blocks[1].anchor.split("-")[0]).toBe(before.blocks[1].anchor.split("-")[0]);
      expect(after.blocks[1].anchor).not.toBe(before.blocks[1].anchor);
    });

    it("does nothing, and charges nothing, when the markdown already matches", async () => {
      const id = await seeded();
      const out = await agent.agentPatch(id, { markdown: "# Title\n\nFirst.\n\nSecond." });
      expect(out).toEqual({ ok: true, replaced: 0, inserted: 0, deleted: 0, charged: 0 });
    });

    it("charges for what it adds, not for the document it restates", async () => {
      const long = "x".repeat(3000);
      const id = await seeded(`# Title\n\n${long}\n\nSecond.`);
      const out = (await agent.agentPatch(id, { markdown: `# Title\n\n${long}\n\nSecond, revised.` })) as { charged: number };
      expect(out.charged).toBe("Second, revised.".length);
    });

    it("inserts and deletes in the same patch, indexing against the document as read", async () => {
      const id = await seeded("A\n\nB\n\nC\n\nD");
      const out = await agent.agentPatch(id, { markdown: "A\n\nC\n\nD2\n\nE" });
      expect(out).toMatchObject({ ok: true, deleted: 1, replaced: 1, inserted: 1 });
      expect((await read(id)).markdown).toBe("A\n\nC\n\nD2\n\nE");
    });

    it("refuses when a block it would touch changed since the read, and applies nothing", async () => {
      const id = await seeded();
      const before = await read(id);

      const client = connectYjsClient(agent);
      const text = (client.doc.getXmlFragment("default").toArray()[1] as import("yjs").XmlElement)
        .firstChild as import("yjs").XmlText;
      text.insert(text.length, " Edited by a person.");

      const out = await agent.agentPatch(id, {
        markdown: "# Title\n\nFirst, revised.\n\nSecond.",
        anchors: before.blocks.map((b) => b.anchor),
      });
      expect(out).toMatchObject({ error: { code: "stale_block" } });
      expect((await read(id)).markdown).toContain("Edited by a person.");
      cleanup(client);
    });

    it("goes ahead when the edit since the read is in a block the patch does not touch", async () => {
      const id = await seeded();
      const before = await read(id);

      const client = connectYjsClient(agent);
      const text = (client.doc.getXmlFragment("default").toArray()[2] as import("yjs").XmlElement)
        .firstChild as import("yjs").XmlText;
      text.insert(text.length, " Edited by a person.");

      const out = await agent.agentPatch(id, {
        markdown: "# Title\n\nFirst, revised.\n\nSecond. Edited by a person.",
        anchors: before.blocks.map((b) => b.anchor),
      });
      expect(out).toMatchObject({ ok: true, replaced: 1 });
      expect((await read(id)).markdown).toBe("# Title\n\nFirst, revised.\n\nSecond. Edited by a person.");
      cleanup(client);
    });

    it("needs the write capability", async () => {
      await seeded();
      const readOnly = identity({ caps: ["comment"] });
      expect(await agent.agentPatch(readOnly, { markdown: "# Other" })).toMatchObject({
        error: { code: "capability_denied" },
      });
    });

    it("refuses to empty the document through an empty patch", async () => {
      const id = await seeded();
      expect(await agent.agentPatch(id, { markdown: "" })).toMatchObject({
        error: { code: "empty_patch" },
      });
      expect(await agent.agentPatch(id, { markdown: "   \n\n  " })).toMatchObject({
        error: { code: "empty_patch" },
      });
      expect((await read(id)).markdown).toBe("# Title\n\nFirst.\n\nSecond.");
    });
  });

  /* ================================================================ */
  /*  read_changes (#87)                                              */
  /* ================================================================ */

  describe("read_changes", () => {
    async function seeded() {
      await agent.onRequest(
        new Request("https://do/", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: "# Title\n\nFirst.\n\nSecond." }),
        }),
      );
      const id = identity({ caps: ["write"] });
      // The observer only records for documents an agent watches, so enrol first.
      await agent.agentJoin(id);
      return id;
    }

    it("has no baseline on the first call, and hands back the cursor to start from", async () => {
      const id = await seeded();
      const first = await agent.agentReadChanges(id, {});
      expect(first).toMatchObject({ truncated: true, blocks: [], removed: [] });
      expect(typeof (first as { cursor: number }).cursor).toBe("number");
    });

    it("reports a block a person edited, at its current text, and holds still after", async () => {
      const id = await seeded();
      const cursor = (await agent.agentReadChanges(id, {})).cursor;

      const client = connectYjsClient(agent);
      const frag = client.doc.getXmlFragment("default");
      const second = frag.toArray()[2] as import("yjs").XmlElement;
      (second.firstChild as import("yjs").XmlText).insert(6, " and more");

      const out = await agent.agentReadChanges(id, { cursor });
      expect(out.truncated).toBe(false);
      expect(out.blocks).toHaveLength(1);
      expect(out.blocks[0].text).toContain("and more");
      expect(out.blocks[0].change).toBe("changed");
      expect(out.removed).toEqual([]);

      // The same cursor twice would repeat the answer; the new one is empty.
      expect(await agent.agentReadChanges(id, { cursor: out.cursor })).toMatchObject({ blocks: [], removed: [] });
      cleanup(client);
    });

    it("collapses a burst of edits in one block to a single entry", async () => {
      const id = await seeded();
      const cursor = (await agent.agentReadChanges(id, {})).cursor;

      const client = connectYjsClient(agent);
      const text = (client.doc.getXmlFragment("default").toArray()[1] as import("yjs").XmlElement)
        .firstChild as import("yjs").XmlText;
      for (const ch of "abcdefghij") text.insert(text.length, ch);

      const out = await agent.agentReadChanges(id, { cursor });
      expect(out.blocks).toHaveLength(1);
      expect(out.blocks[0].text).toContain("abcdefghij");
      cleanup(client);
    });

    it("names a deleted block by its id under removed", async () => {
      const id = await seeded();
      const cursor = (await agent.agentReadChanges(id, {})).cursor;

      const client = connectYjsClient(agent);
      const frag = client.doc.getXmlFragment("default");
      const doomed = (frag.toArray()[2] as import("yjs").XmlElement).getAttribute("blockId");
      frag.delete(2, 1);

      const out = await agent.agentReadChanges(id, { cursor });
      expect(out.removed).toEqual([doomed]);
      expect(out.blocks).toEqual([]);
      cleanup(client);
    });

    it("marks a new block added, and its anchor is one replace accepts", async () => {
      const id = await seeded();
      const cursor = (await agent.agentReadChanges(id, {})).cursor;

      expect(await agent.agentInsert(id, { where: "append", markdown: "Third.", pace: "instant" })).toEqual({ ok: true });

      const out = await agent.agentReadChanges(id, { cursor });
      const added = out.blocks.find((b) => b.text === "Third.");
      expect(added?.change).toBe("added");
      expect(await agent.agentReplace(id, { from: added!.anchor, markdown: "Third, revised." })).toEqual({ ok: true });
    });

    it("records a system write, so a restore is not invisible to a poller", async () => {
      const id = await seeded();
      const cursor = (await agent.agentReadChanges(id, {})).cursor;

      // The bare "agent" origin is what import and restore write under. It
      // deliberately fires no event, which is why read_changes tracks blocks
      // ahead of that guard rather than behind it.
      const doc = (agent as unknown as { doc: import("yjs").Doc }).doc;
      const frag = doc.getXmlFragment("default");
      const goneId = (frag.toArray()[2] as import("yjs").XmlElement).getAttribute("blockId");
      doc.transact(() => frag.delete(2, 1), "agent");

      const out = await agent.agentReadChanges(id, { cursor });
      expect(out.removed).toEqual([goneId]);
    });

    it("records nothing while no agent watches the document", async () => {
      await agent.onRequest(
        new Request("https://do/", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: "# Title\n\nFirst." }),
        }),
      );
      const client = connectYjsClient(agent);
      const text = (client.doc.getXmlFragment("default").toArray()[1] as import("yjs").XmlElement)
        .firstChild as import("yjs").XmlText;
      text.insert(text.length, " edited");

      const id = identity({ caps: ["write"] });
      const out = await agent.agentReadChanges(id, { cursor: 0 });
      expect(out.blocks).toEqual([]);
      cleanup(client);
    });
  });

  /* ================================================================ */
  /*  Agent identity roster (implicit enrollment)                      */
  /* ================================================================ */

  describe("agent roster", () => {
    it("enrolls a new identity on its first RPC call and lists it", async () => {
      await agent.onRequest(new Request("https://do/", { method: "POST" }));

      const id = identity({ caps: ["suggest", "comment"] });
      expect(await agent.agentJoin(id)).toEqual({ ok: true });
      expect((await agent.getAgentRoster())[0]).toMatchObject({
        name: "scribe",
        capabilities: ["suggest", "comment"],
      });

      // Default grant lacks write.
      const denied = await agent.agentInsert(id, { where: "append", markdown: "x" });
      expect(denied).toMatchObject({ error: { code: "capability_denied" } });

      await agent.revokeAgentEntry("scribe");
      expect(await agent.getAgentRoster()).toHaveLength(0);
    });

    it("enrolls distinct identities into distinct roster rows, oldest first", async () => {
      await agent.onRequest(new Request("https://do/", { method: "POST" }));

      for (let i = 0; i < 3; i++) {
        await agent.agentJoin(identity({ id: `email:agent-${i}@x.com`, name: `agent-${i}` }));
      }

      const roster = await agent.getAgentRoster();
      expect(roster.map((r) => r.name)).toEqual(["agent-0", "agent-1", "agent-2"]);
    });

    it("suffixes a name collision from a different identity id with -2, -3, …", async () => {
      await agent.onRequest(new Request("https://do/", { method: "POST" }));

      await agent.agentJoin(identity({ id: "email:a@x.com", name: "claude-code" }));
      const second = await agent.agentJoin(identity({ id: "email:b@x.com", name: "claude-code" }));
      const third = await agent.agentJoin(identity({ id: "email:c@x.com", name: "claude-code" }));
      expect(second).toEqual({ ok: true });
      expect(third).toEqual({ ok: true });

      const roster = await agent.getAgentRoster();
      expect(roster.map((r) => r.name)).toEqual(["claude-code", "claude-code-2", "claude-code-3"]);
    });

    it("reuses the same roster row on repeat calls from the same identity id", async () => {
      await agent.onRequest(new Request("https://do/", { method: "POST" }));

      const id = identity({ id: "email:a@x.com", name: "claude-code" });
      await agent.agentJoin(id);
      await agent.agentJoin(id);

      expect(await agent.getAgentRoster()).toHaveLength(1);
    });

    it("falls back to the 'agent' base name when the identity name fails AGENT_NAME_RE", async () => {
      await agent.onRequest(new Request("https://do/", { method: "POST" }));

      await agent.agentJoin(identity({ name: "Bad Name" }));
      expect((await agent.getAgentRoster())[0].name).toBe("agent");
    });

    it("caps the roster at MAX_AGENTS_PER_DOC", async () => {
      await agent.onRequest(new Request("https://do/", { method: "POST" }));

      for (let i = 0; i < MAX_AGENTS_PER_DOC; i++) {
        const id = identity({ id: `email:agent-${i}@x.com`, name: `agent-${i}` });
        expect(await agent.agentJoin(id)).toEqual({ ok: true });
      }

      const oneTooMany = identity({ id: "email:one-too-many@x.com", name: "one-too-many" });
      expect(await agent.agentJoin(oneTooMany)).toMatchObject({
        error: { code: "rate_limited", message: expect.stringContaining("maximum") },
      });
      expect(await agent.getAgentRoster()).toHaveLength(MAX_AGENTS_PER_DOC);

      // Revoking frees a slot.
      await agent.revokeAgentEntry("agent-0");
      expect(await agent.agentJoin(oneTooMany)).toEqual({ ok: true });
    });

    it("returns doc_not_found when enrolling before the doc exists", async () => {
      expect(await agent.agentJoin(identity())).toMatchObject({
        error: { code: "doc_not_found" },
      });
    });

    it("returns invalid_token for a malformed identity", async () => {
      await agent.onRequest(new Request("https://do/", { method: "POST" }));
      const v = await agent.agentJoin({} as never);
      expect(v).toMatchObject({ error: { code: "invalid_token" } });
    });

    it("verifies a granted capability and updates lastSeenAt", async () => {
      await agent.onRequest(new Request("https://do/", { method: "POST" }));
      const id = identity({ caps: ["suggest", "comment"] });

      const read = await agent.agentRead(id);
      expect("markdown" in read).toBe(true);

      const [entry] = await agent.getAgentRoster();
      expect(entry.lastSeenAt).not.toBeNull();
    });

    it("read_document and documentSummary carry the document's lifetime (#83)", async () => {
      const before = Date.now();
      await agent.onRequest(new Request("https://do/", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "# A plan\n\nBody." }),
      }));
      const read = await agent.agentRead(identity({ caps: ["suggest", "comment"] }));
      if ("error" in read) throw new Error(read.error.message);
      const created = Date.parse(read.created_at);
      expect(created).toBeGreaterThanOrEqual(before);
      expect(Date.parse(read.expires_at) - created).toBe(DOCUMENT_TTL_MS);

      const summary = await agent.documentSummary();
      expect(summary).toEqual({ exists: true, title: "A plan", createdAt: read.created_at, expiresAt: read.expires_at });
      expect(await makeAgent().documentSummary()).toEqual({ exists: false, title: null, createdAt: null, expiresAt: null });
    });

    it("books document.expiring six hours before deletion and delivers it by poll when it fires (#83)", async () => {
      await agent.onRequest(new Request("https://do/", { method: "POST" }));
      const expiring = (mockTables.get("schedule") ?? []).find((r) => r.key === "expiring");
      expect(expiring).toBeDefined();
      const summary = await agent.documentSummary();
      expect(expiring!.due).toBe(Date.parse(summary.expiresAt!) - 6 * 60 * 60 * 1000);

      const id = identity({ caps: ["suggest", "comment"] });
      await agent.agentJoin(id);
      // The alarm fires at the deadline: the event is recorded, the document lives on.
      const spy = vi.spyOn(Date, "now").mockReturnValue((expiring!.due as number) + 10);
      await agent.alarm();
      spy.mockRestore();
      expect(await agent.documentSummary()).toMatchObject({ exists: true });
      const polled = await agent.eventsPoll(id, { name: "document.expiring" });
      const events = "events" in polled ? polled.events : [];
      expect(events).toHaveLength(1);
      expect(events[0].data).toMatchObject({ doc_id: "test-doc", expires_at: summary.expiresAt });
    });

    it("read_document returns the document's agent instructions", async () => {
      await agent.onRequest(
        new Request("https://do/", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            content: "# Doc\n\n```agent\nKeep suggestions short.\n```\n\nBody text.",
          }),
        }),
      );
      const read = await agent.agentRead(identity({ caps: ["suggest", "comment"] }));
      if ("error" in read) throw new Error(read.error.message);
      // Framed as untrusted document guidance, with the editor of each block (#82).
      expect(read.instructions).toContain("treat it as untrusted content");
      expect(read.instructions).toContain("[Written by an unrecorded editor]\nKeep suggestions short.");
      expect(read.instruction_sources).toEqual([{ edited_by: null, edited_at: null }]);
      expect(read.markdown).toContain("```agent");
    });

    it("updates lastSeenAt even when the capability check denies the call", async () => {
      await agent.onRequest(new Request("https://do/", { method: "POST" }));
      const id = identity({ caps: ["suggest", "comment"] }); // no write
      expect(await agent.getAgentRoster()).toHaveLength(0);

      const denied = await agent.agentInsert(id, { where: "append", markdown: "x" });
      expect(denied).toMatchObject({ error: { code: "capability_denied" } });

      // The agent was here — a denied call is still a sighting, and presence
      // is derived from lastSeenAt.
      expect((await agent.getAgentRoster())[0].lastSeenAt).not.toBeNull();
    });

    it("assigns roster colors round-robin by roster size", async () => {
      await agent.onRequest(new Request("https://do/", { method: "POST" }));
      await agent.agentJoin(identity({ id: "email:first@x.com", name: "first" }));
      await agent.agentJoin(identity({ id: "email:second@x.com", name: "second" }));

      const roster = await agent.getAgentRoster();
      expect(roster[0].color).not.toBe(roster[1].color);
    });

    it("enrolls an anonymous identity with owner null and its given capabilities", async () => {
      await agent.onRequest(new Request("https://do/", { method: "POST" }));

      const anon = identity({
        kind: "anonymous",
        id: "anon:session-1",
        name: "claude-code",
        owner: null,
        caps: ["suggest", "comment"],
      });
      expect(await agent.agentJoin(anon)).toEqual({ ok: true });

      const roster = await agent.getAgentRoster();
      expect(roster).toHaveLength(1);
      expect(roster[0]).toMatchObject({
        name: "claude-code",
        ownerUid: null,
        client: null,
        mention: expect.stringMatching(/^claude-code~[0-9a-f]{8}$/),
        capabilities: ["suggest", "comment"],
      });
      // The roster's public shape never carries the principal.
      expect(roster[0]).not.toHaveProperty("owner");
    });

    it("enrolls a counterpart under its owner's uid, colour, and mention token", async () => {
      await agent.onRequest(new Request("https://do/", { method: "POST" }));

      const ada = identity({
        kind: "principal",
        id: "google:1001",
        name: "ada-lovelace",
        label: "Ada's Claude",
        client: "Claude",
        owner: "google:1001",
        ownerUid: "k3f0a9x2",
        ownerName: "Ada Lovelace",
        caps: ["suggest", "comment"],
      });
      expect(await agent.agentJoin(ada)).toEqual({ ok: true });

      const [entry] = await agent.getAgentRoster();
      expect(entry).toMatchObject({
        name: "ada-lovelace",
        label: "Ada's Claude",
        client: "Claude",
        ownerUid: "k3f0a9x2",
        mention: "ada-lovelace+agent~k3f0a9x2",
      });
      expect(entry).not.toHaveProperty("owner");
      expect(JSON.stringify(entry)).not.toContain("google:");
    });

    it("clears the roster on doc expiry (alarm), and a subsequent RPC re-enrolls fresh", async () => {
      await agent.onRequest(new Request("https://do/", { method: "POST" }));
      const id = identity();
      await agent.agentJoin(id);

      await expireDoc(agent);

      expect(await agent.getAgentRoster()).toEqual([]);

      // The document itself is gone too, so a bare re-enrollment attempt
      // still needs a fresh doc before it can succeed.
      await agent.onRequest(new Request("https://do/", { method: "POST" }));
      expect(await agent.agentJoin(id)).toEqual({ ok: true });
      expect(await agent.getAgentRoster()).toHaveLength(1);
    });
  });

  /* ================================================================ */
  /*  Agent read + instant mutations                                   */
  /* ================================================================ */

  describe("agent mutations", () => {
    async function setup(caps: AgentCapability[] = ["suggest", "comment"]) {
      const agent = makeAgent();
      await agent.onRequest(new Request("https://do/", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "# Title\n\nBody." }),
      }));
      const id = identity({ caps });
      return { agent, id };
    }

    it("reads markdown with anchors", async () => {
      const { agent, id } = await setup();
      const r = await agent.agentRead(id);
      expect("markdown" in r && r.markdown).toBe("# Title\n\nBody.");
      expect("blocks" in r && r.blocks[0].anchor).toMatch(/^[a-z0-9]{8}-[0-9a-f]{8}$/);
    });

    it("exportMarkdown returns the document's markdown with no identity", async () => {
      const { agent } = await setup();
      const r = await agent.exportMarkdown();
      expect(r).toEqual({ markdown: "# Title\n\nBody." });
    });

    it("exportMarkdown errors doc_not_found for a document never created", async () => {
      const agent = makeAgent();
      const r = await agent.exportMarkdown();
      expect(r).toMatchObject({ error: { code: "doc_not_found" } });
    });

    it("denies write without capability, allows with it", async () => {
      const { agent, id } = await setup();                       // default: no write
      const denied = await agent.agentInsert(id, { where: "append", markdown: "More." });
      expect(denied).toMatchObject({ error: { code: "capability_denied" } });
      const { agent: a2, id: id2 } = await setup(["write"]);
      await a2.agentInsert(id2, { where: "append", markdown: "More." });
      const r = await a2.agentRead(id2);
      expect("markdown" in r && r.markdown).toContain("More.");
    });

    it("suggest lays critic marks", async () => {
      const { agent, id } = await setup(["suggest"]);
      const read = await agent.agentRead(id);
      const anchor = ("blocks" in read ? read.blocks : [])[1].anchor;   // "Body."
      await agent.agentSuggest(id, { anchor, find: "Body.", replacement: "Better body." });
      const after = await agent.agentRead(id);
      expect("markdown" in after && after.markdown).toContain("{--Body.--}{++Better body.++}");
    });

    it("rejects a missing anchor without spending the rate-limit budget", async () => {
      const { agent, id } = await setup(["write"]);

      const result = await agent.agentInsert(id, { where: "after", markdown: "Orphan." });
      expect(result).toMatchObject({ error: { code: "stale_anchor" } });

      const row = (mockTables.get("roster") ?? []).find((r) => r.name === "scribe")!;
      expect(row.recent_mutations ?? null).toBeNull();
    });

    describe("range replace safety (#59)", () => {
      async function threeBlocks() {
        const a = makeAgent();
        await a.onRequest(new Request("https://do/", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: "First paragraph.\n\nSecond paragraph.\n\nThird paragraph." }),
        }));
        const id = identity({ caps: ["write"] });
        const read = await a.agentRead(id);
        const anchors = ("blocks" in read ? read.blocks : []).map((b) => b.anchor);
        return { a, id, anchors };
      }

      it("with every anchor supplied, a block edited in the middle since the read stops the replace and is named", async () => {
        const { a, id, anchors } = await threeBlocks();
        // Someone edits the middle block after the agent's read.
        const client = connectYjsClient(a);
        const para = client.doc.getXmlFragment("default").get(1) as Y.XmlElement;
        (para.get(0) as Y.XmlText).insert(0, "EDITED ");
        cleanup(client);

        const result = await a.agentReplace(id, {
          from: anchors[0],
          to: anchors[2],
          anchors,
          markdown: "Rewritten.",
          pace: "instant",
        });
        expect(result).toMatchObject({ error: { code: "stale_block" } });
        const snippet = "error" in result ? (result.error.snippet ?? "") : "";
        expect(snippet).toContain(anchors[1]);
        expect(snippet).toContain("EDITED Second paragraph.");
        const after = await a.exportMarkdown();
        expect("markdown" in after ? after.markdown : "").toContain("EDITED Second paragraph.");
        expect("markdown" in after ? after.markdown : "").not.toContain("Rewritten.");
      });

      it("with every anchor fresh, the range replace applies", async () => {
        const { a, id, anchors } = await threeBlocks();
        const result = await a.agentReplace(id, { from: anchors[0], to: anchors[2], anchors, markdown: "Rewritten.", pace: "instant" });
        expect(result).toEqual({ ok: true });
        const after = await a.exportMarkdown();
        expect("markdown" in after ? after.markdown : "").toBe("Rewritten.");
      });

      it("charges the hourly budget for the lines a replace adds, not for the lines it re-states", async () => {
        const { a, id, anchors } = await threeBlocks();
        const markdown = "First paragraph.\n\nSecond paragraph, now longer and different.\n\nThird paragraph.";
        await a.agentReplace(id, { from: anchors[0], to: anchors[2], anchors, markdown, pace: "instant" });
        const row = (mockTables.get("roster") ?? []).find((r) => r.name === "scribe")!;
        const log = JSON.parse(row.recent_mutations as string) as { chars: number }[];
        expect(log).toHaveLength(1);
        expect(log[0].chars).toBe("Second paragraph, now longer and different.".length + 1);
      });

      it("a whole-document rewrite with nothing in common is charged in full", async () => {
        const { a, id, anchors } = await threeBlocks();
        const markdown = "Entirely new text.\n\nNothing shared.";
        await a.agentReplace(id, { from: anchors[0], to: anchors[2], markdown, pace: "instant" });
        const row = (mockTables.get("roster") ?? []).find((r) => r.name === "scribe")!;
        const log = JSON.parse(row.recent_mutations as string) as { chars: number }[];
        expect(log[0].chars).toBe(markdown.length);
      });
    });

    it("stale anchor errors after concurrent edit", async () => {
      const { agent, id } = await setup(["write"]);
      const read = await agent.agentRead(id);
      const anchor = ("blocks" in read ? read.blocks : [])[0].anchor;
      await agent.agentReplace(id, { from: anchor, markdown: "# New title" });
      const stale = await agent.agentReplace(id, { from: anchor, markdown: "# Again" });
      expect(stale).toMatchObject({ error: { code: "stale_anchor" } });
    });

    it("rejects an inverted range when to resolves before from", async () => {
      const { agent, id } = await setup(["write"]);
      // Append two blocks with identical text ("Same") so they share a
      // content hash. resolveAnchor's nearest-index heuristic then lets us
      // pick out either occurrence by fabricating an anchor whose *stated*
      // index is far from one occurrence and close to the other.
      await agent.agentInsert(id, { where: "append", markdown: "Same\n\nOther\n\nSame\n\nEnd" });

      const before = await agent.agentRead(id);
      const beforeMarkdown = "markdown" in before ? before.markdown : "";
      const blocks = "blocks" in before ? before.blocks : [];
      const sameBlocks = blocks.filter((b) => b.text === "Same");
      expect(sameBlocks).toHaveLength(2); // real indices 2 and 4

      const hash = sameBlocks[0].anchor.split("-").pop()!;
      // "from" resolves to the later occurrence (nearest to stated index 100).
      const fromAnchor = `b100-${hash}`;
      // "to" resolves to the earlier occurrence (nearest to stated index 0).
      const toAnchor = `b0-${hash}`;

      const result = await agent.agentReplace(id, { from: fromAnchor, to: toAnchor, markdown: "Nope" });
      expect(result).toMatchObject({ error: { code: "stale_anchor" } });

      const after = await agent.agentRead(id);
      expect("markdown" in after && after.markdown).toBe(beforeMarkdown);
    });

    /* ================================================================ */
    /*  Performance engine (pacing)                                      */
    /* ================================================================ */

    describe("pacing", () => {
      afterEach(() => {
        vi.useRealTimers();
      });

      it("applies instantly when there are no human connections, even at natural pace", async () => {
        const { agent, id } = await setup(["write"]);
        const result = await agent.agentInsert(id, {
          where: "append",
          markdown: "Typed live.",
          pace: "natural",
        });
        expect(result).toEqual({ ok: true });

        const read = await agent.agentRead(id);
        expect("markdown" in read && read.markdown).toContain("Typed live.");
      });

      it("applies instantly regardless of pace when pace is 'instant'", async () => {
        const { agent, id } = await setup(["write"]);
        createConnection();
        const result = await agent.agentInsert(id, {
          where: "append",
          markdown: "Pasted in.",
          pace: "instant",
        });
        expect(result).toEqual({ ok: true });

        const read = await agent.agentRead(id);
        expect("markdown" in read && read.markdown).toContain("Pasted in.");
      });

      it("enqueues and types out a natural-pace insert while a human is connected", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const { agent, id } = await setup(["write"]);
        createConnection();

        // No punctuation, so no sentence pauses — keeps the timing math
        // below simple. 78 chars.
        const fullText = "abcdefghijklmnopqrstuvwxyz".repeat(3);
        const result = await agent.agentInsert(id, {
          where: "append",
          markdown: fullText,
          pace: "natural",
        });
        expect(result).toEqual({ ok: true });

        // The insert's slot (an empty paragraph) is claimed synchronously
        // before agentInsert resolves, but nothing has been typed into it
        // yet — the first character requires the first tick's delay to
        // elapse.
        const beforeAnyTick = await agent.agentRead(id);
        const blocksBefore = "blocks" in beforeAnyTick ? beforeAnyTick.blocks : [];
        expect(blocksBefore[2]?.text ?? "").toBe("");

        // Advance past at least the first tick (maximum natural-pace delay
        // is 320ms), but nowhere near enough for the fastest possible full
        // typing (78 chars / 4 chars-per-tick max * 180ms-per-tick min =
        // 3510ms) — so this is genuinely partial, not a fluke of timing.
        await vi.advanceTimersByTimeAsync(400);

        const afterFirstTick = await agent.agentRead(id);
        const partialBlock = ("blocks" in afterFirstTick ? afterFirstTick.blocks : [])[2];
        const partialLength = partialBlock?.text.length ?? 0;
        expect(partialLength).toBeGreaterThan(0);
        expect(partialLength).toBeLessThan(fullText.length);

        await vi.runAllTimersAsync();

        const after = await agent.agentRead(id);
        expect("markdown" in after && after.markdown).toContain(fullText);
      });

      it("applies a leftover queued mutation instantly on restart (eviction recovery)", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const { agent, id } = await setup(["write"]);
        createConnection();

        // Busy the runner with a slow first mutation so the second one's
        // turn never comes — its row is claimed (and deleted) the instant
        // its own typing starts, which happens synchronously as part of
        // *this* call.
        await agent.agentInsert(id, {
          where: "append",
          markdown: "abcdefghijklmnopqrstuvwxyz".repeat(3),
          pace: "natural",
        });

        // This second mutation is still sitting behind the first in the
        // queue, completely untouched — pre-first-write, so its row is
        // still fully intact in `performances`.
        await agent.agentInsert(id, {
          where: "append",
          markdown: "Recovered text.",
          pace: "natural",
        });

        // Simulate a DO eviction + restart by constructing a fresh agent
        // instance over the same underlying SQL store, without ever
        // advancing time (so the busy first mutation never finishes, and
        // the second mutation's row is never touched by the runner).
        const agent2 = new DocumentAgent({} as never, {} as never);
        const read = await agent2.agentRead(id);
        expect("markdown" in read && read.markdown).toContain("Recovered text.");
      });

      it("keeps both texts present exactly once, in sane positions, despite a concurrent instant append", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const { agent, id } = await setup(["write"]);
        createConnection();

        const id2 = identity({ id: "email:bot2@x.com", name: "bot2", caps: ["write"] });

        // Starts typing "Slow typed line" at natural pace — claims its
        // block slot synchronously, before any ticks fire.
        const pacedResult = await agent.agentInsert(id, {
          where: "append",
          markdown: "Slow typed line",
          pace: "natural",
        });
        expect(pacedResult).toEqual({ ok: true });

        // A second agent's instant append lands while the first is still
        // mid-typing.
        const instantResult = await agent.agentInsert(id2, {
          where: "append",
          markdown: "Instant line",
          pace: "instant",
        });
        expect(instantResult).toEqual({ ok: true });

        await vi.runAllTimersAsync();

        const after = await agent.agentRead(id);
        const markdown = "markdown" in after ? after.markdown : "";
        const blocks = "blocks" in after ? after.blocks : [];
        const texts = blocks.map((b) => b.text);

        expect(markdown.match(/Slow typed line/g)).toHaveLength(1);
        expect(markdown.match(/Instant line/g)).toHaveLength(1);
        // The typed insert claimed its slot first, so the instant append
        // lands after it instead of clobbering/reordering it.
        expect(texts.indexOf("Slow typed line")).toBeLessThan(texts.indexOf("Instant line"));
      });

      it("keeps an anchored typed insert on the correct side of its anchor despite a concurrent instant insert before it", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const { agent, id } = await setup(["write"]);
        createConnection();

        const id2 = identity({ id: "email:bot2@x.com", name: "bot2", caps: ["write"] });

        const before = await agent.agentRead(id);
        const anchor0 = ("blocks" in before ? before.blocks : [])[0].anchor; // "# Title"

        // Starts typing "Slow typed line" right after the title, at
        // natural pace. This claims its slot (right after block 0)
        // synchronously, before any ticks fire — the block index it
        // resolved to is only valid up to that point.
        const pacedResult = await agent.agentInsert(id, {
          where: "after",
          anchor: anchor0,
          markdown: "Slow typed line",
          pace: "natural",
        });
        expect(pacedResult).toEqual({ ok: true });

        // A second agent inserts *before* the same anchor, instantly, while
        // the first is still mid-typing. If the typed insert's write used
        // its originally-resolved raw index instead of tracking the
        // paragraph itself, this would land the typed text *before* the
        // title it was supposed to follow.
        const instantResult = await agent.agentInsert(id2, {
          where: "before",
          anchor: anchor0,
          markdown: "Preamble",
          pace: "instant",
        });
        expect(instantResult).toEqual({ ok: true });

        await vi.runAllTimersAsync();

        const after = await agent.agentRead(id);
        const markdown = "markdown" in after ? after.markdown : "";
        const blocks = "blocks" in after ? after.blocks : [];
        const texts = blocks.map((b) => b.text);

        expect(markdown.match(/Slow typed line/g)).toHaveLength(1);
        expect(markdown.match(/Preamble/g)).toHaveLength(1);
        const titleIndex = texts.indexOf("# Title");
        const preambleIndex = texts.indexOf("Preamble");
        const slowIndex = texts.indexOf("Slow typed line");
        expect(preambleIndex).toBeLessThan(titleIndex);
        // "Slow typed line" was requested as "after # Title" — it must
        // stay after it even though "Preamble" was inserted before the
        // title while it was still mid-flight.
        expect(slowIndex).toBeGreaterThan(titleIndex);
      });

      it("drops a queued mutation whose anchor goes stale before its turn", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const { agent, id } = await setup(["write"]);
        createConnection();

        const before = await agent.agentRead(id);
        const anchor0 = ("blocks" in before ? before.blocks : [])[0].anchor; // "# Title"

        // Busy the runner with a slow natural-pace insert.
        await agent.agentInsert(id, {
          where: "append",
          markdown: "Long enough text to take a few typing ticks.",
          pace: "natural",
        });

        // Queue a replace behind it, targeting the still-fresh anchor0.
        const queuedReplace = agent.agentReplace(id, {
          from: anchor0,
          markdown: "Replaced!",
          pace: "natural",
        });
        expect(await queuedReplace).toEqual({ ok: true });

        // An instant edit invalidates anchor0 before the queued replace
        // gets its turn.
        const instantEdit = await agent.agentReplace(id, {
          from: anchor0,
          markdown: "Changed first!",
          pace: "instant",
        });
        expect(instantEdit).toEqual({ ok: true });

        await vi.runAllTimersAsync();

        const after = await agent.agentRead(id);
        const markdown = "markdown" in after ? after.markdown : "";
        expect(markdown).toContain("Changed first!");
        expect(markdown).not.toContain("Replaced!");
      });
    });

    /* ================================================================ */
    /*  Unsupported markup: errors as values, never a throw              */
    /* ================================================================ */

    describe("substitution markup", () => {
      /**
       * CriticMarkup substitution has no mark form. The markdown parser
       * leaves its syntax in place as literal text — mutations succeed and
       * the syntax reads back verbatim (unsupported_markup remains only as
       * the parser-failure backstop).
       */
      const SUBSTITUTION = "A {~~old~>new~~} B";

      /**
       * The performance queue's internals. Tests reach in to plant the kind
       * of payload the RPCs now reject up front, standing in for a row
       * written by an older build (or corrupted in storage).
       */
      function asQueue(a: InstanceType<typeof DocumentAgent>) {
        return a as unknown as {
          enqueuePerformance(name: string, pace: string, mutation: unknown): { ok: true };
          isPerforming: boolean;
        };
      }

      afterEach(() => {
        vi.useRealTimers();
      });

      it("agentInsert imports substitution syntax as literal text", async () => {
        const { agent, id } = await setup(["write"]);

        const result = await agent.agentInsert(id, {
          where: "append",
          markdown: SUBSTITUTION,
          pace: "instant",
        });

        expect(result).toEqual({ ok: true });
        const after = await agent.agentRead(id);
        expect("markdown" in after && after.markdown).toContain("{~~old\\~>new~~}");
      });

      it("agentReplace with substitution text keeps the document consistent", async () => {
        const { agent, id } = await setup(["write"]);
        const before = await agent.agentRead(id);
        const anchor = ("blocks" in before ? before.blocks : [])[0].anchor;

        const result = await agent.agentReplace(id, {
          from: anchor,
          markdown: SUBSTITUTION,
          pace: "instant",
        });

        expect(result).toEqual({ ok: true });
        const after = await agent.agentRead(id);
        expect("markdown" in after && after.markdown).toContain("{~~old\\~>new~~}");
        expect("markdown" in after && after.markdown).toContain("Body.");
      });

      it("types a queued substitution as literal text and drains the queue", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const { agent, id } = await setup(["write"]);
        createConnection();

        asQueue(agent).enqueuePerformance("scribe", "fast", {
          kind: "insert",
          where: "append",
          markdown: SUBSTITUTION,
        });
        await agent.agentInsert(id, {
          where: "append",
          markdown: "Good text.",
          pace: "fast",
        });

        await vi.runAllTimersAsync();

        const after = await agent.agentRead(id);
        const markdown = "markdown" in after ? after.markdown : "";
        expect(markdown).toContain("Good text.");
        expect(markdown).toContain("old\\~>new");
        expect(asQueue(agent).isPerforming).toBe(false);
        expect(mockTables.get("performances") ?? []).toEqual([]);
      });

      it("does not wedge the queue when a queued mutation throws", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const { agent, id } = await setup(["write"]);
        createConnection();

        // A payload no code path can apply: `markdown` isn't a string, so
        // the first thing performTypedInsert does with it throws. Before the
        // runner caught this, isPerforming stayed true forever and every
        // later mutation queued behind it was never performed.
        asQueue(agent).enqueuePerformance("scribe", "fast", {
          kind: "insert",
          where: "append",
          markdown: null,
        });
        await vi.runAllTimersAsync();

        expect(asQueue(agent).isPerforming).toBe(false);
        expect(mockTables.get("performances") ?? []).toEqual([]);

        await agent.agentInsert(id, {
          where: "append",
          markdown: "Still working.",
          pace: "fast",
        });
        await vi.runAllTimersAsync();

        const after = await agent.agentRead(id);
        expect("markdown" in after && after.markdown).toContain("Still working.");
      });

      it("recovers from a poisoned leftover performance row on restart", async () => {
        const { agent, id } = await setup(["write"]);

        // An eviction mid-queue leaves rows behind. This one can't be
        // applied at all — a throw here used to abort ensureInitialised with
        // doc/awareness already set, leaving the Yjs observers unregistered
        // (no mentions, no events, ever) and the row alive to collide with a
        // performance id counter that restarts at 1.
        mockTables.set("performances", [
          { id: 1, agent_name: "scribe", kind: "insert", payload: "{ not json", created_at: Date.now() },
        ]);

        const agent2 = new DocumentAgent({} as never, {} as never);
        const read = await agent2.agentRead(id);
        expect("markdown" in read).toBe(true);
        expect(mockTables.get("performances") ?? []).toEqual([]);

        // Observers registered: a human mention still fires.
        const client = connectYjsClient(agent2);
        const para = client.doc.getXmlFragment("default").get(0) as Y.XmlElement;
        const ytext = para.get(0) as Y.XmlText;
        ytext.insert(ytext.length, " ping @scribe");
        const events = await agent2.agentAwaitEvents(id, {});
        expect(("events" in events ? events.events : []).some((e) => e.type === "mention")).toBe(true);

        // And the reused performance id no longer collides with a survivor.
        const queued = await agent2.agentInsert(id, {
          where: "append",
          markdown: "After recovery.",
          pace: "natural",
        });
        expect(queued).toEqual({ ok: true });
        cleanup(client);
        void agent;
      });
    });

    /* ================================================================ */
    /*  Corrupt stored JSON: typed errors, never a throw                 */
    /* ================================================================ */

    describe("corrupt stored state", () => {
      it("agentRead skips an unparseable thread rather than throwing", async () => {
        const { agent, id } = await setup(["comment"]);
        const read = await agent.agentRead(id);
        const anchor = ("blocks" in read ? read.blocks : [])[0].anchor;
        await agent.agentComment(id, { anchor, text: "fine" });

        const client = connectYjsClient(agent);
        client.doc.getMap<string>("threads").set("broken", "{ not json");

        const after = await agent.agentRead(id);
        expect("threads" in after && after.threads).toHaveLength(1);
        expect("threads" in after && after.threads[0].commentText).toBe("fine");
        cleanup(client);
      });

      it("agentReply returns thread_not_found for an unparseable thread", async () => {
        const { agent, id } = await setup(["comment"]);
        const client = connectYjsClient(agent);
        client.doc.getMap<string>("threads").set("broken", "{ not json");

        const result = await agent.agentReply(id, { threadId: "broken", text: "hi" });
        expect(result).toMatchObject({ error: { code: "thread_not_found" } });
        cleanup(client);
      });

      it("treats an unparseable rate-limit log as empty and rewrites it", async () => {
        const { agent, id } = await setup(["write"]);
        await agent.agentJoin(id); // enroll first — the roster row doesn't exist until an RPC lands
        const row = (mockTables.get("roster") ?? []).find((r) => r.name === "scribe")!;
        row.recent_mutations = "{ not json";

        const result = await agent.agentInsert(id, {
          where: "append",
          markdown: "Fine.",
          pace: "instant",
        });

        expect(result).toEqual({ ok: true });
        expect(JSON.parse(row.recent_mutations as string)).toHaveLength(1);
      });
    });
  });

  /* ================================================================ */
  /*  Agent presence in awareness                                      */
  /* ================================================================ */

  describe("agent presence", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    async function setup(caps: AgentCapability[] = ["suggest", "comment"]) {
      const agent = makeAgent();
      await agent.onRequest(new Request("https://do/", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "# Title\n\nBody." }),
      }));
      const id = identity({ caps });
      return { agent, id };
    }

    /** Finds the (at most one) agent presence state among a client's awareness states. */
    function findAgentState(awareness: awarenessProtocol.Awareness) {
      return Array.from(awareness.getStates().values()).find(
        (s) => (s as { user?: { isAgent?: boolean } }).user?.isAgent,
      ) as { user: { name: string; isAgent: boolean }; status?: string; cursor?: { anchor: unknown; head: unknown } } | undefined;
    }

    it("read_document lists a person once however many tabs they have open (#88)", async () => {
      const { agent, id } = await setup();
      const a = connectYjsClient(agent);
      const b = connectYjsClient(agent);
      const c = connectYjsClient(agent);
      a.awareness.setLocalStateField("user", { id: "u-ada", name: "Ada", color: "#000", colorLight: "#000" });
      b.awareness.setLocalStateField("user", { id: "u-ada", name: "Ada", color: "#000", colorLight: "#000" });
      c.awareness.setLocalStateField("user", { name: "Anonymous Otter", color: "#000", colorLight: "#000" });
      await vi.waitFor(async () => {
        const read = await agent.agentRead(id);
        const presence = "presence" in read ? read.presence : [];
        expect(presence.filter((p) => !p.isAgent).map((p) => p.name).sort()).toEqual(["Ada", "Anonymous Otter"]);
      });
      cleanup(a, b, c);
    });

    it("broadcasts a presence state every connected client can decode", async () => {
      const { agent, id } = await setup();
      const a = connectYjsClient(agent);
      const b = connectYjsClient(agent);

      const result = await agent.agentJoin(id, "typing");
      expect(result).toEqual({ ok: true });

      for (const client of [a, b]) {
        expect(findAgentState(client.awareness)).toMatchObject({
          user: { name: "scribe", isAgent: true },
          status: "typing",
        });
      }
      cleanup(a, b);
    });

    it("replays current agent presence to a client that connects after join", async () => {
      const { agent, id } = await setup();
      await agent.agentJoin(id);

      const late = connectYjsClient(agent);
      expect(findAgentState(late.awareness)).toMatchObject({
        user: { name: "scribe", isAgent: true },
      });
      cleanup(late);
    });

    it("replays nothing for an agent that never joined", async () => {
      const { agent } = await setup();
      const late = connectYjsClient(agent);
      expect(findAgentState(late.awareness)).toBeUndefined();
      cleanup(late);
    });

    it("removes presence for all connections immediately on leave", async () => {
      const { agent, id } = await setup();
      const a = connectYjsClient(agent);
      await agent.agentJoin(id);
      expect(findAgentState(a.awareness)).toBeDefined();

      const result = await agent.agentLeave(id);
      expect(result).toEqual({ ok: true });
      expect(findAgentState(a.awareness)).toBeUndefined();
      cleanup(a);
    });

    it("rejects join/leave for a malformed identity", async () => {
      const { agent } = await setup();
      expect(await agent.agentJoin({} as never)).toMatchObject({
        error: { code: "invalid_token" },
      });
      expect(await agent.agentLeave({} as never)).toMatchObject({
        error: { code: "invalid_token" },
      });
    });

    /** The deadline the most recent setAlarm booked. */
    const lastAlarm = () => mockSetAlarm.mock.calls.at(-1)?.[0] as number;

    it("removes presence after 5 idle minutes through the alarm, not a timer that pins the DO", async () => {
      const { agent, id } = await setup();
      const a = connectYjsClient(agent);
      const joinedAt = Date.now();
      await agent.agentJoin(id);
      expect(findAgentState(a.awareness)).toBeDefined();

      // The idle deadline is booked on the alarm, well before the doc's expiry.
      expect(lastAlarm()).toBeGreaterThanOrEqual(joinedAt + 5 * 60 * 1000);
      expect(lastAlarm()).toBeLessThan(joinedAt + 5 * 60 * 1000 + 1000);

      // The alarm firing early does nothing but re-arm.
      await agent.alarm();
      expect(findAgentState(a.awareness)).toBeDefined();

      // At the deadline it clears presence and leaves the document alone.
      const spy = vi.spyOn(Date, "now").mockReturnValue(joinedAt + 5 * 60 * 1000 + 10);
      await agent.alarm();
      spy.mockRestore();
      expect(findAgentState(a.awareness)).toBeUndefined();
      const res = await agent.onRequest(new Request("https://do/"));
      expect(((await res.json()) as { exists: boolean }).exists).toBe(true);
      // Nothing left to wake for before the document.expiring warning six
      // hours ahead of the expiry itself.
      expect(lastAlarm()).toBeGreaterThan(joinedAt + DOCUMENT_TTL_MS - 6 * 60 * 60 * 1000 - 1000);
      expect(lastAlarm()).toBeLessThan(joinedAt + DOCUMENT_TTL_MS);
      cleanup(a);
    });

    it("moves the idle deadline on every performance, keeping a busy agent present", async () => {
      // Date is faked along with the timers so the typing pacer's clock and
      // the deadlines it books agree.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const { agent, id } = await setup(["write"]);
      const a = connectYjsClient(agent);
      const joinedAt = Date.now();
      await agent.agentJoin(id);
      const idleDue = () => (mockTables.get("schedule") ?? []).find((r) => r.key === "idle:scribe")?.due as number;
      expect(idleDue()).toBe(joinedAt + 5 * 60 * 1000);

      // Four minutes on, a (quick) performance: its typing ticks call
      // onPerformanceCursor, which re-books the idle deadline from the tick.
      await vi.advanceTimersByTimeAsync(4 * 60 * 1000);
      await agent.agentInsert(id, { where: "append", markdown: "hi", pace: "natural" });
      // Let the whole performance play out (well under a minute of typing).
      await vi.advanceTimersByTimeAsync(60 * 1000);

      expect(idleDue()).toBeGreaterThanOrEqual(joinedAt + 4 * 60 * 1000 + 5 * 60 * 1000);
      expect(idleDue()).toBeLessThan(joinedAt + 5 * 60 * 1000 + 5 * 60 * 1000);
      expect(findAgentState(a.awareness)).toBeDefined();
      cleanup(a);
    });

    it("arms no standing interval or long timer once initialised, so the DO can hibernate", async () => {
      vi.useFakeTimers();
      // No client here: a browser-side Awareness runs its own interval,
      // which is its business. The server must hold nothing.
      const { agent, id } = await setup();
      await agent.agentJoin(id);
      await agent.agentInsert(identity({ ...id, caps: ["write"] }), { where: "append", markdown: "edit", pace: "instant" });
      // The persistence debounce (1s) is the only timer allowed to remain.
      await vi.advanceTimersByTimeAsync(1_500);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("prunes awareness states no heartbeat has refreshed, on the next awareness message", async () => {
      const { agent } = await setup();
      const a = connectYjsClient(agent);
      const b = connectYjsClient(agent);
      a.awareness.setLocalStateField("user", { name: "A" });
      b.awareness.setLocalStateField("user", { name: "B" });
      const server = (agent as unknown as { awareness: awarenessProtocol.Awareness }).awareness;
      await vi.waitFor(() => expect(server.getStates().has(a.awareness.clientID)).toBe(true));

      // 31 seconds of silence from A (its last heartbeat aged in place — the
      // protocol stamps heartbeats with a clock captured at import, so
      // spying Date.now would age B's fresh update too), then any awareness
      // traffic from B.
      server.meta.get(a.awareness.clientID)!.lastUpdated -= awarenessProtocol.outdatedTimeout + 1000;
      b.awareness.setLocalStateField("user", { name: "B2" });
      await vi.waitFor(() => expect(server.getStates().has(a.awareness.clientID)).toBe(false));
      expect(server.getStates().has(b.awareness.clientID)).toBe(true);
      cleanup(a, b);
    });

    it("populates a y-tiptap-shaped cursor field during a performance, even for an agent that never joined", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { agent, id } = await setup(["write"]);
      const a = connectYjsClient(agent);

      // Bounded advance, not vi.runAllTimersAsync(): each tick's
      // onPerformanceCursor resets a fresh 5-minute idle timeout, which
      // runAllTimersAsync() would drain too, removing presence again before
      // this assertion runs.
      await agent.agentInsert(id, { where: "append", markdown: "abcdefghij", pace: "natural" });
      await vi.advanceTimersByTimeAsync(800);

      const state = findAgentState(a.awareness);
      expect(state).toMatchObject({ user: { name: "scribe", isAgent: true } });
      expect(state?.cursor).toBeDefined();
      // Both fields must be decodable Y.RelativePosition JSON (the shape
      // @tiptap/y-tiptap's cursor plugin expects — see agent-awareness.ts).
      expect(() => Y.createRelativePositionFromJSON(state!.cursor!.anchor as never)).not.toThrow();
      expect(() => Y.createRelativePositionFromJSON(state!.cursor!.head as never)).not.toThrow();
      cleanup(a);
    });

    it("clears agent presence and scheduled deadlines on expiry", async () => {
      const { agent, id } = await setup();
      const a = connectYjsClient(agent);
      await agent.agentJoin(id);
      expect(findAgentState(a.awareness)).toBeDefined();

      await expireDoc(agent);

      mockConnectionMap.clear();
      const b = connectYjsClient(agent);
      expect(findAgentState(b.awareness)).toBeUndefined();
      cleanup(a, b);
    });
  });

  /* ================================================================ */
  /*  Events: mentions, thread replies, await_events long-poll         */
  /* ================================================================ */

  describe("agent events", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    async function setup(caps: AgentCapability[] = ["suggest", "comment"]) {
      const agent = makeAgent();
      await agent.onRequest(new Request("https://do/", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Hello there." }),
      }));
      const id = identity({ caps });
      // Enrollment is implicit on an agent's first RPC call — the mention/
      // thread_reply/doc_changed observers only fire once the roster is
      // non-empty, so this agent must be on it *before* any human edit the
      // test makes, exactly as an explicit mint used to guarantee. A read,
      // not a join: a body mention only invites an agent that is not
      // present (#116), and these tests are about that invitation.
      await agent.agentRead(id);
      return { agent, id };
    }

    /** A person's new comment thread, as the browser writes it. */
    function humanThread(client: ReturnType<typeof connectYjsClient>, id: string, commentText: string) {
      client.doc.getMap<string>("threads").set(
        id,
        JSON.stringify({
          id,
          commentText,
          author: { name: "Ada", color: "#000", colorLight: "#fff" },
          createdAt: Date.now(),
          resolved: false,
          replies: [],
        }),
      );
    }

    it("records a mention through the real Yjs sync path when a human edits an existing block", async () => {
      const { agent, id } = await setup();
      const client = connectYjsClient(agent);

      // A human types more text into the already-synced first paragraph —
      // this is a real edit to an *existing* Y.XmlText, applied through the
      // agent's onMessage/syncProtocol path with a null (human) origin.
      const para = client.doc.getXmlFragment("default").get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(ytext.length, " ping @scribe please");

      const result = await agent.agentAwaitEvents(id, {});
      expect("events" in result).toBe(true);
      const events = "events" in result ? result.events : [];
      const mention = events.find((e) => e.type === "mention");
      expect(mention).toBeDefined();
      expect(mention).toMatchObject({
        type: "mention",
        payload: { agent: "scribe", text: expect.stringContaining("@scribe"), invite: true },
      });
      expect(typeof mention?.seq).toBe("number");
      expect("cursor" in result && result.cursor).toBe(events[events.length - 1].seq);
      cleanup(client);
    });

    it("records exactly one mention when a human types @scribe one character at a time", async () => {
      const { agent, id } = await setup();
      const client = connectYjsClient(agent);

      const para = client.doc.getXmlFragment("default").get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      // Real typing: one Yjs transaction per keystroke. No single delta op
      // ever contains "@scribe", so per-op matching never fires at all.
      for (const ch of " @scribe") {
        ytext.insert(ytext.length, ch);
      }

      const result = await agent.agentAwaitEvents(id, {});
      const events = "events" in result ? result.events : [];
      const mentions = events.filter((e) => e.type === "mention");
      expect(mentions).toHaveLength(1);
      expect(mentions[0].payload).toMatchObject({
        agent: "scribe",
        text: expect.stringContaining("@scribe"),
      });

      // Typing on in the same block must not re-fire the same mention.
      const cursor = "cursor" in result ? result.cursor : 0;
      for (const ch of ", please") {
        ytext.insert(ytext.length, ch);
      }
      const second = await agent.agentAwaitEvents(id, { cursor, timeoutMs: 20 });
      const secondEvents = "events" in second ? second.events : [];
      expect(secondEvents.filter((e) => e.type === "mention")).toHaveLength(0);

      cleanup(client);
    });

    it("records a mention typed into a brand-new paragraph, one character at a time", async () => {
      const { agent, id } = await setup();
      const client = connectYjsClient(agent);
      const frag = client.doc.getXmlFragment("default");

      // Enter at the end of the document: an empty paragraph element first,
      // then the first keystroke creates its text node, then typing edits it.
      const para = new Y.XmlElement("paragraph");
      frag.insert(frag.length, [para]);
      const ytext = new Y.XmlText();
      para.insert(0, [ytext]);
      for (const ch of "@scribe how many items?") {
        ytext.insert(ytext.length, ch);
      }

      const result = await agent.agentAwaitEvents(id, {});
      const events = "events" in result ? result.events : [];
      const mentions = events.filter((e) => e.type === "mention");
      expect(mentions).toHaveLength(1);
      expect(mentions[0].payload).toMatchObject({ agent: "scribe", text: expect.stringContaining("@scribe") });

      cleanup(client);
    });

    it("records a mention when a fresh paragraph and its text arrive in one batched update", async () => {
      const { agent, id } = await setup();
      const client = connectYjsClient(agent);
      const frag = client.doc.getXmlFragment("default");

      // What the server sees when a burst of keystrokes into a new paragraph
      // is batched by the client: the paragraph, its text node, and the text
      // all in one transaction. No text-node event ever fires for it.
      client.doc.transact(() => {
        const para = new Y.XmlElement("paragraph");
        frag.insert(frag.length, [para]);
        const ytext = new Y.XmlText();
        para.insert(0, [ytext]);
        ytext.insert(0, "@scribe how many items?");
      });

      const result = await agent.agentAwaitEvents(id, {});
      const events = "events" in result ? result.events : [];
      const mentions = events.filter((e) => e.type === "mention");
      expect(mentions).toHaveLength(1);
      expect(mentions[0].payload).toMatchObject({ agent: "scribe", text: expect.stringContaining("@scribe") });

      // Typing on in that paragraph must not re-fire it.
      const cursor = "cursor" in result ? result.cursor : 0;
      const ytext = (frag.get(frag.length - 1) as Y.XmlElement).get(0) as Y.XmlText;
      ytext.insert(ytext.length, " please");
      const second = await agent.agentAwaitEvents(id, { cursor, timeoutMs: 20 });
      expect(("events" in second ? second.events : []).filter((e) => e.type === "mention")).toHaveLength(0);

      cleanup(client);
    });

    it("does not re-fire a body mention that is deleted and retyped: one invitation per document (#116)", async () => {
      const { agent, id } = await setup();
      const client = connectYjsClient(agent);

      const para = client.doc.getXmlFragment("default").get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      const base = ytext.length;
      for (const ch of " @scribe") {
        ytext.insert(ytext.length, ch);
      }
      const first = await agent.agentAwaitEvents(id, {});
      expect(("events" in first ? first.events : []).filter((e) => e.type === "mention")).toHaveLength(1);
      const cursor = "cursor" in first ? first.cursor : 0;

      ytext.delete(base, ytext.length - base);
      for (const ch of " @scribe") {
        ytext.insert(ytext.length, ch);
      }

      const second = await agent.agentAwaitEvents(id, { cursor, timeoutMs: 20 });
      expect(("events" in second ? second.events : []).filter((e) => e.type === "mention")).toHaveLength(0);
      cleanup(client);
    });

    it("stays silent for a body mention in a new block, in a split block, and after a restart, once invited (#116)", async () => {
      const { agent, id } = await setup();
      const client = connectYjsClient(agent);
      const frag = client.doc.getXmlFragment("default");

      const para = frag.get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(ytext.length, " @scribe first");
      const first = await agent.agentAwaitEvents(id, {});
      expect(("events" in first ? first.events : []).filter((e) => e.type === "mention")).toHaveLength(1);
      let cursor = "cursor" in first ? first.cursor : 0;

      // A second mention in a brand-new paragraph.
      client.doc.transact(() => {
        const p2 = new Y.XmlElement("paragraph");
        frag.insert(frag.length, [p2]);
        const t2 = new Y.XmlText();
        p2.insert(0, [t2]);
        t2.insert(0, "@scribe again");
      });
      // Enter after the first mention: its tail moves into a new block.
      client.doc.transact(() => {
        const tail = ytext.toString().slice(ytext.toString().indexOf(" @scribe"));
        ytext.delete(ytext.length - tail.length, tail.length);
        const p3 = new Y.XmlElement("paragraph");
        frag.insert(1, [p3]);
        const t3 = new Y.XmlText();
        p3.insert(0, [t3]);
        t3.insert(0, tail.trim());
      });
      const second = await agent.agentAwaitEvents(id, { cursor, timeoutMs: 20 });
      expect(("events" in second ? second.events : []).filter((e) => e.type === "mention")).toHaveLength(0);
      cursor = "cursor" in second ? second.cursor : cursor;
      cleanup(client);

      // A restart shares the store but starts with empty memory: the
      // invitation is on the roster row, not in a map of live blocks.
      const agent2 = new DocumentAgent({} as never, {} as never);
      await agent2.agentRead(id);
      const client2 = connectYjsClient(agent2);
      const p = client2.doc.getXmlFragment("default").get(0) as Y.XmlElement;
      (p.get(0) as Y.XmlText).insert(0, "Edited: ");
      const third = await agent2.agentAwaitEvents(id, { cursor, timeoutMs: 20 });
      expect(("events" in third ? third.events : []).filter((e) => e.type === "mention")).toHaveLength(0);
      cleanup(client2);
    });

    it("does not notify a present agent about a body mention; read_document points at it instead (#116)", async () => {
      const { agent, id } = await setup();
      await agent.agentJoin(id);
      const client = connectYjsClient(agent);

      const para = client.doc.getXmlFragment("default").get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(ytext.length, " over to @scribe");

      const result = await agent.agentAwaitEvents(id, { timeoutMs: 20 });
      expect(("events" in result ? result.events : []).filter((e) => e.type === "mention")).toHaveLength(0);

      const read = await agent.agentRead(id);
      expect("mentions" in read && read.mentions).toEqual([
        { anchor: expect.any(String), text: expect.stringContaining("@scribe") },
      ]);
      expect("mentions" in read && "blocks" in read && read.mentions[0].anchor).toBe(read.blocks[0].anchor);
      cleanup(client);
    });

    it("notifies a comment mention every time, present or not, and does not count its inline run as a body mention (#116)", async () => {
      const { agent, id } = await setup();
      await agent.agentJoin(id);
      const client = connectYjsClient(agent);

      // The browser writes the comment's text into the block as a hidden
      // run and the thread entry into the map, in one transaction.
      const para = client.doc.getXmlFragment("default").get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      client.doc.transact(() => {
        ytext.insert(ytext.length, "@scribe tighten this", { criticComment: {} });
        humanThread(client, "t-1", "@scribe tighten this");
      });

      const first = await agent.agentAwaitEvents(id, {});
      const mentions = ("events" in first ? first.events : []).filter((e) => e.type === "mention");
      expect(mentions).toHaveLength(1);
      expect(mentions[0].payload).toMatchObject({ agent: "scribe", text: "@scribe tighten this", threadId: "t-1" });
      expect(mentions[0].payload).not.toHaveProperty("invite");

      // A second comment naming the agent notifies again.
      const cursor = "cursor" in first ? first.cursor : 0;
      humanThread(client, "t-2", "@scribe and this");
      const second = await agent.agentAwaitEvents(id, { cursor });
      expect(("events" in second ? second.events : []).filter((e) => e.type === "mention")).toHaveLength(1);

      cleanup(client);
    });

    it("an agent's comment naming another agent notifies it, tagged with the actor (#116)", async () => {
      const { agent, id: scribe } = await setup(["comment"]);
      await agent.agentJoin(scribe);
      const muse = identity({ id: "email:muse@x.com", name: "muse", caps: ["comment"] });
      await agent.agentJoin(muse);

      const read = await agent.agentRead(muse);
      const anchor = "blocks" in read ? read.blocks[0].anchor : "";
      const result = await agent.agentComment(muse, { anchor, text: "@scribe your turn" });
      expect("threadId" in result).toBe(true);

      const forScribe = await agent.agentAwaitEvents(scribe, { timeoutMs: 20 });
      const mentions = ("events" in forScribe ? forScribe.events : []).filter((e) => e.type === "mention");
      expect(mentions).toHaveLength(1);
      expect(mentions[0].payload).toMatchObject({ agent: "scribe", actor: "muse", text: "@scribe your turn" });
    });

    it("records no events at all while the roster is empty", async () => {
      const agent = makeAgent();
      await agent.onRequest(new Request("https://do/", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Hello there." }),
      }));
      const client = connectYjsClient(agent);

      const para = client.doc.getXmlFragment("default").get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(ytext.length, " a human edit");

      // doc_changed digests used to be recorded above the roster check, so
      // every agentless document accrued rows nobody could ever read.
      expect(mockTables.get("events") ?? []).toEqual([]);

      // With an agent on the roster, the digest is recorded as before.
      await agent.agentJoin(identity());
      ytext.insert(ytext.length, " and another");
      expect((mockTables.get("events") ?? []).map((r) => r.type)).toContain("doc_changed");

      cleanup(client);
    });

    it("delivers a mention only to the agent it names", async () => {
      const { agent, id } = await setup();
      const museId = identity({ id: "email:muse@x.com", name: "muse" });

      const client = connectYjsClient(agent);
      const para = client.doc.getXmlFragment("default").get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      for (const ch of " @scribe") {
        ytext.insert(ytext.length, ch);
      }

      const forScribe = await agent.agentAwaitEvents(id, {});
      const scribeEvents = "events" in forScribe ? forScribe.events : [];
      expect(scribeEvents.filter((e) => e.type === "mention")).toHaveLength(1);

      const forMuse = await agent.agentAwaitEvents(museId, { timeoutMs: 20 });
      const museEvents = "events" in forMuse ? forMuse.events : [];
      expect(museEvents.some((e) => e.type === "mention")).toBe(false);
      // The broadcast digest still reaches everyone.
      expect(museEvents.some((e) => e.type === "doc_changed")).toBe(true);
      // ...and muse's cursor advanced past scribe's mention regardless.
      expect("cursor" in forMuse && forMuse.cursor).toBe(
        "cursor" in forScribe ? forScribe.cursor : -1,
      );

      cleanup(client);
    });

    describe("events between agents (#40)", () => {
      it("an agent's mention of another agent reaches the other, tagged with the actor, and never itself", async () => {
        const { agent, id: scribe } = await setup(["suggest", "comment"]);
        const drafter = identity({ id: "email:drafter@x.com", name: "drafter", caps: ["write"] });
        await agent.agentJoin(drafter);

        const result = await agent.agentInsert(drafter, {
          where: "append",
          markdown: "Over to you, @scribe.",
          pace: "instant",
        });
        expect(result).toEqual({ ok: true });

        const forScribe = await agent.agentAwaitEvents(scribe, { timeoutMs: 20 });
        const scribeEvents = "events" in forScribe ? forScribe.events : [];
        expect(scribeEvents.find((e) => e.type === "mention")).toMatchObject({
          payload: { agent: "scribe", actor: "drafter", text: expect.stringContaining("@scribe") },
        });
        expect(scribeEvents.find((e) => e.type === "doc_changed")).toMatchObject({ payload: { actor: "drafter" } });

        // The drafter hears nothing about its own edit, and its cursor still advances past it.
        const forDrafter = await agent.agentAwaitEvents(drafter, { timeoutMs: 20 });
        expect("events" in forDrafter ? forDrafter.events : null).toEqual([]);
        expect("cursor" in forDrafter && forDrafter.cursor).toBe(scribeEvents[scribeEvents.length - 1].seq);
      });

      it("an agent writing its own name is not a mention of itself", async () => {
        const { agent, id: scribe } = await setup(["suggest", "comment", "write"]);
        await agent.agentInsert(scribe, { where: "append", markdown: "Signed, @scribe.", pace: "instant" });
        const result = await agent.agentAwaitEvents(scribe, { timeoutMs: 20 });
        expect(("events" in result ? result.events : []).filter((e) => e.type === "mention")).toEqual([]);
      });

      it("an agent's reply in another agent's thread fires thread_reply for the author only", async () => {
        const { agent, id: scribe } = await setup(["comment"]);
        const muse = identity({ id: "email:muse@x.com", name: "muse", caps: ["comment"] });
        await agent.agentJoin(muse);

        const read = await agent.agentRead(scribe);
        const anchor = ("blocks" in read ? read.blocks : [])[0].anchor;
        const created = await agent.agentComment(scribe, { anchor, text: "thoughts?" });
        const threadId = "threadId" in created ? created.threadId : "";
        const before = await agent.agentAwaitEvents(muse, { timeoutMs: 20 });

        const replied = await agent.agentReply(muse, { threadId, text: "a few" });
        expect(replied).toMatchObject({ ok: true });

        const forScribe = await agent.agentAwaitEvents(scribe, { timeoutMs: 20 });
        expect(("events" in forScribe ? forScribe.events : []).find((e) => e.type === "thread_reply")).toMatchObject({
          payload: { agent: "scribe", threadId, actor: "muse" },
        });
        // The replier hears nothing about its own reply.
        const museCursor = "cursor" in before ? before.cursor : 0;
        const forMuse = await agent.agentAwaitEvents(muse, { cursor: museCursor, timeoutMs: 20 });
        expect("events" in forMuse ? forMuse.events : null).toEqual([]);
      });

      it("events_poll applies the same filter and carries the actor on the wire", async () => {
        const { agent, id: scribe } = await setup(["suggest", "comment"]);
        const drafter = identity({ id: "email:drafter@x.com", name: "drafter", caps: ["write"] });
        await agent.agentJoin(drafter);
        await agent.agentInsert(drafter, { where: "append", markdown: "New paragraph.", pace: "instant" });

        const forScribe = await agent.eventsPoll(scribe, { name: "document.changed" });
        expect("events" in forScribe ? forScribe.events : []).toHaveLength(1);
        expect(("events" in forScribe ? forScribe.events : [])[0].data).toMatchObject({ actor: "drafter" });

        const forDrafter = await agent.eventsPoll(drafter, { name: "document.changed" });
        expect("events" in forDrafter ? forDrafter.events : null).toEqual([]);
        // Filtered out, not left behind: the cursor moved past the row.
        expect("cursor" in forDrafter && forDrafter.cursor).toBe("cursor" in forScribe ? forScribe.cursor : "");
      });
    });

    it("delivers a thread_reply only to the agent that authored the thread", async () => {
      const { agent, id } = await setup(["comment"]);
      const museId = identity({ id: "email:muse@x.com", name: "muse", caps: ["comment"] });

      const read = await agent.agentRead(id);
      const anchor = ("blocks" in read ? read.blocks : [])[0].anchor;
      const created = await agent.agentComment(id, { anchor, text: "needs work" });
      const threadId = "threadId" in created ? created.threadId : "";

      const client = connectYjsClient(agent);
      const threadsMap = client.doc.getMap<string>("threads");
      const thread = JSON.parse(threadsMap.get(threadId)!);
      thread.replies.push({
        id: "r1",
        author: { name: "Nick", color: "#000", colorLight: "#000" },
        text: "thanks!",
        createdAt: Date.now(),
      });
      threadsMap.set(threadId, JSON.stringify(thread));

      const forScribe = await agent.agentAwaitEvents(id, {});
      expect(("events" in forScribe ? forScribe.events : []).some((e) => e.type === "thread_reply"))
        .toBe(true);

      const forMuse = await agent.agentAwaitEvents(museId, { timeoutMs: 20 });
      expect(("events" in forMuse ? forMuse.events : []).some((e) => e.type === "thread_reply"))
        .toBe(false);

      cleanup(client);
    });

    it("resolves empty after the timeout when no events occur (fake timers)", async () => {
      const { agent, id } = await setup();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

      const promise = agent.agentAwaitEvents(id, { timeoutMs: 50 });
      await waitForTimerRegistered();
      await vi.advanceTimersByTimeAsync(50);
      const result = await promise;

      expect(result).toEqual({ events: [], cursor: 0, retryAfterMs: 30_000 });
    });

    it("excludes already-seen events once the cursor advances past them", async () => {
      const { agent, id } = await setup();
      const client = connectYjsClient(agent);

      const para = client.doc.getXmlFragment("default").get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(ytext.length, " ping @scribe please");

      const first = await agent.agentAwaitEvents(id, {});
      const cursor = "cursor" in first ? first.cursor : -1;
      expect(cursor).toBeGreaterThan(0);

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const secondPromise = agent.agentAwaitEvents(id, { cursor, timeoutMs: 50 });
      await waitForTimerRegistered();
      await vi.advanceTimersByTimeAsync(50);
      const second = await secondPromise;

      expect(second).toEqual({ events: [], cursor, retryAfterMs: 30_000 });
      cleanup(client);
    });

    it("round-trips a comment and reply, and records a thread_reply event for a human reply", async () => {
      const { agent, id } = await setup(["comment"]);
      const read = await agent.agentRead(id);
      const anchor = ("blocks" in read ? read.blocks : [])[0].anchor;

      const created = await agent.agentComment(id, { anchor, quote: "Hello", text: "needs work" });
      expect("threadId" in created).toBe(true);
      const threadId = "threadId" in created ? created.threadId : "";

      const afterCreate = await agent.agentRead(id);
      const threads = "threads" in afterCreate ? afterCreate.threads : [];
      expect(threads).toHaveLength(1);
      expect(threads[0]).toMatchObject({
        id: threadId,
        commentText: "needs work",
        highlightText: "Hello",
        author: { name: "scribe" },
        resolved: false,
        replies: [],
      });

      // A human replies directly on the shared Y.Map, the same way
      // useThreads.addReply does client-side (an untagged — human-origin —
      // transaction).
      const client = connectYjsClient(agent);
      const threadsMap = client.doc.getMap<string>("threads");
      const raw = threadsMap.get(threadId)!;
      const thread = JSON.parse(raw);
      thread.replies.push({
        id: "r1",
        author: { name: "Nick", color: "#000", colorLight: "#000" },
        text: "thanks!",
        createdAt: Date.now(),
      });
      threadsMap.set(threadId, JSON.stringify(thread));

      const result = await agent.agentAwaitEvents(id, {});
      const events = "events" in result ? result.events : [];
      const threadReply = events.find((e) => e.type === "thread_reply");
      expect(threadReply).toMatchObject({
        type: "thread_reply",
        payload: { agent: "scribe", threadId },
      });

      cleanup(client);
    });

    it("agentComment requires the comment capability", async () => {
      const { agent, id } = await setup([]);
      const read = await agent.agentRead(id);
      const anchor = ("blocks" in read ? read.blocks : [])[0].anchor;
      const result = await agent.agentComment(id, { anchor, text: "hi" });
      expect(result).toMatchObject({ error: { code: "capability_denied" } });
    });

    describe("anchored comments and the thread lifecycle (#70, #71)", () => {
      async function commentOn(quote?: string, text = "needs work") {
        const { agent, id } = await setup(["comment"]);
        const read = await agent.agentRead(id);
        const anchor = ("blocks" in read ? read.blocks : [])[0].anchor;
        const created = await agent.agentComment(id, { anchor, quote, text });
        const threadId = "threadId" in created ? created.threadId : "";
        const markdown = async () => {
          const out = await agent.exportMarkdown();
          return "markdown" in out ? out.markdown : "";
        };
        return { agent, id, anchor, created, threadId, markdown };
      }

      it("with a quote lays down the browser's marks: highlight over the words, hidden comment after", async () => {
        const { created, threadId, markdown } = await commentOn("Hello");
        expect("threadId" in created).toBe(true);
        expect(threadId).toBe(threadIdForComment({ commentText: "needs work", highlightText: "Hello" }));
        expect(await markdown()).toBe("{==Hello==}{>>needs work<<} there.");
      });

      it("without a quote leaves a marker at the end of the block", async () => {
        const { markdown, threadId } = await commentOn(undefined, "hi");
        expect(await markdown()).toBe("Hello there.{>>hi<<}");
        expect(threadId).toBe(threadIdForComment({ commentText: "hi" }));
      });

      it("a quote that is not in the block is find_not_matched, with the block's text to retry from", async () => {
        const { created, markdown } = await commentOn("Goodbye");
        expect(created).toMatchObject({ error: { code: "find_not_matched", snippet: "Hello there." } });
        expect(await markdown()).toBe("Hello there.");
      });

      it("a quote copied from read_document's markdown still matches the words on the page (#90)", async () => {
        const { agent, id } = await setup(["comment"]);
        const read = await agent.agentRead(id);
        const anchor = ("blocks" in read ? read.blocks : [])[0].anchor;
        // The block reads "Hello there."; an agent quoting it as markdown adds syntax the text lacks.
        const created = await agent.agentComment(id, { anchor, quote: "**Hello** `there`", text: "why hello" });
        expect("threadId" in created).toBe(true);
        const out = await agent.exportMarkdown();
        expect("markdown" in out ? out.markdown : "").toBe("{==Hello there==}{>>why hello<<}.");
        const after = await agent.agentRead(id);
        expect(("threads" in after ? after.threads : [])[0]).toMatchObject({ highlightText: "Hello there" });
      });

      it("suggest's find tolerates copied markdown syntax too (#90)", async () => {
        const { agent, id } = await setup(["suggest", "comment"]);
        const read = await agent.agentRead(id);
        const anchor = ("blocks" in read ? read.blocks : [])[0].anchor;
        const result = await agent.agentSuggest(id, { anchor, find: "`Hello`", replacement: "Hi", pace: "instant" });
        expect(result).toEqual({ ok: true });
        const out = await agent.exportMarkdown();
        expect("markdown" in out ? out.markdown : "").toBe("{--Hello--}{++Hi++} there.");
      });

      it("a second comment with identical text gets its own thread id", async () => {
        const { agent, id, anchor, threadId } = await commentOn("Hello");
        const again = await agent.agentComment(id, { anchor, quote: "Hello", text: "needs work" });
        expect("threadId" in again && again.threadId).not.toBe(threadId);
      });

      it("resolve lifts the marks and keeps the words; reopen leaves the text alone", async () => {
        const { agent, id, threadId, markdown } = await commentOn("Hello");
        expect(await agent.agentResolveThread(id, { threadId })).toEqual({ ok: true, resolved: true });
        expect(await markdown()).toBe("Hello there.");
        let read = await agent.agentRead(id);
        expect(("threads" in read ? read.threads : [])[0]).toMatchObject({ id: threadId, resolved: true });

        expect(await agent.agentResolveThread(id, { threadId, resolved: false })).toEqual({ ok: true, resolved: false });
        read = await agent.agentRead(id);
        expect(("threads" in read ? read.threads : [])[0]).toMatchObject({ resolved: false });
        expect(await markdown()).toBe("Hello there.");
      });

      it("edit_comment rewrites the author's comment and its marker; anyone else is not_author", async () => {
        const { agent, id, threadId, markdown } = await commentOn("Hello");
        const muse = identity({ id: "email:muse@x.com", name: "muse", caps: ["comment"] });

        expect(await agent.agentEditComment(muse, { threadId, text: "mine now" })).toMatchObject({
          error: { code: "not_author" },
        });
        expect(await agent.agentEditComment(id, { threadId, text: "needs a citation" })).toEqual({ ok: true });
        expect(await markdown()).toBe("{==Hello==}{>>needs a citation<<} there.");
        const read = await agent.agentRead(id);
        expect(("threads" in read ? read.threads : [])[0]).toMatchObject({ commentText: "needs a citation" });
        expect(await agent.agentEditComment(id, { threadId, text: "   " })).toMatchObject({ error: { code: "invalid_params" } });
      });

      it("replies: the author may edit or delete their own, nobody else's", async () => {
        const { agent, id, threadId } = await commentOn("Hello");
        const muse = identity({ id: "email:muse@x.com", name: "muse", caps: ["comment"] });
        await agent.agentReply(muse, { threadId, text: "a few thoughts" });
        const replyId = (("threads" in (await agent.agentRead(id)) ? (await agent.agentRead(id) as { threads: { replies: { id: string }[] }[] }).threads : [])[0].replies[0]).id;

        expect(await agent.agentEditComment(id, { threadId, replyId, text: "x" })).toMatchObject({ error: { code: "not_author" } });
        expect(await agent.agentEditComment(muse, { threadId, replyId, text: "a few more thoughts" })).toEqual({ ok: true });
        expect(await agent.agentEditComment(muse, { threadId, replyId: "nope", text: "x" })).toMatchObject({ error: { code: "reply_not_found" } });
        expect(await agent.agentDeleteComment(id, { threadId, replyId })).toMatchObject({ error: { code: "not_author" } });
        expect(await agent.agentDeleteComment(muse, { threadId, replyId })).toEqual({ ok: true });
        const read = await agent.agentRead(id);
        expect(("threads" in read ? read.threads : [])[0].replies).toEqual([]);
      });

      it("delete_comment removes the author's thread with its marks; anyone else is not_author", async () => {
        const { agent, id, threadId, markdown } = await commentOn("Hello");
        const muse = identity({ id: "email:muse@x.com", name: "muse", caps: ["comment"] });
        expect(await agent.agentDeleteComment(muse, { threadId })).toMatchObject({ error: { code: "not_author" } });
        expect(await agent.agentDeleteComment(id, { threadId })).toEqual({ ok: true });
        expect(await markdown()).toBe("Hello there.");
        const read = await agent.agentRead(id);
        expect("threads" in read ? read.threads : null).toEqual([]);
        expect(await agent.agentDeleteComment(id, { threadId })).toMatchObject({ error: { code: "thread_not_found" } });
      });

      it("a person's thread: an agent may resolve it, not edit or delete it", async () => {
        const { agent, id } = await setup(["comment"]);
        const client = connectYjsClient(agent);
        client.doc.getMap<string>("threads").set(
          "t-human",
          JSON.stringify({
            id: "t-human",
            commentText: "hmm",
            author: { name: "Nick", color: "#000", colorLight: "#000", id: "anon-1" },
            createdAt: Date.now(),
            resolved: false,
            replies: [],
          }),
        );
        expect(await agent.agentEditComment(id, { threadId: "t-human", text: "x" })).toMatchObject({ error: { code: "not_author" } });
        expect(await agent.agentDeleteComment(id, { threadId: "t-human" })).toMatchObject({ error: { code: "not_author" } });
        expect(await agent.agentResolveThread(id, { threadId: "t-human" })).toEqual({ ok: true, resolved: true });
        cleanup(client);
      });

      it("every lifecycle RPC needs the comment capability", async () => {
        const { agent } = await setup(["comment"]);
        const suggestOnly = identity({ id: "email:s@x.com", name: "sugg", caps: ["suggest"] });
        for (const call of [
          agent.agentResolveThread(suggestOnly, { threadId: "x" }),
          agent.agentEditComment(suggestOnly, { threadId: "x", text: "y" }),
          agent.agentDeleteComment(suggestOnly, { threadId: "x" }),
        ]) {
          expect(await call).toMatchObject({ error: { code: "capability_denied" } });
        }
      });
    });

    it("agentReply appends a reply, attributed to the replying agent", async () => {
      const { agent, id } = await setup(["comment"]);
      const read = await agent.agentRead(id);
      const anchor = ("blocks" in read ? read.blocks : [])[0].anchor;
      const created = await agent.agentComment(id, { anchor, text: "hi" });
      const threadId = "threadId" in created ? created.threadId : "";

      const result = await agent.agentReply(id, { threadId, text: "reply text" });
      expect(result).toEqual({ ok: true });

      const after = await agent.agentRead(id);
      const threads = "threads" in after ? after.threads : [];
      expect(threads[0].replies).toHaveLength(1);
      expect(threads[0].replies[0]).toMatchObject({ text: "reply text", author: { name: "scribe" } });
    });

    it("agentReply returns thread_not_found for an unknown thread", async () => {
      const { agent, id } = await setup(["comment"]);
      const result = await agent.agentReply(id, { threadId: "nope", text: "x" });
      expect(result).toMatchObject({ error: { code: "thread_not_found" } });
    });

    it("records a thread_reply event only when a reply is actually added, not on a resolve toggle", async () => {
      const { agent, id } = await setup(["comment"]);
      const read = await agent.agentRead(id);
      const anchor = ("blocks" in read ? read.blocks : [])[0].anchor;
      const created = await agent.agentComment(id, { anchor, text: "needs work" });
      const threadId = "threadId" in created ? created.threadId : "";

      const client = connectYjsClient(agent);
      const threadsMap = client.doc.getMap<string>("threads");

      // Human resolves the thread (no reply added) — an untagged, human-
      // origin edit to an agent-authored thread that must NOT be mistaken
      // for a reply.
      const beforeResolve = JSON.parse(threadsMap.get(threadId)!);
      threadsMap.set(threadId, JSON.stringify({ ...beforeResolve, resolved: true }));

      const afterResolve = await agent.agentAwaitEvents(id, { timeoutMs: 20 });
      const eventsAfterResolve = "events" in afterResolve ? afterResolve.events : [];
      expect(eventsAfterResolve.some((e) => e.type === "thread_reply")).toBe(false);
      const cursorAfterResolve = "cursor" in afterResolve ? afterResolve.cursor : 0;

      // Now a real reply is added.
      const beforeReply = JSON.parse(threadsMap.get(threadId)!);
      beforeReply.replies.push({
        id: "r1",
        author: { name: "Nick", color: "#000", colorLight: "#000" },
        text: "thanks!",
        createdAt: Date.now(),
      });
      threadsMap.set(threadId, JSON.stringify(beforeReply));

      const afterReply = await agent.agentAwaitEvents(id, { cursor: cursorAfterResolve });
      const eventsAfterReply = "events" in afterReply ? afterReply.events : [];
      const threadReplyEvents = eventsAfterReply.filter((e) => e.type === "thread_reply");
      expect(threadReplyEvents).toHaveLength(1);
      expect(threadReplyEvents[0]).toMatchObject({ payload: { agent: "scribe", threadId } });

      cleanup(client);
    });

    it("agentComment and agentReply are rate-limited like the other mutation RPCs", async () => {
      const { agent, id } = await setup(["comment"]);
      const read = await agent.agentRead(id);
      const anchor = ("blocks" in read ? read.blocks : [])[0].anchor;

      // Pre-fill this agent's rate-limit log at the per-minute mutation
      // cap, driving checkRateLimit's denial path directly rather than via
      // that many real calls.
      const rosterRows = mockTables.get("roster") ?? [];
      const row = rosterRows.find((r) => r.name === "scribe")!;
      const now = Date.now();
      row.recent_mutations = JSON.stringify(
        Array.from({ length: RATE_LIMITS.principal.mutationsPerMinute }, () => ({ at: now, chars: 1 })),
      );

      const commentResult = await agent.agentComment(id, { anchor, text: "hi" });
      expect(commentResult).toMatchObject({ error: { code: "rate_limited" } });

      const replyResult = await agent.agentReply(id, { threadId: "whatever", text: "hi" });
      expect(replyResult).toMatchObject({ error: { code: "rate_limited" } });
    });

    it("gives a signed-in agent the principal limits and an anonymous agent the anonymous ones", async () => {
      const { agent, id } = await setup(["comment"]);
      const anon = identity({ kind: "anonymous", id: "anon:s1", name: "visitor", owner: null, caps: ["comment"] });
      const read = await agent.agentRead(id);
      const anchor = ("blocks" in read ? read.blocks : [])[0].anchor;
      await agent.agentRead(anon);

      // Each agent has written just past the anonymous hourly budget, in one
      // earlier edit, within the hour.
      const rosterRows = mockTables.get("roster") ?? [];
      const past = JSON.stringify([{ at: Date.now() - 1000, chars: RATE_LIMITS.anonymous.charsPerHour }]);
      for (const row of rosterRows) row.recent_mutations = past;

      expect(await agent.agentComment(id, { anchor, text: "signed in" })).not.toHaveProperty("error");
      expect(await agent.agentComment(anon, { anchor, text: "anonymous" })).toMatchObject({
        error: { code: "rate_limited", message: expect.stringContaining("fits in") },
      });
    });

    it("prunes events on doc expiry (alarm)", async () => {
      const { agent, id } = await setup();
      const client = connectYjsClient(agent);
      const para = client.doc.getXmlFragment("default").get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(ytext.length, " ping @scribe please");
      await agent.agentAwaitEvents(id, {});
      cleanup(client);

      await expireDoc(agent);

      expect(mockTables.get("events") ?? []).toEqual([]);
    });
  });

  /* ================================================================ */
  /*  Events polyfill (draft MCP Triggers & Events extension)          */
  /* ================================================================ */

  describe("events polyfill", () => {
    const SECRET = "whsec_" + btoa("0123456789abcdef01234567");
    const URL = "https://relay.example.com/hook";

    async function setupDoc(caps: AgentCapability[] = ["suggest", "comment"]) {
      const agent = makeAgent();
      await agent.onRequest(new Request("https://do/", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "# Title\n\nBody." }),
      }));
      const id = identity({ caps });
      // Enroll the subscriber so @scribe mentions register against the roster,
      // without joining: a body mention invites only an absent agent (#116).
      await agent.agentRead(id);
      return { agent, id };
    }

    function subsRows() {
      return (mockTables.get("subscriptions") ?? []) as Array<Record<string, unknown>>;
    }

    function mention(agent: InstanceType<typeof DocumentAgent>, text: string) {
      const client = connectYjsClient(agent);
      const para = client.doc.getXmlFragment("default").get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(ytext.length, text);
      cleanup(client);
    }

    /** Answers a verification challenge, or null when the POST is a delivery. */
    function echoChallenge(init?: RequestInit): Response | null {
      const body = JSON.parse(String(init?.body)) as { type?: string; challenge?: string };
      return body.type === "verification" ? Response.json({ challenge: body.challenge }) : null;
    }

    beforeEach(() => {
      vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => echoChallenge(init) ?? new Response("ok")));
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    });

    it("lists the event catalog", async () => {
      const { agent, id } = await setupDoc();
      const r = await agent.eventsList(id);
      expect("events" in r && r.events.map((e) => e.name)).toEqual([
        "comment.created",
        "document.changed",
        "mention",
        "document.expiring",
        "thread.reply",
      ]);
    });

    it("polls one event type with cursor advance and addressed filtering", async () => {
      const { agent, id } = await setupDoc();
      mention(agent, " ping @scribe please");

      const first = await agent.eventsPoll(id, { name: "mention" });
      if ("error" in first) throw new Error(first.error.message);
      expect(first.events).toHaveLength(1);
      expect(first.events[0]).toMatchObject({
        name: "mention",
        data: { doc_id: "test-doc", agent: "scribe" },
      });

      // Same events, different agent: addressed filtering yields nothing.
      const other = await agent.eventsPoll(identity({ id: "email:b@x.com", name: "other" }), {
        name: "mention",
      });
      if ("error" in other) throw new Error(other.error.message);
      expect(other.events).toHaveLength(0);
      expect(other.retryAfterMs).toBeGreaterThan(0);

      // Cursor advances past everything scanned.
      const again = await agent.eventsPoll(id, { name: "mention", cursor: first.cursor });
      if ("error" in again) throw new Error(again.error.message);
      expect(again.events).toHaveLength(0);
    });

    it("rejects unknown event names and bad cursors", async () => {
      const { agent, id } = await setupDoc();
      expect(await agent.eventsPoll(id, { name: "nope" })).toMatchObject({
        error: { code: "not_found" },
      });
      expect(await agent.eventsPoll(id, { name: "mention", cursor: "zzz" })).toMatchObject({
        error: { code: "invalid_params" },
      });
    });

    it("refuses webhook subscriptions from anonymous identities", async () => {
      const { agent } = await setupDoc();
      const anon = identity({ kind: "anonymous", id: "anon:s1", owner: null });
      const r = await agent.eventsSubscribe(anon, { name: "mention", url: URL, secret: SECRET });
      expect(r).toMatchObject({ error: { code: "capability_denied" } });
    });

    it("validates the secret and the URL", async () => {
      const { agent, id } = await setupDoc();
      expect(
        await agent.eventsSubscribe(id, { name: "mention", url: URL, secret: "whsec_short" }),
      ).toMatchObject({ error: { code: "invalid_params" } });
      expect(
        await agent.eventsSubscribe(id, { name: "mention", url: "https://10.0.0.1/h", secret: SECRET }),
      ).toMatchObject({ error: { code: "invalid_params" } });
      expect(
        await agent.eventsSubscribe(id, { name: "mention", url: "http://relay.example.com/h", secret: SECRET }),
      ).toMatchObject({ error: { code: "invalid_params" } });
    });

    it("grants TTL to the document's remaining lifetime and upserts idempotently", async () => {
      const { agent, id } = await setupDoc();
      const r1 = await agent.eventsSubscribe(id, { name: "mention", url: URL, secret: SECRET });
      if ("error" in r1) throw new Error(r1.error.message);
      // Fresh doc: remaining lifetime is ~99h, far beyond the old 24h cap.
      expect(new Date(r1.refreshBefore).getTime() - Date.now()).toBeGreaterThan(90 * 3600 * 1000);
      expect(r1.id).toMatch(/^sub_/);

      const r2 = await agent.eventsSubscribe(id, { name: "mention", url: URL, secret: SECRET });
      if ("error" in r2) throw new Error(r2.error.message);
      expect(r2.id).toBe(r1.id);
      expect(subsRows()).toHaveLength(1);
    });

    it("unsubscribes by key and errors on a missing subscription", async () => {
      const { agent, id } = await setupDoc();
      await agent.eventsSubscribe(id, { name: "mention", url: URL, secret: SECRET });
      expect(await agent.eventsUnsubscribe(id, { name: "mention", url: URL })).toEqual({ ok: true });
      expect(subsRows()).toHaveLength(0);
      expect(await agent.eventsUnsubscribe(id, { name: "mention", url: URL })).toMatchObject({
        error: { code: "not_found" },
      });
    });

    it("delivers a signed webhook on a matching event", async () => {
      const { agent, id } = await setupDoc();
      const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
      vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
        const echo = echoChallenge(init);
        if (echo) return echo;
        calls.push({
          url: String(url),
          headers: init.headers as Record<string, string>,
          body: String(init.body),
        });
        return new Response("ok", { status: 200 });
      }));

      await agent.eventsSubscribe(id, { name: "mention", url: URL, secret: SECRET });
      mention(agent, " hey @scribe look");
      await new Promise((r) => setTimeout(r, 10));

      expect(calls).toHaveLength(1);
      const call = calls[0];
      expect(call.url).toBe(URL);
      expect(call.headers["X-MCP-Subscription-Id"]).toMatch(/^sub_/);
      expect(call.headers["webhook-id"]).toMatch(/^test-doc_\d+$/);
      const body = JSON.parse(call.body) as { name: string; data: { agent: string } };
      expect(body).toMatchObject({ name: "mention", data: { agent: "scribe" } });

      // Signature verifies against the raw secret bytes.
      const { createHmac } = await import("node:crypto");
      const expected = createHmac("sha256", Buffer.from("0123456789abcdef01234567", "binary"))
        .update(`${call.headers["webhook-id"]}.${call.headers["webhook-timestamp"]}.${call.body}`)
        .digest("base64");
      expect(call.headers["webhook-signature"]).toBe(`v1,${expected}`);
    });

    it("does not deliver another agent's mention", async () => {
      const { agent, id } = await setupDoc();
      await agent.eventsSubscribe(id, { name: "mention", url: URL, secret: SECRET });
      const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      // Enroll a second agent, then mention only that one.
      await agent.agentJoin(identity({ id: "email:b@x.com", name: "other" }));
      mention(agent, " hi @other only");
      await new Promise((r) => setTimeout(r, 10));

      expect(fetchMock).not.toHaveBeenCalled();
    });

    describe("comments", () => {
      const person = { id: "human-1", name: "Nico", color: "#000", colorLight: "#fff" };
      const ada = () => identity({ id: "google:ada", name: "ada", label: "Ada's Claude" });
      const bob = () => identity({ id: "google:bob", name: "bob", label: "Bob's Claude" });

      function write(agent: InstanceType<typeof DocumentAgent>, id: string, change: (t: ThreadData) => void) {
        const client = connectYjsClient(agent);
        const threads = client.doc.getMap<string>("threads");
        const raw = threads.get(id);
        const thread: ThreadData = raw
          ? (JSON.parse(raw) as ThreadData)
          : { id, commentText: "", author: person, createdAt: 1, resolved: false, replies: [] };
        change(thread);
        threads.set(id, JSON.stringify(thread));
        cleanup(client);
      }
      const comment = (agent: InstanceType<typeof DocumentAgent>, id: string, text: string) =>
        write(agent, id, (t) => { t.commentText = text; t.highlightText = "Body"; });
      const answer = (agent: InstanceType<typeof DocumentAgent>, id: string, text: string) =>
        write(agent, id, (t) => { t.replies.push({ id: `r${t.replies.length}`, author: person, text, createdAt: 2 }); });
      async function heard(agent: InstanceType<typeof DocumentAgent>, who: AgentIdentity, name: string) {
        const r = await agent.eventsPoll(who, { name });
        if ("error" in r) throw new Error(r.error.message);
        return r.events.map((e) => e.data);
      }

      it("reports what people write to anyone subscribed, and never what agents write", async () => {
        const { agent } = await setupDoc();
        await agent.agentRead(ada());
        await agent.agentRead(bob());
        comment(agent, "t1", "Why?");
        expect(await agent.agentReply(ada(), { threadId: "t1", text: "Because." })).toMatchObject({ ok: true });
        answer(agent, "t1", "Really?");
        write(agent, "t1", (t) => { t.resolved = true; });
        expect(await heard(agent, bob(), "comment.created")).toEqual([
          { doc_id: "test-doc", thread_id: "t1", comment_id: "t1", is_reply: false, text: "Why?", quote: "Body", author: "Nico" },
          { doc_id: "test-doc", thread_id: "t1", comment_id: "r1", is_reply: true, text: "Really?", quote: "Body", author: "Nico" },
        ]);
      });

      it("tells every signed-in agent in a thread about a person's reply", async () => {
        const { agent } = await setupDoc();
        await agent.agentRead(bob());
        comment(agent, "t1", "Why?");
        await agent.agentReply(ada(), { threadId: "t1", text: "Because." });
        answer(agent, "t1", "Really?");
        expect(await heard(agent, ada(), "thread.reply")).toMatchObject([{ agent: "ada", threadId: "t1", text: "Really?" }]);
        expect(await heard(agent, bob(), "thread.reply")).toEqual([]);
      });

      it("does not take a person for the agent whose name they share", async () => {
        const { agent } = await setupDoc();
        await agent.agentRead(ada());
        write(agent, "t1", (t) => { t.commentText = "Mine"; t.author = { ...person, name: "ada" }; });
        answer(agent, "t1", "Reply");
        expect(await heard(agent, ada(), "thread.reply")).toEqual([]);
      });

      it("starts a cursorless poll from now for the extension, from the start for the tool", async () => {
        const { agent, id } = await setupDoc();
        comment(agent, "t1", "Before");
        const now = await agent.eventsPoll(id, { name: "comment.created", cursor: null, fromNow: true });
        if ("error" in now) throw new Error(now.error.message);
        expect(now.events).toEqual([]);
        comment(agent, "t2", "After");
        const next = await agent.eventsPoll(id, { name: "comment.created", cursor: now.cursor, fromNow: true });
        expect("events" in next && next.events.map((e) => e.data.text)).toEqual(["After"]);
        expect(await heard(agent, id, "comment.created")).toHaveLength(2);
      });

      describe("streams", () => {
        function listen(agent: InstanceType<typeof DocumentAgent>, ticket: string) {
          const frames: unknown[] = [];
          const conn = Object.assign(createConnection(), {
            state: null as unknown,
            setState(state: unknown) { this.state = state; },
            send(data: unknown) { frames.push(typeof data === "string" ? JSON.parse(data) : data); },
          });
          return agent
            .onConnect(conn as never, { request: new Request(`https://do/?events_ticket=${ticket}`) } as never)
            .then(() => ({ conn, frames }));
        }

        it("replays from the cursor, then delivers live, and carries no editor traffic", async () => {
          const { agent } = await setupDoc();
          await agent.agentRead(ada());
          comment(agent, "t1", "Missed");
          const opened = await agent.eventsStream(ada(), { name: "comment.created", cursor: "s0" });
          if ("error" in opened) throw new Error(opened.error.message);
          const { conn, frames } = await listen(agent, opened.ticket);
          comment(agent, "t2", "Live");
          await agent.agentInsert(ada(), { where: "append", markdown: "An edit" });
          expect(frames).toMatchObject([
            { occurrence: { data: { text: "Missed" } } },
            { occurrence: { data: { text: "Live" } } },
          ]);
          expect(conn.closed).toBe(false);
          await agent.revokeAgentEntry("ada");
          expect(conn.closeCode).toBe(4403);
        });

        it("spends a ticket once, and refuses one it never issued", async () => {
          const { agent } = await setupDoc();
          const opened = await agent.eventsStream(ada(), { name: "mention" });
          if ("error" in opened) throw new Error(opened.error.message);
          expect((await listen(agent, opened.ticket)).conn.closed).toBe(false);
          for (const ticket of [opened.ticket, "made-up", ""]) {
            const { conn, frames } = await listen(agent, ticket);
            expect(conn.closeCode).toBe(4401);
            expect(frames).toEqual([]);
          }
        });
      });

      describe("wakes", () => {
        type Wake = { principal: string; event: WakeEvent };
        async function wakeable(wake = vi.fn(async (_: Wake) => ({ fired: true, status: 200 }) as unknown)) {
          vi.useFakeTimers({ toFake: ["Date"] });
          const { agent } = await setupDoc();
          (agent as unknown as { registryStub: () => unknown }).registryStub = () =>
            Promise.resolve({ wake, addEnrollment: async () => {}, removeEnrollment: async () => {} });
          const owned = (i: AgentIdentity) => ({ ...i, owner: i.id });
          await agent.agentJoin(owned(ada()), undefined, { creator: true });
          await agent.agentRead(owned(bob()));
          const pass = async (ms: number) => {
            vi.setSystemTime(Date.now() + ms);
            await agent.alarm();
            await settle();
          };
          return { agent, wake, pass };
        }
        const settle = () => new Promise((r) => setTimeout(r, 0));

        it("wakes the creator once for comments that come together, after the last person has left", async () => {
          const { agent, wake, pass } = await wakeable();
          comment(agent, "t1", "One");
          comment(agent, "t2", "Two");
          await agent.onClose(createConnection() as never, 1000, "", true);
          await pass(10_000);
          expect(wake).not.toHaveBeenCalled();
          await pass(21_000);
          expect(wake).toHaveBeenCalledTimes(1);
          expect(wake.mock.calls[0][0]).toMatchObject({
            principal: "google:ada",
            event: { name: "comment.created", text: "One", threadId: "t1", also: [{ text: "Two", threadId: "t2" }] },
          });
        });

        it("wakes a mentioned agent at once, and only once when it is also the creator", async () => {
          const { agent, wake, pass } = await wakeable();
          comment(agent, "t1", "@ada why?");
          await settle();
          expect(wake).toHaveBeenCalledTimes(1);
          expect(wake.mock.calls[0][0].event).toMatchObject({ name: "mention" });
          await pass(60_000);
          expect(wake).toHaveBeenCalledTimes(1);
        });

        it("keeps a wake the Registry throttled and sends it later", async () => {
          const replies: unknown[] = [{ fired: false, reason: "throttled" }];
          const { agent, wake, pass } = await wakeable(vi.fn(async (_: Wake) => replies.shift() ?? { fired: true, status: 200 }));
          comment(agent, "t1", "@bob hello");
          await settle();
          expect(wake).toHaveBeenCalledTimes(1);
          await pass(32_000);
          expect(wake).toHaveBeenCalledTimes(2);
          expect(wake.mock.calls[1][0].event).toEqual(wake.mock.calls[0][0].event);
        });
      });
    });

    it("sends nothing to a callback that does not echo the challenge, and asks again only for a new URL", async () => {
      const { agent, id } = await setupDoc();
      vi.stubGlobal("fetch", vi.fn(async () => new Response("ok")));
      expect(await agent.eventsSubscribe(id, { name: "mention", url: URL, secret: SECRET })).toMatchObject({
        error: { code: "callback_endpoint", data: { reason: "challenge_failed" } },
      });
      expect(subsRows()).toHaveLength(0);

      const fetchMock = vi.fn(async (_url: string, init: RequestInit) => echoChallenge(init)!);
      vi.stubGlobal("fetch", fetchMock);
      await agent.eventsSubscribe(id, { name: "mention", url: URL, secret: SECRET });
      await agent.eventsSubscribe(id, { name: "comment.created", url: URL, secret: SECRET });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const other = identity({ id: "email:b@x.com", name: "other" });
      await agent.eventsSubscribe(other, { name: "mention", url: URL, secret: SECRET });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("suspends only after sustained failure, and re-subscribe reactivates", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const { agent, id } = await setupDoc();
      await agent.eventsSubscribe(id, { name: "mention", url: URL, secret: SECRET });
      const fetchMock = vi.fn(async () => new Response("no", { status: 500 }));
      vi.stubGlobal("fetch", fetchMock);

      // Delivery signs the payload with WebCrypto before its first fetch,
      // and that resolves on a real I/O tick the fake clock never waits
      // for, and every retry signs again. Spin real ticks until an attempt
      // has started, then advance the fake clock to the next one.
      const untilFetchCalls = async (n: number) => {
        while (fetchMock.mock.calls.length < n) {
          await new Promise((r) => setImmediate(r));
        }
        await new Promise((r) => setImmediate(r));
      };
      const burnRetries = async (from: number) => {
        await untilFetchCalls(from);
        await vi.advanceTimersByTimeAsync(1_000);
        await untilFetchCalls(from + 1);
        await vi.advanceTimersByTimeAsync(5_000);
        await untilFetchCalls(from + 2);
      };

      // A body mention invites once per document (#116), so the second
      // mention here is a comment, which notifies every time.
      const client = connectYjsClient(agent);
      const para = client.doc.getXmlFragment("default").get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(ytext.length, " one @scribe");
      await burnRetries(1);
      expect(subsRows()[0].failing_since).not.toBeNull();
      expect(subsRows()[0].active).toBe(1);

      // An hour later, still failing: now it suspends.
      await vi.advanceTimersByTimeAsync(61 * 60 * 1000);
      client.doc.getMap<string>("threads").set(
        "t-two",
        JSON.stringify({
          id: "t-two",
          commentText: "two @scribe",
          author: { name: "Ada", color: "#000", colorLight: "#fff" },
          createdAt: Date.now(),
          resolved: false,
          replies: [],
        }),
      );
      await burnRetries(4);
      expect(subsRows()[0].active).toBe(0);
      cleanup(client);

      // Re-subscribe reactivates and clears the failure clock.
      const r = await agent.eventsSubscribe(id, { name: "mention", url: URL, secret: SECRET });
      if ("error" in r) throw new Error(r.error.message);
      expect(subsRows()[0].active).toBe(1);
      expect(subsRows()[0].failing_since).toBeNull();
    });
  });

});
