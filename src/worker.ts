/**
 * Cloudflare Workers entry point for the ConnectWise Automate MCP Server.
 *
 * Serves the full MCP server over the Streamable HTTP transport using the SDK's
 * Web Standard transport (Request/Response), which runs natively on Workers.
 * It reuses the exact same `createMcpServer()` factory as the stdio / Node HTTP
 * entrypoints (see `mcp-server.ts`), so there is no second tool implementation
 * to maintain.
 *
 * Every /mcp request except OPTIONS preflight requires X-Gateway-S2S signed
 * with CONDUIT_S2S_SECRET, regardless of AUTH_MODE. For local development only,
 * MCP_ALLOW_INSECURE_DEV=1 permits an empty secret. Placeholders always fail.
 *
 * Automate credentials are resolved per request according to AUTH_MODE:
 * 1. Gateway headers (when AUTH_MODE=gateway):
 *    - X-CWA-Server    -> serverUrl
 *    - X-CWA-Client-ID -> clientId
 *    - X-CWA-Username  -> username
 *    - X-CWA-Password  -> password
 *    - X-CWA-2FA       -> twoFactorCode (optional)
 *    - X-CWA-Auth-Method -> authMethod (optional)
 * 2. Worker secrets / vars (env mode, the default):
 *    - CW_AUTOMATE_SERVER_URL
 *    - CW_AUTOMATE_CLIENT_ID
 *    - CW_AUTOMATE_USERNAME
 *    - CW_AUTOMATE_PASSWORD
 *    - CW_AUTOMATE_2FA_CODE (optional)
 *
 * In env mode, `tools/list` and `initialize` work without Automate credentials.
 * Gateway mode requires Automate credentials on every signed MCP request.
 */

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  createMcpServer,
  resolveGatewayCredentials,
  type CWAutomateCredentials,
} from "./mcp-server.js";
import { isPlaceholderSecret, S2S_HEADER, verifyS2sHeader } from "./s2s-verify.js";
import { runWithServerRef } from "./utils/server-ref.js";

export interface Env {
  CW_AUTOMATE_SERVER_URL?: string;
  CW_AUTOMATE_CLIENT_ID?: string;
  CW_AUTOMATE_USERNAME?: string;
  CW_AUTOMATE_PASSWORD?: string;
  CW_AUTOMATE_2FA_CODE?: string;
  AUTH_MODE?: string;
  CONDUIT_S2S_SECRET?: string;
  MCP_ALLOW_INSECURE_DEV?: string;
  CORS_ALLOWED_ORIGINS?: string;
  LOG_LEVEL?: string;
}

const MIN_S2S_SECRET_LENGTH = 32;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, X-Gateway-S2S, Mcp-Session-Id, MCP-Protocol-Version, X-CWA-Server, X-CWA-Client-ID, X-CWA-Username, X-CWA-Password, X-CWA-2FA, X-CWA-Auth-Method",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function withCors(res: Response, request: Request, env: Env): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  headers.delete("Access-Control-Allow-Origin");
  const origins = env.CORS_ALLOWED_ORIGINS;
  if (origins) {
    const variesByOrigin = headers.get("Vary")?.split(",").some(
      (field) => field.trim().toLowerCase() === "origin"
    );
    if (!variesByOrigin) headers.append("Vary", "Origin");

    const origin = request.headers.get("Origin");
    if (origin && origin !== "*" && origins.split(",").some((entry) => entry.trim() === origin)) {
      headers.set("Access-Control-Allow-Origin", origin);
    }
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

/**
 * Build credentials from Worker env bindings (env mode). Returns undefined
 * when the required vars are absent (tools/list still works; tools/call errors).
 */
function credentialsFromEnv(env: Env): CWAutomateCredentials | undefined {
  if (
    !env.CW_AUTOMATE_SERVER_URL ||
    !env.CW_AUTOMATE_CLIENT_ID ||
    !env.CW_AUTOMATE_USERNAME ||
    !env.CW_AUTOMATE_PASSWORD
  ) {
    return undefined;
  }
  const creds: CWAutomateCredentials = {
    serverUrl: env.CW_AUTOMATE_SERVER_URL,
    clientId: env.CW_AUTOMATE_CLIENT_ID,
    username: env.CW_AUTOMATE_USERNAME,
    password: env.CW_AUTOMATE_PASSWORD,
  };
  if (env.CW_AUTOMATE_2FA_CODE) {
    creds.twoFactorCode = env.CW_AUTOMATE_2FA_CODE;
  }
  return creds;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return withCors(await handleRequest(request, env), request, env);
  },
};

async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  // CORS preflight
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }

  // Keep liveness probes open.
  if (url.pathname === "/health" || url.pathname === "/healthz") {
    return json({ status: "ok" });
  }

  if (url.pathname === "/mcp") {
    const secret = env.CONDUIT_S2S_SECRET?.trim() ?? "";
    if (
      isPlaceholderSecret(secret) ||
      (secret.length > 0 && secret.length < MIN_S2S_SECRET_LENGTH) ||
      (!secret && env.MCP_ALLOW_INSECURE_DEV !== "1")
    ) {
      return json(
        { error: `CONDUIT_S2S_SECRET must be a non-placeholder secret of at least ${MIN_S2S_SECRET_LENGTH} characters.` },
        503
      );
    }
    if (secret && !verifyS2sHeader(request.headers.get(S2S_HEADER) ?? undefined, secret)) {
      return json(
        {
          error:
            "Missing or invalid X-Gateway-S2S header: this endpoint only accepts requests signed by the gateway.",
        },
        401
      );
    }

    const authMode = env.AUTH_MODE || "env";
    if (authMode !== "env" && authMode !== "gateway") {
      return json({ error: 'Invalid AUTH_MODE: expected "env" or "gateway".' }, 400);
    }

    let credOverrides: CWAutomateCredentials | undefined;
    if (authMode === "gateway") {
      const { creds, error } = resolveGatewayCredentials(
        (name) => request.headers.get(name) ?? undefined
      );
      if (error) {
        return json(
          {
            error: "Missing credentials",
            message: error,
            required: [
              "X-CWA-Server",
              "X-CWA-Client-ID",
              "X-CWA-Username",
              "X-CWA-Password",
            ],
            optional: ["X-CWA-2FA", "X-CWA-Auth-Method"],
          },
          401
        );
      }
      credOverrides = creds;
    } else {
      credOverrides = credentialsFromEnv(env);
    }

    // Fresh server + transport per request (stateless). The whole chain
    // below runs inside runWithServerRef so the server-ref binding — used
    // by elicitation (elicitText/elicitSelection) — survives every await
    // gap in this request's lifecycle without leaking into a concurrent
    // request's server-ref.
    const server = createMcpServer(credOverrides);
    return runWithServerRef(server, async () => {
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await server.connect(transport);

      try {
        return await transport.handleRequest(request);
      } finally {
        await transport.close();
        await server.close();
      }
    });
  }

  return json({ error: "Not found", endpoints: ["/mcp", "/health"] }, 404);
}
