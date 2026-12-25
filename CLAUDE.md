# CLAUDE.md

## This repo

vapor is a collaborative markdown editor — a fork of [mist](https://github.com/inanimate-tech/mist) that anyone can run as their own instance (`docs/self-hosting.md`). `npm run dev` for local development, `npm run deploy` (with `CLOUDFLARE_ACCOUNT_ID` set) to ship to Cloudflare Workers with the generic `wrangler.jsonc`; the reference instance, vapor.fyi, deploys with `npm run deploy:vapor.fyi` from `deploy/vapor.fyi.jsonc`. This is a fork: keep upstream's build tooling (ESLint config, CI) unchanged unless upstream changes it — don't propose tooling swaps here.

Work is tracked in GitHub issues on this repository; branches are `feat/<issue>-<slug>`. Issues and PRs go to `origin` (`arfct/vapor`), never to the `upstream` remote (`inanimate-tech/mist`): always pass `--repo arfct/vapor` to `gh issue create` / `gh pr create`, and check `gh repo set-default --view` before filing anything, since `gh` can default to upstream in a fork. Maintainers at Artifact additionally follow the [Artifact Primer](https://github.com/arfct/ops/tree/main/primer) for style, commits, and deployment; contributors to a fork don't need it.

### Portability rule

Nothing in `app/`, `agents/`, or `workers/` may name a host or a repository. The origin comes from the request (`url.origin`, or the root loader's `site` via `useSite()` in components); the rest comes from the optional vars `PUBLIC_ORIGIN`, `REDIRECT_HOSTS`, `OPERATOR_NAME`, `SOURCE_URL`, and `EMBED_HOSTS` (who may frame the instance; #121), resolved in `app/shared/site.ts`. The one allowed literal is the reference origin in `plugin/skills/vapor/SKILL.md`, which `workers/routes.ts` rewrites when serving `/skill.md`. Instance-specific config (domains, client ids) lives in `deploy/*.jsonc`, never in the generic `wrangler.jsonc`; `tests/unit/deploy-config.test.ts` keeps the two describing the same Worker.

### Start of Session

Read project documents to load context:

- `docs/design-system.md` — visual design, typography, colours, layout
- `docs/technical-architecture.md` — platform, framework stack, directory structure, critical rules
- `docs/plans/2026-08-30-agent-collaborators-design.md` — agent collaborators spec (tool surface, performance engine)
- `docs/plans/2026-08-30-identity-design.md` — identity phase spec (Google sign-in, MCP OAuth, counterpart agents)

Also check `plans/` for any active plan.

### Project Overview

vapor is a collaborative markdown editor — a cross between GitHub Gist and Google Docs. Users can quickly share and do multiplayer editing on markdown documents in real-time. Everything is public by URL. Sign-in (Google or Apple) is optional and adds identity/attribution, never a wall. Documents persist live with no save button. Documents auto-expire after 99 hours. AI agents can join documents as human-like collaborators over MCP (see "Agent collaborators" below).

Naming is "vapor" throughout: `APP_NAME`, page titles, the export frontmatter key (`vapor:`), and the theme localStorage key (`vapor-theme`).

### Tech Stack

- **Backend:** Cloudflare Workers + Durable Objects (SQLite storage)
- **Frontend:** React Router 7 (SSR) + Cloudflare Agents SDK
- **Editor:** TipTap 3 + Yjs (CRDT multiplayer)
- **Styling:** Tailwind CSS 4
- **Language:** TypeScript (strict mode)
- **Testing:** Vitest with v8 coverage

### Prerequisites

Requires Node.js 22+ (see `.nvmrc`; `nvm use` picks it up). Node 26 currently fails the three localStorage-based test files (`safe-storage`, `anon-identity`, `use-theme`) because it ships its own global `localStorage`; that is an environment issue, not a regression.

### Commands

```bash
npm run dev          # Local development server
npm run build        # Production build
npm run deploy       # Build and deploy to Cloudflare Workers (generic wrangler.jsonc → workers.dev or your routes)
npm run deploy:vapor.fyi  # The reference instance (deploy/vapor.fyi.jsonc)
npm run typecheck    # Full TypeScript type checking (runs cf-typegen + react-router typegen + tsc)
npm run lint         # ESLint
npm run test         # Vitest with coverage
npm run test:watch   # Vitest in watch mode
npm run cf-typegen   # Generate Cloudflare Worker types

# Run a single test file
npx vitest run tests/unit/lib/critic-parser.test.ts

# Run tests matching a pattern
npx vitest run -t "pattern"
```

### Architecture

See `docs/technical-architecture.md` for full details.

#### Directory Layout

- `agents/` — Server-side Durable Object agents: `DocumentAgent` (document state), `VaporMcp` (MCP server), `Registry` (global identity + OAuth state)
- `app/components/` — React UI components
- `app/lib/` — Editor logic, CriticMarkup, Yjs provider, utilities
- `app/shared/` — Constants and types shared between client and server
- `app/routes/` — File-based routing (`home.tsx`, `doc.$id.tsx`, `new.ts`)
- `workers/app.ts` — Cloudflare Worker entry point
- `workers/routes.ts` — Pure handlers for `/:id.md`, the `/mcp` help page, `/llms.txt`, `/skill.md`, host redirects, and `/auth/*`
- `deploy/` — Per-instance wrangler configs selected with `WRANGLER_CONFIG` (paths inside are relative to the file)
- `tests/` — Unit tests (`tests/unit/`) and integration tests (`tests/integration/`)

#### Routes

Documents render at the root path, not under `/docs`:

| Route | Handler |
|---|---|
| `/` | `home.tsx` |
| `/new` | `new.ts` |
| `/:id` | `doc.$id.tsx` — also `/:slug-:id`; the slug is the title (`app/shared/doc-url.ts`), the id resolves |
| `/:id.md` | `workers/routes.ts` — raw markdown export, slug optional |
| `/mcp` | `agents/mcp.ts` (`VaporMcp`) — OAuth-gated MCP server; protocol 2026-07-28 goes to `workers/mcp-modern.ts` |
| `/mcp/anonymous` | `agents/mcp.ts` (`VaporMcp`) — tokenless MCP server |
| `/auth/*` | `workers/routes.ts` — Google sign-in sessions |
| `/:id.epub`, `/:id/print` | `workers/routes.ts` — EPUB export and the printable page (Save as PDF), both from `app/shared/epub.ts` with the page's type (`READING_CSS`) |
| `/me/devices`, `/:id/send` | `workers/device-routes.ts` — Send to Kindle (mail via `workers/kindle.ts`) / reMarkable (`workers/remarkable.ts`) |
| `/skill.md`, `/llms.txt` | `workers/routes.ts` — the plugin skill and the MCP guide, rewritten to the serving origin |
| `/oauth/*`, `/.well-known/oauth-*`, `/.well-known/openid-configuration` | `workers/oauth.ts` — OAuth 2.1 AS for MCP, plus OIDC discovery and `/oauth/userinfo` (sub/email/email_verified); `scope` echoes honoured OpenID scopes + granted caps |
| `/.well-known/openai-apps-challenge` | `workers/routes.ts` — serves `OPENAI_APPS_CHALLENGE` for ChatGPT plugin-directory domain verification (#103) |
| `/agents/*` | `agents/document.ts` (`DocumentAgent`) — Yjs WebSocket |

Root slugs share one namespace with a small reserved-word list (`app/shared/constants.ts`); the id generator and the `/:id` loader both guard against collisions. Document URLs carry the title as a slug before the id (`/agent-identity-plan-26g5wsew`); `parseDocumentSegment` reads either form, the layout rewrites the visible URL as the title changes, and the loader renders the document's title and first paragraph into the page's `<title>` and Open Graph tags.

#### Import Path Alias

`~` resolves to `app/` (configured in tsconfig and vitest). Use `~/lib/foo` instead of relative paths.

#### Critical Rule: No `addToHistory: false` on appended transactions

Undo/redo is the Yjs `UndoManager` behind `@tiptap/extension-collaboration` (⌘Z, ⇧⌘Z, ⌘Y, and the Format menu's Undo/Redo). The y-sync plugin folds every ProseMirror transaction from one update into one Yjs transaction and takes the batch's history flag from the *last* transaction it saw, so a plugin's appended transaction flagged `addToHistory: false` (as `BlockId` once did) silently excludes the person's own edit from undo. Appended transactions must not carry that flag; undoing the batch restores their attrs along with the content.

#### Critical Rule: Server/Client Separation

Client-side React components must **never** import from `agents/`. The `agents` package uses `cloudflare:` protocol imports that don't exist in the browser. Use `app/shared/` for types needed by both sides.

#### Real-Time Collaboration Flow

The multiplayer system works as follows:

1. **`DocumentAgent`** (`agents/document.ts`) — a Durable Object that holds a Yjs `Y.Doc` in memory, persists state to SQLite on every update, and relays Yjs sync/awareness messages between connected WebSocket clients.
2. **`yjs-provider.ts`** (`app/lib/`) — client-side WebSocket provider that connects to the agent at `/agents/document-agent/:docId` and handles Yjs sync protocol encoding/decoding.
3. **TipTap** uses `@tiptap/extension-collaboration` (bound to the Yjs doc's `XmlFragment`) and `@tiptap/extension-collaboration-caret` for cursor awareness.
4. **Worker entry** (`workers/app.ts`) — `routeAgentRequest()` intercepts `/agents/:agent/:name` requests before React Router handles the rest.

#### CriticMarkup / Suggest Mode

Track-changes functionality spans multiple files:

- `app/lib/critic-marks.ts` — ProseMirror mark definitions (criticAddition, criticDeletion, criticComment, criticHighlight) with `inclusive: false`
- `app/lib/suggest-mode.ts` — ProseMirror plugin that intercepts edits and applies addition/deletion marks instead of direct changes
- `app/lib/critic-parser.ts` — Parses CriticMarkup syntax (`{++ ++}`, `{-- --}`, etc.) into clean text + mark ranges
- `app/lib/critic-serializer.ts` — Serializes marks back to CriticMarkup delimiter syntax
- `app/lib/critic-markup.ts` — TipTap extension that wires up the CriticMarkup marks and delimiter decorations

#### Durable Object wake hygiene

A Durable Object bills for every moment it is awake, and a pending timer keeps it awake, so `DocumentAgent` holds no timer longer than the 1-second persistence debounce. Everything else waits on the DO's single alarm: a `schedule` table of deadlines (`idle:<agent>` presence expiry, `snapshot` for the idle version) that `armAlarm()` serves alongside the document's 99-hour expiry; the alarm handler runs what is due, then either re-arms or expires the document. y-protocols' `Awareness` starts a 3-second `setInterval` on construction — `ensureInitialised()` clears it and `pruneOutdatedAwareness()` does that job on incoming awareness traffic. Do not add `setInterval` or a long `setTimeout` to the agent; book a scheduled task instead. See `docs/plans/2026-08-31-sleeping-tabs-plan.md` and #58.

#### Send to Kindle / reMarkable (#100)

`app/shared/epub.ts` builds a single-chapter EPUB 3 with `fflate` from the document's markdown (CriticMarkup resolved as accepted, comments and `agent` fences dropped, attachment images fetched from R2 and packaged); `GET /:id.epub` serves it. `SendDialog.tsx` (header menu "Send to device", Share menu) saves a Kindle address or pairs a reMarkable (`/me/devices`; the reMarkable device token is sealed with the wake key in the Registry) and `POST /:id/send` delivers: Kindle by email through Resend when `RESEND_API_KEY` + `SEND_FROM_EMAIL` are set, reMarkable through its cloud upload endpoint. Delivery clients are pure and fetch-injected; neither can be exercised in tests beyond request shape.

#### Version history

`DocumentAgent` keeps a `versions` table of markdown snapshots (policy in `app/shared/version-policy.ts`, HTTP handler in `agents/version-routes.ts`, dialog in `app/components/HistoryDialog.tsx`). Restore is an ordinary `"agent"`-origin edit; see `docs/markdown-and-criticmarkup.md` and `docs/plans/2026-09-05-version-history-plan.md`.
#### Attachments

Files live in R2 (`ATTACHMENTS` binding, keyed `<docId>/<attachmentId>`), metadata in the document's `attachments` table, per-account budgets in the Registry's `upload_ledger`. Policy in `app/shared/attachment-policy.ts`; upload/serve handlers in `workers/attachments.ts` (pure, tested) wired from `workers/app.ts`; the editor node in `app/lib/attachment.ts`; the MCP `attach` tool in `agents/mcp.ts`. Uploads require sign-in. See `docs/plans/2026-09-05-attachments-plan.md`.

#### Mentions and slash commands

Both are `@tiptap/suggestion` popups (`app/lib/suggestion-popup.ts`, `app/components/SuggestionList.tsx`). A mention is a token `@slug[+agent]~sid` carrying a short public id (grammar, matching, and ranking in `app/shared/agent-protocol.ts`; ids in `app/shared/short-id.ts`), stored as a `mention` node (`app/lib/mention.ts`, mirrored in `richSchema`) that shows the name and hides the id. Completion is `app/lib/mention-suggestion.ts` in the body and in `CommentEditor`; a typed email resolves through `GET /auth/resolve` and is never written into the document. `/` at the start of a block runs `app/lib/slash-commands.ts`, whose items mirror the Format menu. See `docs/markdown-and-criticmarkup.md`, issue #51, and `docs/plans/2026-09-06-agent-identity-plan.md`.

#### Agent collaborators

AI agents connect as MCP clients and edit through the same CriticMarkup/Yjs machinery humans use, with a performance engine that paces their typing to look human. Full design: `docs/plans/2026-08-30-agent-collaborators-design.md`.

- **`VaporMcp`** (`agents/mcp.ts`) — an `McpAgent` (Cloudflare Agents SDK) served at `/mcp`. Stateless per document: each tool call names a `doc_id` and forwards to that doc's `DocumentAgent` via DO-to-DO RPC. Tool schemas and definitions live in `agents/mcp-tools.ts`; every `ToolDef` also carries `title`, an `output` shape (build with `output()`: every key optional plus `error`, because the SDK validates `structuredContent` against it on each call and every tool can fail), MCP `annotations` (use the `READ`/`WRITE`/`DESTRUCTIVE`/`PRESENCE` presets), and `securitySchemes` (`ANY_CALLER`/`CAN_SUGGEST`/`CAN_WRITE`/`SIGNED_IN`, sent via `_meta` since the SDK has no field for them). `jsonContent` returns results as text and `structuredContent` both.
- **`DocumentAgent`** (extended) — owns the agent roster, performance queue, and event log alongside the Yjs doc; all mutations happen inside the DO that owns the document. Agent RPCs take a verified `AgentIdentity` (principal or anonymous) and enroll it into the roster on first touch — there are no per-doc tokens. Agent writes run in transactions tagged `agentOrigin(name)` (`{ kind: "agent", actor }`), so the mention / thread_reply / doc_changed observers fire for them like human edits, with `payload.actor` set; each agent's poll drops its own. The bare `"agent"` origin is reserved for system writes (import, restore) that fire nothing.
- **Patch over replace** (#59) — `patch(doc_id, markdown, anchors?)` takes the whole new markdown and applies the smallest set of block operations that gets there: `app/shared/block-patch.ts` diffs block texts (LCS, with runs paired position by position so a rewritten block keeps its id), and `agentPatch` applies them back to front inside one transaction, since every index is against the document as read. Untouched blocks keep their ids, their anchored comments, and their attribution. The diff runs inside the DO, so there is no read/write window, but the agent's markdown still carries its own idea of every block: `anchors` is checked for the blocks the patch would touch, and an edit elsewhere does not block it. Charged for what the patch adds (`patchCharge`). A patch that would empty a non-empty document is refused as `empty_patch`.
- **Events** — `agents/events.ts` (catalog, signing, callback verification), `agents/events-methods.ts` (the `events/*` methods for both protocol eras), `agents/vapor-server.ts` (tools and identity, without a transport), `workers/mcp-modern.ts` (protocol 2026-07-28 on `/mcp`, including `events/stream`). `comment.created` fires for what people write and never for what agents write; keep it that way, or two agents answer each other forever. A stream lives in the Worker and listens over a hibernating WebSocket: use `editorConnections()` when you mean people, since `getConnections()` includes those listeners. See `docs/plans/2026-12-25-mcp-events-plan.md`.
- **Mentions** (#116) — where an `@agent` is written decides what it does. In a comment or a thread reply it records a `mention` event every time (the threads observer, on a new thread's `commentText` or a new reply). In the body it is a pointer, not a notification: `inviteMentioned` fires one `mention` (`invite: true`) per document, only while the agent is not present (joined and not idle) and only if `roster.invited_at` is null, then stamps it; policy in `app/shared/mention-policy.ts`. Inline `{>>…<<}` runs are stripped before the body scan so a comment is not counted twice. `read_document` returns `mentions`, the blocks that name the caller, so a present agent finds what it should look at.
- **Range replace safety** — `replace` takes optional `anchors` (every anchor in the range); `staleAnchors` verifies them before charging or queueing and again at apply time, returning `stale_block` naming the changed blocks. `replaceCharge` bills the hourly budget for added lines only (#59).
- **Block-level reads** (#87) — `read_changes(doc_id, cursor)` returns the blocks that moved since its cursor rather than the whole document, so a polling agent does not pull the full markdown to find one edit. `DocumentAgent` keeps a `block_changes` table (`seq`, `block_id`, `kind`) appended by the fragment observer, which maintains a set of the fragment's block ids ahead of every guard: a block that leaves cannot be named from the Yjs event, and a system write like a restore must not look like stillness. `app/shared/block-changes.ts` is the pure part. The cursor is its own sequence, not the events one, because `doc_changed` is digested to one event per 30 seconds while blocks change on every keystroke. Rows are written only while an agent is on the roster, capped at 5,000, and a cursor older than the rows kept is answered `truncated`.
- **Lifetime and listing** — `read_document` and `create_document` return `created_at`/`expires_at`; `document.expiring` (`doc_expiring`) fires once, six hours before deletion, from the alarm-scheduled `expiring` task booked at creation or on an agent's first enrollment (#83). Signed-in enrollments are mirrored to the Registry (`docs:<principal>`, `addEnrollment`/`removeEnrollment`/`listEnrollments`) so `list_documents` can answer "what was I working on"; expiry and `list_documents` itself prune them (#84).
- **Standing instructions** — the `agentInstructions` block (`app/lib/agent-instructions.ts`, ```` ```agent ```` fence) steers agents by design and is editable by anyone with the link, so it is treated as untrusted content (#82): local edits stamp `editedBy`/`editedAt` (carried in the fence info: ```` ```agent by="Ada" at=… ````), `read_document` returns the text through `instructionsForAgents` — a fixed notice bounding its authority to work within the document, plus each block's editor — and `instruction_sources`. Never present it to agents as operator instructions.
- **Comments over MCP** — `agentComment` writes the browser's inline marks (highlight over the quote, hidden `criticComment` run with the text; `findInBlock`/`findCommentRun` in `agents/document.ts`) plus the thread map entry, keyed by `threadIdForComment` (`app/shared/thread-id.ts`) so clients converge on one thread. `agentResolveThread`, `agentEditComment`, `agentDeleteComment` mirror useThreads' resolve/delete; edit and delete are author-only, judged by the `agent:<name>` author id stamped on agent comments and replies.
- **`workers/routes.ts`** — pure (no `cloudflare:` imports) handlers for `GET /:id.md`, the MCP help page, and `/auth/*` sign-in, wired into `workers/app.ts`.
- **Wake targets** — a signed-in person's identity-wide "how to wake my agent" (a Claude Code routine or a webhook), stored sealed in the Registry and fired from `DocumentAgent.recordEvent` for mentions, thread replies, and plain comments on a document the agent created, queued in `wake_queue` so that a burst is one wake. Policy in `app/shared/wake-policy.ts`, sealing in `app/shared/wake-crypto.ts`, routes in `workers/wake-routes.ts` (`/me/wake`), UI in `app/components/WakeSection.tsx`. See `docs/plans/2026-09-06-agent-wake-plan.md`.

#### Identity (Google sign-in + MCP OAuth)

Ported from subpixel's dependency-free auth stack. Full design: `docs/plans/2026-08-30-identity-design.md`.

- **`app/lib/auth.server.ts`** — Google ID-token verification (WebCrypto), HMAC session JWTs, the `vp_session` cookie. Identity is a principal (`google:<sub>`, server-side only); each profile has a public eight-character `uid` that is all clients ever see. Sign-in is optional.
- **`agents/registry.ts`** (`Registry` DO, one `"global"` instance) — profiles (with the legacy `email:` principal re-keyed on sign-in), email → person resolution for mentions, wake targets, and OAuth clients/codes/refresh tokens. People are circles and agents are hexagons with their client's mark (`app/components/Avatar.tsx`).
- **Personal access tokens** (#85) — `vpt_…` bearers minted at `/me/tokens` (`workers/token-routes.ts`, UI `TokenSection.tsx` in the invite dialog's Other tab), stored hashed in the Registry (`pat:<sha256>`, index `pats:<principal>`), resolved on `/mcp` by `Registry.lookupAccessToken` before the JWT path. Same claims shape as an OAuth access token; revocation deletes the record.
- **`workers/oauth.ts`** — OAuth 2.1 AS (PKCE, dynamic registration, discovery). Access tokens are 1-hour session JWTs carrying the granted capabilities; the consent page (`app/lib/oauth-pages.ts`) is where write is granted. `/mcp` requires one of these; `/mcp/anonymous` needs none.
- Secrets: `SESSION_SECRET` (Workers secret), `GOOGLE_CLIENT_ID` and `APPLE_CLIENT_ID` (public vars). See `.dev.vars.example`. All optional: without them an instance is anonymous-only.

#### Testing Constraints

- The `agents` package uses `cloudflare:` imports — it **cannot** be imported in plain Vitest. Test agent logic through integration tests or mock the imports. Unit tests should focus on pure logic in `app/lib/` and `app/shared/`.
- Coverage minimums are fixed at what `main` had on 2026-12-25 (see `vitest.config.ts`). Raise them when coverage rises; do not lower them to pass a PR.
- Tests live in `tests/unit/` and `tests/integration/`, mirroring the source structure.

#### ESLint Conventions

- Unused variables must be prefixed with `_` (e.g., `_args`, `_ctx`).
- Tagged template expressions are allowed (for `this.sql` in Durable Objects).
