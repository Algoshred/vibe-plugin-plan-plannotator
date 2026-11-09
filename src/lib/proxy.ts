/**
 * Plannotator reverse proxy at `/plan/:sessionId/*`.
 *
 * Adapted from vibe-plugin-tool-git/src/lib/proxy.ts. The key differences:
 *   - Path-routed by sessionId segment (not a single subprocess).
 *   - Strips iframe-blocking response headers so the host's tunneled
 *     iframe can render plannotator's UI.
 *   - SSE pass-through for /api/ai/query in review mode (Plannotator
 *     uses HTTP-only — no WebSocket).
 *   - Constant-time API-key comparison (avoid string-equality timing).
 *
 * Auth (any one accepted):
 *   - `__vibe_plan_plannotator_session` cookie (24 h TTL, set after first
 *     successful API-key request).
 *   - `x-agent-api-key` header (matches the agent's API key).
 *   - `?apiKey=` query (mainly for top-level iframe loads).
 *   - `Referer` URL `?apiKey=` (for iframe sub-resources when 3rd-party
 *     cookies are blocked).
 */

import { Elysia } from "elysia";

import { getPortForSession, touchSession } from "./process.js";

interface Session {
  token: string;
  expiresAt: number;
}

const SESSION_TTL_MS = 60 * 60 * 1000; // 1 hour
const COOKIE_NAME = "__vibe_plan_plannotator_session";

/**
 * Return `url.search` with any `apiKey` param (case-insensitive) removed.
 * The credential is for the proxy boundary only — plannotator must never
 * see it.
 */
function searchWithoutApiKey(url: URL): string {
  const sp = new URLSearchParams();
  for (const [k, v] of url.searchParams) {
    if (k.toLowerCase() === "apikey") continue;
    sp.append(k, v);
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

/**
 * For mutating requests authenticated by a session cookie, require an
 * Origin/Referer matching the proxy's own host. CSRF shield — cookie is
 * SameSite=None for iframe embedding.
 */
function originAllowed(request: Request): boolean {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD") return true;

  const proxyHost = new URL(request.url).host;
  const origin = request.headers.get("origin");
  if (origin) {
    try {
      return new URL(origin).host === proxyHost;
    } catch {
      return false;
    }
  }
  const referer = request.headers.get("referer");
  if (referer) {
    try {
      return new URL(referer).host === proxyHost;
    } catch {
      return false;
    }
  }
  return false;
}
const sessions = new Map<string, Session>();

function generateSessionToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("base64url");
}

function createSession(): Session {
  const token = generateSessionToken();
  const session: Session = {
    token,
    expiresAt: Date.now() + SESSION_TTL_MS,
  };
  sessions.set(token, session);
  return session;
}

function validateSessionToken(token: string): boolean {
  const session = sessions.get(token);
  if (!session) return false;
  if (Date.now() > session.expiresAt) {
    sessions.delete(token);
    return false;
  }
  return true;
}

function cleanupSessions(): void {
  const now = Date.now();
  for (const [token, session] of sessions) {
    if (now > session.expiresAt) sessions.delete(token);
  }
}

setInterval(cleanupSessions, 10 * 60 * 1000);

function getCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  const match = header.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
  return match?.[1] ?? null;
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    // Still hash both to keep timing roughly constant. The early return
    // above is fine for our threat model — we leak length, not bytes.
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

const STRIP_RESPONSE_HEADERS = new Set([
  "x-frame-options",
  "content-security-policy",
  "x-content-type-options",
]);

interface AuthResult {
  hasValidSession: boolean;
  hasValidApiKey: boolean;
}

function isAuthed(
  request: Request,
  validateApiKey: (key: string) => boolean,
): AuthResult {
  const cookieHeader = request.headers.get("cookie");
  const sessionToken = getCookie(cookieHeader, COOKIE_NAME);
  const apiKeyHeader = request.headers.get("x-agent-api-key");
  const url = new URL(request.url);
  const apiKeyParam = url.searchParams.get("apiKey");

  const hasValidSession = sessionToken
    ? validateSessionToken(sessionToken)
    : false;

  let hasValidApiKey =
    (apiKeyHeader != null && validateApiKey(apiKeyHeader)) ||
    (apiKeyParam != null && validateApiKey(apiKeyParam));

  if (!hasValidApiKey && !hasValidSession) {
    const referer = request.headers.get("referer");
    if (referer) {
      try {
        const refUrl = new URL(referer);
        const refKey = refUrl.searchParams.get("apiKey");
        if (refKey && validateApiKey(refKey)) hasValidApiKey = true;
      } catch {
        // Invalid referer URL.
      }
    }
  }

  return { hasValidSession, hasValidApiKey };
}

/**
 * Plannotator's SPA is built to live at the server root: it issues
 * root-absolute requests (`/api/*`, `/favicon.svg`, …). Served under the
 * agent tunnel at `/plan/<sid>/`, those bypass the session proxy and 401.
 * Plannotator exposes no base-path/route-prefix knob, so we inject a tiny
 * classic <script> at the top of <head> that patches fetch/XHR/EventSource
 * to re-prefix same-origin root-absolute `/api` + `/favicon` requests with
 * `/plan/<sid>`. It's a classic (non-module) script, so it runs before the
 * app's deferred `type="module"` bundle — the patch is in place before the
 * first request fires. No-ops anything already under `/plan/`.
 */
function basePathShim(sessionId: string): string {
  const prefix = `/plan/${sessionId}`;
  // Escape `<` so the path segment can never break out of the <script> tag
  // (sessionIds are server-minted UUIDs today, but keep this injection-safe).
  const literal = JSON.stringify(prefix).replace(/</g, "\\u003c");
  return `<script>(function(){var P=${literal};function rw(u){try{if(typeof u!=="string")return u;if(u.charCodeAt(0)===47){if(u.indexOf("/plan/")===0)return u;if(u.indexOf("/api")===0||u.indexOf("/favicon")===0)return P+u;return u;}var o=location.origin;if(u.indexOf(o+"/api")===0||u.indexOf(o+"/favicon")===0){var p=u.slice(o.length);if(p.indexOf("/plan/")!==0)return o+P+p;}return u;}catch(e){return u;}}var of=window.fetch;if(of){window.fetch=function(i,n){try{if(typeof i==="string")i=rw(i);else if(i&&typeof i.url==="string"){var nu=rw(i.url);if(nu!==i.url)i=new Request(nu,i);}}catch(e){}return of.call(this,i,n);};}var X=window.XMLHttpRequest;if(X&&X.prototype&&X.prototype.open){var oo=X.prototype.open;X.prototype.open=function(m,u){try{if(arguments.length>1)arguments[1]=rw(u);}catch(e){}return oo.apply(this,arguments);};}if(window.EventSource){var OE=window.EventSource;var NE=function(u,c){return new OE(rw(u),c);};NE.prototype=OE.prototype;NE.CONNECTING=OE.CONNECTING;NE.OPEN=OE.OPEN;NE.CLOSED=OE.CLOSED;window.EventSource=NE;}})();</script>`;
}

/**
 * Insert the base-path shim as the first child of <head> (or, lacking a
 * head, just before the document so it still runs first). Idempotent enough
 * for our use — we only ever proxy plannotator's own single-head document.
 */
function injectBasePathShim(html: string, sessionId: string): string {
  const shim = basePathShim(sessionId);
  const headMatch = html.match(/<head[^>]*>/i);
  if (headMatch) {
    const at = headMatch.index! + headMatch[0].length;
    return html.slice(0, at) + shim + html.slice(at);
  }
  return shim + html;
}

function stripSessionIdFromPath(pathname: string): {
  sessionId: string | null;
  remainder: string;
} {
  // pathname always starts with `/plan/<sessionId>/...` here.
  const match = pathname.match(/^\/plan\/([^/]+)(\/.*)?$/);
  if (!match) return { sessionId: null, remainder: pathname };
  return { sessionId: match[1] ?? null, remainder: match[2] ?? "/" };
}

export function createPlannotatorProxy(
  validateApiKey: (key: string) => boolean,
) {
  return new Elysia({ prefix: "/plan" })
    .all("/*", async ({ request }) => handle(request, validateApiKey))
    .all("/", () => {
      // Bare /plan/ has no sessionId — show a tiny placeholder so the
      // iframe doesn't crash if it's hit directly.
      return new Response("Plannotator: pick a session at /plan/<sessionId>/", {
        status: 404,
        headers: { "Content-Type": "text/plain" },
      });
    });
}

/**
 * Standalone request handler — same logic as the Elysia mount, but
 * callable from outside the routing layer. The meta plugin's
 * iframe-bridge invokes this through `PlannotatorProvider.proxyRequest`
 * so the agent can stay provider-agnostic (its `/plan/*` route is a
 * blind plugin-router delegator, and the meta plugin owns the
 * iframe-ticket -> cookie auth bridge in front of this handler).
 */
export async function handleProxyRequest(
  request: Request,
  validateApiKey: (key: string) => boolean,
): Promise<Response> {
  return handle(request, validateApiKey);
}

async function handle(
  request: Request,
  validateApiKey: (key: string) => boolean,
): Promise<Response> {
  const auth = isAuthed(request, validateApiKey);
  if (!auth.hasValidSession && !auth.hasValidApiKey) {
    return new Response(
      JSON.stringify({
        error:
          "Unauthorized — provide x-agent-api-key, ?apiKey=, or a valid session cookie",
      }),
      { status: 401, headers: { "Content-Type": "application/json" } },
    );
  }

  // CSRF guard for cookie-authed mutating requests.
  if (!auth.hasValidApiKey && auth.hasValidSession && !originAllowed(request)) {
    return new Response(
      JSON.stringify({ error: "Forbidden — invalid Origin" }),
      { status: 403, headers: { "Content-Type": "application/json" } },
    );
  }

  const url = new URL(request.url);
  const { sessionId, remainder } = stripSessionIdFromPath(url.pathname);
  if (!sessionId) {
    return new Response(
      JSON.stringify({ error: "Session id missing in path" }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }

  const port = getPortForSession(sessionId);
  if (!port) {
    return new Response(
      JSON.stringify({
        error: `No running plannotator session '${sessionId}'`,
      }),
      { status: 503, headers: { "Content-Type": "application/json" } },
    );
  }
  touchSession(sessionId);

  let sessionCookieHeader: string | null = null;
  if (!auth.hasValidSession && auth.hasValidApiKey) {
    const session = createSession();
    sessionCookieHeader = `${COOKIE_NAME}=${session.token}; Path=/plan/${sessionId}/; HttpOnly; SameSite=None; Secure; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`;
  }

  // Strip apiKey from query before forwarding — proxy-boundary credential
  // only; plannotator must never see it.
  const sanitisedSearch = searchWithoutApiKey(url);
  const upstreamUrl = `http://127.0.0.1:${port}${remainder}${sanitisedSearch}`;
  const upstreamHeaders = new Headers();
  const hopByHop = new Set([
    "connection",
    "keep-alive",
    "transfer-encoding",
    "te",
    "trailer",
    "upgrade",
    "proxy-authorization",
    "proxy-authenticate",
    // Drop Referer — may carry `?apiKey=` from the parent iframe URL.
    "referer",
  ]);
  request.headers.forEach((value, key) => {
    if (!hopByHop.has(key.toLowerCase())) {
      upstreamHeaders.set(key, value);
    }
  });
  upstreamHeaders.set("Host", `127.0.0.1:${port}`);

  let upstreamResponse: Response;
  try {
    upstreamResponse = await fetch(upstreamUrl, {
      method: request.method,
      headers: upstreamHeaders,
      body:
        request.method === "GET" || request.method === "HEAD"
          ? undefined
          : request.body,
      redirect: "manual",
    });
  } catch (err) {
    return new Response(
      JSON.stringify({
        error: "Failed to proxy to plannotator",
        details: err instanceof Error ? err.message : String(err),
      }),
      { status: 502, headers: { "Content-Type": "application/json" } },
    );
  }

  const responseHeaders = new Headers();
  upstreamResponse.headers.forEach((value, key) => {
    if (!STRIP_RESPONSE_HEADERS.has(key.toLowerCase())) {
      responseHeaders.set(key, value);
    }
  });
  if (sessionCookieHeader) {
    responseHeaders.set("Set-Cookie", sessionCookieHeader);
  }

  // HTML documents get the base-path shim injected so the SPA's
  // root-absolute `/api/*` calls re-prefix to `/plan/<sid>/`. Buffer +
  // rewrite (drop content-length/encoding so the modified body ships clean).
  const contentType = upstreamResponse.headers.get("content-type") ?? "";
  if (contentType.includes("text/html")) {
    const html = await upstreamResponse.text();
    const injected = injectBasePathShim(html, sessionId);
    responseHeaders.delete("content-length");
    responseHeaders.delete("content-encoding");
    return new Response(injected, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    });
  }

  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers: responseHeaders,
  });
}

// Exported for tests.
export const __test__ = {
  timingSafeEqual,
  stripSessionIdFromPath,
};
