# MCP Events: subscribing to a document's comments

An agent can subscribe to a document and hear each comment a person writes, without a routine, a token or a webhook set up by hand. This records what was built and why. It updates `2026-08-31-mcp-events-polyfill-plan.md`, which followed the February design sketch, and `2026-09-06-agent-wake-plan.md`, whose wakes now cover plain comments.

## Two clients, two dialects

Both follow [SEP-3415](https://modelcontextprotocol.io/seps/3415-events-extension), at different stages.

| | ChatGPT | Claude Code |
| - | - | - |
| Documentation | [MCP Events](https://developers.openai.com/plugins/build/mcp-events) | [Subscribe to events](https://code.claude.com/docs/en/mcp#subscribe-to-events-from-an-mcp-server) |
| Protocol | `initialize`, or 2026-07-28 | 2026-07-28 only |
| Delivery | webhook | stream or poll |
| Capability | top-level `events` | `extensions["io.modelcontextprotocol/events"]` |
| Failed callback | `-32015` | `-32027` |

Vapor declares events both ways. Clients that connect with `initialize` get the sketch's error codes; clients on 2026-07-28 get the final ones. `webhook-id` equals `eventId`, which ChatGPT requires and SEP-3415 forbids. ChatGPT is the client that uses webhooks, so its rule wins.

## Which comments fire what

- `comment.created` fires for every comment and reply a person writes, to anyone subscribed. One subscription is enough to watch a document.
- Comments agents write do not fire it. Two agents watching one document would otherwise answer each other without end.
- `thread.reply` goes to every agent that has written in the thread when a person replies, and to the thread's author alone when an agent does. Agents are matched by the `agent:<name>` author id. Matching on the display name missed every signed-in agent.
- `mention` is unchanged.

## Wakes

A plain comment wakes the agent that made the document with `create_document`, unless the comment was addressed to an agent by a mention or a reply. One comment gets one answer.

One wake starts one hosted session, so a plain comment waits 30 seconds for others and they go together. A mention or a reply goes at once, unless that agent was woken in the last 31 seconds. The queue is a table and the wait is the Durable Object's alarm, so the document can sleep through it. Before this, a second event within 30 seconds was dropped.

The last person leaving used to clear every scheduled task, including `document.expiring`. It now clears only presence and the idle snapshot.

## Protocol 2026-07-28

`workers/mcp-modern.ts` answers it on `/mcp`. The SDK in use predates the revision, so the envelope is handled there and `tools/*` is passed to an ordinary `McpServer` in the same process. `agents/vapor-server.ts` holds the tools for both.

`/mcp/anonymous` stays on sessions. An anonymous agent's identity is its session, and without one it would be a different agent on every request.

## Streams and the sleeping document

`events/stream` is a response that stays open. Held by the document's Durable Object, it would keep the document awake and billed for as long as anyone listened. The Worker holds it instead, with the heartbeat, and connects to the document over a WebSocket that survives hibernation. The socket opens with a single-use ticket from `eventsStream`, because `/agents/document-agent/:id` is public. Listener sockets get no editor traffic and do not count as people.

## Webhooks

- A callback must echo a signed challenge before its first delivery. The result is reused for the same principal and URL while a subscription to it is live. This also applies to the `events_subscribe` tool, so a receiver written against the old behaviour has to add the echo.
- Redirects are not followed. `410` and `413` are not retried.
- The cursor in a delivery never passes an event still being delivered.

## Left out

- Signing with the old and new secret during rotation.
- Resolving the callback's address before connecting. A Worker cannot; the check on literal private addresses stays.
- One subscription for all of a person's documents. Every subscription names one `doc_id`.
