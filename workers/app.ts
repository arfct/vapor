import { createRequestHandler, RouterContextProvider } from "react-router";
import { routeAgentRequest, getAgentByName } from "agents";
import { cloudflareContext } from "../app/lib/cloudflare.server";
import { VaporMcp, type VaporMcpProps } from "../agents/mcp";
import { createMcpServer, SERVER_INSTRUCTIONS, serverInfo, VaporServer } from "../agents/vapor-server";
import { handleModernMcp, isModernMcp } from "./mcp-modern";
import {
  handleRawMarkdown,
  handleMcpHelp,
  handleLlmsTxt,
  handleAuth,
  handleSkill,
  handleEpub,
  handleAppsChallenge,
  handlePrint,
  buildDocumentEpub,
  type EpubDeps,
  redirectHost,
  redirectLegacyDocPath,
  type MarkdownStub,
} from "./routes";
import { verifyAppleIdToken, verifyGoogleIdToken, verifySessionToken } from "../app/lib/auth.server";
import { handleOAuth, OAUTH_CORS } from "./oauth";
import { handleAttachmentUpload, handleAttachmentServe } from "./attachments";
import { buildAttachmentDeps } from "./attachment-deps";
import { handleWakeRoutes } from "./wake-routes";
import { handleTokenRoutes } from "./token-routes";
import { handleDeviceRoutes } from "./device-routes";
import { kindleMailerFromEnv, sendToKindle } from "./kindle";
import { pairRemarkable, remarkableUserToken, uploadToRemarkable } from "./remarkable";
import { isAccessToken } from "../app/shared/token-policy";
import { agentMention, type AgentCapability } from "../app/shared/agent-protocol";
import { embedHosts } from "../app/shared/site";
import { framedResponse, guardCrossSiteWrite, sessionUpgrade } from "./framing";
import type Registry from "../agents/registry";

export { default as DocumentAgent } from "../agents/document";
export { default as Registry } from "../agents/registry";
export { VaporMcp };

const requestHandler = createRequestHandler(
  () => import("virtual:react-router/server-build"),
  import.meta.env.MODE
);

const mcpHandler = VaporMcp.serve("/mcp", { binding: "VaporMcp" });
const anonMcpHandler = VaporMcp.serve("/mcp/anonymous", { binding: "VaporMcp" });

/** Session cookie lifetime, as /auth/* mints it (workers/routes.ts). */
const SESSION_COOKIE_SECONDS = 30 * 24 * 60 * 60;

export default {
  // Framing (#121): a cross-site write goes on signed out, since the
  // session cookie may be SameSite=None; every HTML response says who may
  // frame it (EMBED_HOSTS); a first-party page load re-sets an old Lax
  // session cookie as None, once. See workers/framing.ts.
  async fetch(request, env, ctx) {
    const hosts = embedHosts(env);
    const guarded = guardCrossSiteWrite(request);
    const upgrade = sessionUpgrade(guarded, SESSION_COOKIE_SECONDS, hosts.length > 0);
    const response = await handle(guarded, env, ctx, hosts.length > 0);
    return framedResponse(response, hosts, upgrade);
  },
} satisfies ExportedHandler<Env>;

async function handle(request: Request, env: Env, ctx: ExecutionContext, framed: boolean): Promise<Response> {
  const url = new URL(request.url);

  // Redirect alias hostnames (REDIRECT_HOSTS) to the canonical origin
  // (PUBLIC_ORIGIN). Must run before all other handlers since it operates
  // on the hostname level. A no-op unless both vars are set.
  const redirectResponse = redirectHost(request, env);
  if (redirectResponse) {
    return redirectResponse;
  }

  // Documents used to live under /docs/:id. Links shared before the move
  // are still live (docs last 99 hours), so 301 them to the root-level URL
  // rather than letting React Router 404 them.
  const legacyDocResponse = redirectLegacyDocPath(request);
  if (legacyDocResponse) {
    return legacyDocResponse;
  }

  // /oauth/* + the OAuth discovery documents — the authorization server
  // MCP clients use to connect with the user's identity.
  if (
    url.pathname.startsWith("/oauth") ||
    url.pathname.startsWith("/.well-known/oauth-") ||
    url.pathname.startsWith("/.well-known/openid-configuration")
  ) {
    const registry = (await getAgentByName(
      env.Registry,
      "global",
    )) as unknown as Registry;
    const oauthResponse = await handleOAuth(request, {
      secret: env.SESSION_SECRET ?? "",
      registry,
      lookupAccessToken: (token) => registry.lookupAccessToken(token),
      displayName: async (principal) => (await registry.getProfile(principal)).profile?.displayName ?? null,
    });
    if (oauthResponse) {
      return oauthResponse;
    }
  }

  // /auth/* — sign-in sessions (Google, Apple). Optional everywhere; only mints and
  // reads the vp_session cookie.
  if (url.pathname.startsWith("/auth/")) {
    const registry = (await getAgentByName(
      env.Registry,
      "global",
    )) as unknown as Registry;
    const authResponse = await handleAuth(request, {
      secret: env.SESSION_SECRET ?? "",
      googleClientId: env.GOOGLE_CLIENT_ID ?? "",
      appleClientId: env.APPLE_CLIENT_ID ?? "",
      verifyGoogle: verifyGoogleIdToken,
      verifyApple: verifyAppleIdToken,
      upsertProfile: (principal, info) => registry.upsertProfile(principal, info),
      getProfile: (principal) => registry.getProfile(principal),
      resolveEmail: (requester, email) => registry.resolveEmail(requester, email),
      framed,
    });
    if (authResponse) {
      return authResponse;
    }
  }

  // /me/wake — the signed-in person's wake target (how vapor wakes their
  // agent on a mention). Same-origin cookie routes over Registry RPCs.
  if (url.pathname === "/me/wake" || url.pathname === "/me/wake/test") {
    const registry = (await getAgentByName(env.Registry, "global")) as unknown as Registry;
    const wakeResponse = await handleWakeRoutes(request, {
      secret: env.SESSION_SECRET ?? "",
      agentNameFor: async (principal) => {
        const { profile } = await registry.getProfile(principal);
        return profile ? agentMention(profile.displayName, profile.uid) : "agent";
      },
      getTarget: (principal) => registry.getWakeTarget(principal),
      setTarget: (principal, input) => registry.setWakeTarget(principal, input),
      deleteTarget: (principal) => registry.deleteWakeTarget(principal),
      wake: (args) => registry.wake(args),
    });
    if (wakeResponse) return wakeResponse;
  }

  // /:id.epub — the document as an EPUB, attachments embedded (#100).
  const epubDeps: EpubDeps = {
    getStub: (id) => getAgentByName(env.DocumentAgent, id) as unknown as ReturnType<EpubDeps["getStub"]>,
    getAttachment: async (docId, attachmentId) => {
      const object = await env.ATTACHMENTS.get(`${docId}/${attachmentId}`);
      return object ? new Uint8Array(await object.arrayBuffer()) : null;
    },
  };
  const epubResponse = (await handleEpub(request, epubDeps)) ?? (await handlePrint(request, epubDeps));
  if (epubResponse) return epubResponse;

  // /me/devices and /:id/send — Send to Kindle / reMarkable (#100).
  if (url.pathname === "/me/devices" || /^\/[a-z0-9]{8}\/send$/.test(url.pathname)) {
    const registry = (await getAgentByName(env.Registry, "global")) as unknown as Registry;
    const deviceResponse = await handleDeviceRoutes(request, {
      secret: env.SESSION_SECRET ?? "",
      getDevices: (p) => registry.getDevices(p),
      setKindleEmail: (p, email) => registry.setKindleEmail(p, email),
      pairRemarkable: (code) => pairRemarkable(code),
      setRemarkableToken: (p, token) => registry.setRemarkableToken(p, token),
      clearRemarkable: (p) => registry.clearRemarkable(p),
      openRemarkableToken: (p) => registry.openRemarkableToken(p),
      allowSend: (p) => registry.allowSend(p),
      mailer: kindleMailerFromEnv(env),
      displayName: async (p) => (await registry.getProfile(p)).profile?.displayName ?? null,
      buildEpub: (docId, origin) => buildDocumentEpub(docId, epubDeps, origin),
      sendKindle: (mailer, message) => sendToKindle(mailer, message),
      remarkableUserToken: (token) => remarkableUserToken(token),
      uploadRemarkable: (token, file) => uploadToRemarkable(token, file),
    });
    if (deviceResponse) return deviceResponse;
  }

  // /me/tokens — the signed-in person's personal access tokens (#85).
  if (url.pathname === "/me/tokens") {
    const registry = (await getAgentByName(env.Registry, "global")) as unknown as Registry;
    const tokenResponse = await handleTokenRoutes(request, {
      secret: env.SESSION_SECRET ?? "",
      list: (principal) => registry.listAccessTokens(principal),
      create: (input) => registry.createAccessToken(input),
      revoke: (principal, id) => registry.revokeAccessToken(principal, id),
    });
    if (tokenResponse) return tokenResponse;
  }

  // Anyone landing on /mcp with a GET gets the how-to-connect guide (HTML
  // for browsers, markdown otherwise) instead of a protocol error; only the
  // event-stream GET a real MCP client makes falls through to VaporMcp.serve
  // below. /llms.txt is the same guide where agents look for it first.
  // /.well-known/openai-apps-challenge — the token OpenAI's plugin portal
  // asks a domain to serve to prove ownership (#103); a var, so each
  // deployment verifies its own domain.
  const challengeResponse = handleAppsChallenge(request, env);
  if (challengeResponse) return challengeResponse;

  // /skill.md is the plugin's skill with its URLs pointed at this instance.
  const helpResponse = handleMcpHelp(request, env) ?? handleLlmsTxt(request, env) ?? handleSkill(request, env);
  if (helpResponse) {
    return helpResponse;
  }

  // /:id/attachments — upload (signed-in people and write-capable agents)
  // and serve (public by URL, like the document). Only built when the
  // path matches, so every other request skips the Registry lookup.
  if (/^\/[a-z0-9]{8}\/attachments(\/|$)/.test(url.pathname)) {
    const registry = (await getAgentByName(env.Registry, "global")) as unknown as Registry;
    const deps = buildAttachmentDeps(env, registry);
    const attachmentResponse =
      (await handleAttachmentUpload(request, deps)) ?? (await handleAttachmentServe(request, deps));
    if (attachmentResponse) {
      return attachmentResponse;
    }
  }

  // GET /:id.md serves a document's raw markdown, public by URL like the
  // rest of vapor. Falls through (null) for anything that isn't that
  // shape, so it must run before routeAgentRequest/React Router.
  const markdownResponse = await handleRawMarkdown(request, (id) =>
    getAgentByName(env.DocumentAgent, id) as unknown as Promise<MarkdownStub>,
  );
  if (markdownResponse) {
    return markdownResponse;
  }

  // The MCP server has two endpoints. /mcp/anonymous never challenges:
  // tokenless sessions run as per-session anonymous identities.
  if (url.pathname === "/mcp/anonymous" || url.pathname.startsWith("/mcp/anonymous/")) {
    const props: VaporMcpProps = { auth: null, origin: url.origin };
    // tracing/abort (new in recent workers-types) are unused by the MCP
    // handler, so a structural cast keeps this shim minimal.
    const mcpCtx = {
      props,
      waitUntil: (promise: Promise<unknown>) => ctx.waitUntil(promise),
      passThroughOnException: () => ctx.passThroughOnException(),
    } as unknown as ExecutionContext<VaporMcpProps>;
    return anonMcpHandler.fetch(request, env, mcpCtx);
  }

  // /mcp is the signed-in endpoint: it accepts a vapor OAuth access token
  // (session JWT) or a personal access token (vpt_…, minted under Share →
  // Invite an agent; #85). A bare or invalid request gets the 401 challenge
  // that drives MCP clients into the consent flow.
  if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
    const header = request.headers.get("Authorization");
    const bearer = header?.match(/^Bearer\s+(.+)$/i)?.[1] ?? null;
    let claims: { principal: string; email: string; caps?: AgentCapability[] } | null = null;
    if (bearer && isAccessToken(bearer)) {
      const registry = (await getAgentByName(env.Registry, "global")) as unknown as Registry;
      claims = (await registry.lookupAccessToken(bearer)).grant;
    } else if (bearer) {
      claims = await verifySessionToken(bearer, env.SESSION_SECRET ?? "");
    }
    if (!claims) {
      return new Response(
        JSON.stringify({ error: "unauthorized", error_description: "OAuth access token required" }),
        {
          status: 401,
          headers: {
            "Content-Type": "application/json",
            "WWW-Authenticate": `Bearer resource_metadata="${url.origin}/.well-known/oauth-protected-resource/mcp"`,
            ...OAUTH_CORS,
          },
        },
      );
    }
    const props: VaporMcpProps = {
      auth: { principal: claims.principal, email: claims.email, caps: claims.caps },
      origin: url.origin,
    };
    // Protocol 2026-07-28 has no sessions, so it needs no session server.
    // Signed in only: an anonymous agent is its session, and would be a
    // different agent on every request without one.
    if (isModernMcp(request)) {
      return handleModernMcp(request, {
        serverInfo: serverInfo(env),
        instructions: SERVER_INSTRUCTIONS,
        vapor: (clientName) => {
          const vapor = new VaporServer(createMcpServer(env), {
            env,
            props: () => props,
            session: () => "",
            clientName: () => clientName,
          });
          vapor.registerTools();
          return vapor;
        },
        openListener: async (docId, ticket) => {
          const stub = await getAgentByName(env.DocumentAgent, docId);
          const response = await stub.fetch(`https://do/?events_ticket=${ticket}`, { headers: { Upgrade: "websocket" } });
          return response.webSocket;
        },
      });
    }
    // ExecutionContext.props is readonly, so hand the MCP handler its own
    // context carrying the props it plumbs through to the Durable Object.
    // tracing/abort (new in recent workers-types) are unused by the MCP
    // handler, so a structural cast keeps this shim minimal.
    const mcpCtx = {
      props,
      waitUntil: (promise: Promise<unknown>) => ctx.waitUntil(promise),
      passThroughOnException: () => ctx.passThroughOnException(),
    } as unknown as ExecutionContext<VaporMcpProps>;
    return mcpHandler.fetch(request, env, mcpCtx);
  }

  // routeAgentRequest will route to available agents using the
  // /agents/:agent/:name pattern, otherwise hand off to react-router
  const agentResponse = await routeAgentRequest(request, env);
  if (agentResponse) {
    return agentResponse;
  }

  // Create context provider with cloudflare bindings for middleware mode
  const contextProvider = new RouterContextProvider();
  contextProvider.set(cloudflareContext, { env, ctx });

  return requestHandler(request, contextProvider);
}
