/**
 * The MCP session server vapor exposes at two endpoints (routed in workers/app.ts):
 *
 *   /mcp            — OAuth-authenticated. The worker verifies the access
 *                     token (a vapor session JWT) and passes the claims in
 *                     props.auth; bare requests get the 401 challenge that
 *                     drives MCP clients into the consent flow.
 *   /mcp/anonymous  — tokenless. props.auth is null and every call runs as
 *                     a per-session anonymous identity (suggest + comment).
 *
 * Either way, each tool call is executed under an AgentIdentity that
 * DocumentAgent enrolls into the document's roster on first touch. The tools
 * themselves are in agents/vapor-server.ts. Requests on /mcp that speak
 * protocol 2026-07-28 never get here: workers/mcp-modern.ts answers them.
 */
import { McpAgent } from "agents/mcp";
import { createMcpServer, VaporServer, type VaporMcpProps } from "./vapor-server";

export type { VaporMcpProps };

export class VaporMcp extends McpAgent<Env, Record<string, never>, VaporMcpProps> {
  server = createMcpServer(this.env);

  async init() {
    const vapor = new VaporServer(this.server, {
      env: this.env,
      props: () => this.props,
      session: () => this.name,
      clientName: () => this.server.server.getClientVersion()?.name,
    });
    vapor.registerEventsMethods();
    vapor.registerTools();
  }
}
