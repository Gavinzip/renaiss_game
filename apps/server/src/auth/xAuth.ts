import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Express, Request, Response } from "express";
import { profileDatabase } from "../db/profileDatabase";
import { isAllowedGameOrigin } from "../http/corsPolicy";

interface XSessionPayload {
  provider: "x";
  userId: string;
  username: string;
  issuedAt: number;
}

interface ArenaSocketTicketPayload {
  version: 1;
  provider: "x" | "dev";
  userId: string;
  username: string;
  issuedAt: number;
  expiresAt: number;
}

export interface AuthUser {
  provider: "x" | "dev";
  id: string;
  username: string;
  displayName: string;
}

const X_AUTHORIZE_URL = "https://x.com/i/oauth2/authorize";
const X_TOKEN_URL = "https://api.x.com/2/oauth2/token";
const X_USERINFO_URL = "https://api.x.com/2/users/me";
const SESSION_COOKIE_NAME = "renaiss_x_session";
const SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
const ARENA_SOCKET_TICKET_MAX_AGE_MS = 15 * 60 * 1000;
const OAUTH_STATE_MAX_AGE_MS = 10 * 60 * 1000;
const DEFAULT_X_OAUTH_SCOPE = "users.read tweet.read";
const OAUTH_COOKIE_NAME = "renaiss_x_oauth";
const OAUTH_CALLBACK_PATH = "/api/auth/x/callback";
const localArenaSocketTicketSecret = crypto.randomBytes(32).toString("base64url");

export function installXAuthRoutes(app: Express) {
  app.get("/api/auth/session", (req, res) => {
    const user = readXSession(req) ?? readDevAuthUser(req);
    res.json({
      authenticated: Boolean(user),
      configured: isXAuthConfigured() || isDevAuthEnabled(req),
      user
    });
  });

  app.get("/api/auth/arena-socket-ticket", (req, res) => {
    const user = resolveHttpAuthUser(req);
    if (!user) {
      res.status(401).json({ success: false, reason: "arena_auth_required" });
      return;
    }
    const ticket = createArenaSocketTicket(user);
    if (!ticket) {
      res.status(503).json({ success: false, reason: "arena_socket_ticket_unavailable" });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({
      success: true,
      ticket: ticket.value,
      expiresAt: ticket.expiresAt
    });
  });

  app.get("/api/auth/x/start", async (req, res) => {
    const config = readXAuthConfig();
    const returnTo = sanitizeReturnTo(req.query.returnTo);
    if (!config) {
      if (isDevAuthEnabled(req)) {
        redirectWithAuthSuccess(res, returnTo);
        return;
      }
      redirectWithAuthError(res, returnTo, "x_auth_not_configured");
      return;
    }

    try {
      const callbackUrl = config.callbackUrl ?? callbackUrlFromRequest(req);
      const state = randomBase64Url(32);
      const codeVerifier = randomBase64Url(64);
      const browserToken = randomBase64Url(32);
      const timestamp = Date.now();
      await profileDatabase.query("DELETE FROM x_oauth_states WHERE expires_at <= $1", timestamp);
      await profileDatabase.query(`
        INSERT INTO x_oauth_states (state, browser_token, code_verifier, return_to, expires_at)
        VALUES ($1, $2, $3, $4, $5)
      `, state, hashBrowserToken(browserToken), codeVerifier, returnTo, timestamp + OAUTH_STATE_MAX_AGE_MS);
      setOAuthCookie(res, req, browserToken);
      const authorizeUrl = new URL(X_AUTHORIZE_URL);
      authorizeUrl.searchParams.set("response_type", "code");
      authorizeUrl.searchParams.set("client_id", config.clientId);
      authorizeUrl.searchParams.set("redirect_uri", callbackUrl);
      authorizeUrl.searchParams.set("scope", config.scope);
      authorizeUrl.searchParams.set("state", state);
      authorizeUrl.searchParams.set("code_challenge", pkceChallenge(codeVerifier));
      authorizeUrl.searchParams.set("code_challenge_method", "S256");
      res.redirect(authorizeUrl.toString());
    } catch (error) {
      console.error("X login start failed", error);
      redirectWithAuthError(res, returnTo, "x_login_start_failed");
    }
  });

  app.get("/api/auth/x/callback", async (req, res) => {
    const config = readXAuthConfig();
    const code = typeof req.query.code === "string" ? req.query.code : "";
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const oauthError = typeof req.query.error === "string" ? req.query.error : "";
    let returnTo = defaultClientOrigin();

    if (!config) {
      redirectWithAuthError(res, returnTo, "x_auth_not_configured");
      return;
    }

    try {
      const browserToken = readCookies(req.headers.cookie)[OAUTH_COOKIE_NAME];
      const [record] = state && browserToken
        ? await profileDatabase.query<{ code_verifier: string; return_to: string }>(`
            DELETE FROM x_oauth_states
            WHERE state = $1 AND browser_token = $2 AND expires_at > $3
            RETURNING code_verifier, return_to
          `, state, hashBrowserToken(browserToken), Date.now())
        : [];
      if (record) {
        returnTo = record.return_to;
        setOAuthCookie(res, req, "");
      }
      if (oauthError || !code || !record) {
        redirectWithAuthError(res, returnTo, oauthError && record ? "x_login_denied" : "x_oauth_state_invalid");
        return;
      }

      const callbackUrl = config.callbackUrl ?? callbackUrlFromRequest(req);
      const accessToken = await exchangeXOAuthToken(config, code, callbackUrl, record.code_verifier);
      const profile = await fetchXProfile(accessToken.accessToken);
      setXSessionCookie(res, req, {
        provider: "x",
        userId: profile.id,
        username: profile.username,
        issuedAt: Date.now()
      });
      redirectWithAuthSuccess(res, returnTo);
    } catch (error) {
      console.error("X login callback failed", error);
      redirectWithAuthError(res, returnTo, "x_login_callback_failed");
    }
  });

  app.post("/api/auth/logout", (req, res) => {
    clearXSessionCookie(res, req);
    res.json({ success: true });
  });
}

/** Resolves the signed Arena identity for authenticated HTTP progression routes. */
export function resolveHttpAuthUser(req: Request): AuthUser | null {
  return readXSession(req) ?? readDevAuthUser(req);
}

/**
 * Resolves the same signed X session used by HTTP routes for Arena sockets.
 * A distinct test identity is accepted only under the explicit localhost
 * DEV_AUTH_BYPASS contract and is never enabled in production.
 */
export function resolveArenaSocketAuthUser(
  req: IncomingMessage,
  handshakeAuth: unknown
): AuthUser | null {
  const signedUser = readXSessionFromHeaders(req.headers);
  if (signedUser) return signedUser;
  const ticketUser = readArenaSocketTicket(handshakeAuth);
  if (ticketUser) return ticketUser;
  const hostname = hostnameFromHeaders(req.headers);
  if (!isDevAuthEnabledForHostname(hostname)) return null;
  const override = readArenaDevIdentity(handshakeAuth);
  if (override) return override;
  const username = process.env.DEV_AUTH_USERNAME?.trim() || "RegionsPlay7941";
  return {
    provider: "dev",
    id: process.env.DEV_AUTH_USER_ID?.trim() || "local-dev",
    username,
    displayName: `@${username}`
  };
}

function createArenaSocketTicket(user: AuthUser) {
  const secret = arenaSocketTicketSecret();
  if (!secret) return null;
  const issuedAt = Date.now();
  const expiresAt = issuedAt + ARENA_SOCKET_TICKET_MAX_AGE_MS;
  const payload: ArenaSocketTicketPayload = {
    version: 1,
    provider: user.provider,
    userId: user.id,
    username: user.username,
    issuedAt,
    expiresAt
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = signArenaSocketTicket(encodedPayload, secret);
  return { value: `${encodedPayload}.${signature}`, expiresAt };
}

function readArenaSocketTicket(value: unknown): AuthUser | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const ticket = (value as { arenaSocketTicket?: unknown }).arenaSocketTicket;
  if (typeof ticket !== "string" || ticket.length > 2048) return null;
  const [encodedPayload, signature] = ticket.split(".");
  const secret = arenaSocketTicketSecret();
  if (!encodedPayload || !signature || !secret) return null;
  const expectedSignature = signArenaSocketTicket(encodedPayload, secret);
  const signatureBuffer = Buffer.from(signature);
  const expectedSignatureBuffer = Buffer.from(expectedSignature);
  if (
    signatureBuffer.length !== expectedSignatureBuffer.length ||
    !crypto.timingSafeEqual(signatureBuffer, expectedSignatureBuffer)
  ) {
    return null;
  }
  try {
    const payload = JSON.parse(
      Buffer.from(encodedPayload, "base64url").toString("utf8")
    ) as ArenaSocketTicketPayload;
    const now = Date.now();
    if (
      payload.version !== 1 ||
      (payload.provider !== "x" && payload.provider !== "dev") ||
      typeof payload.userId !== "string" ||
      !payload.userId ||
      typeof payload.username !== "string" ||
      !payload.username ||
      !Number.isSafeInteger(payload.issuedAt) ||
      !Number.isSafeInteger(payload.expiresAt) ||
      payload.issuedAt > now + 30_000 ||
      payload.expiresAt <= now ||
      payload.expiresAt - payload.issuedAt > ARENA_SOCKET_TICKET_MAX_AGE_MS
    ) {
      return null;
    }
    return {
      provider: payload.provider,
      id: payload.userId,
      username: payload.username,
      displayName: `@${payload.username}`
    };
  } catch {
    return null;
  }
}

function arenaSocketTicketSecret() {
  const configured = process.env.AUTH_SESSION_SECRET?.trim();
  if (configured) return configured;
  return process.env.NODE_ENV === "production" ? null : localArenaSocketTicketSecret;
}

function signArenaSocketTicket(encodedPayload: string, secret: string) {
  return crypto.createHmac("sha256", secret).update(`arena-socket-v1.${encodedPayload}`).digest("base64url");
}

function readXAuthConfig() {
  const clientId = process.env.X_CLIENT_ID?.trim();
  const clientSecret = process.env.X_CLIENT_SECRET?.trim();
  const sessionSecret = process.env.AUTH_SESSION_SECRET?.trim();
  if (!clientId || !clientSecret || !sessionSecret) return null;
  return {
    clientId,
    clientSecret,
    sessionSecret,
    scope: normalizeXOAuthScope(process.env.X_OAUTH_SCOPE),
    callbackUrl: process.env.X_CALLBACK_URL?.trim() || null
  };
}

function isXAuthConfigured() {
  return Boolean(readXAuthConfig());
}

async function exchangeXOAuthToken(
  config: NonNullable<ReturnType<typeof readXAuthConfig>>,
  code: string,
  callbackUrl: string,
  codeVerifier: string
) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: callbackUrl,
    code_verifier: codeVerifier,
    client_id: config.clientId
  });
  const response = await fetch(X_TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`token_exchange_failed:${response.status}:${text.slice(0, 160)}`);
  const payload = parseJson<{ access_token?: string; token_type?: string }>(text);
  if (!payload.access_token) {
    throw new Error("token_exchange_missing_access_token");
  }
  return { accessToken: payload.access_token };
}

async function fetchXProfile(accessToken: string) {
  const url = new URL(X_USERINFO_URL);
  url.searchParams.set("user.fields", "name,username");
  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${accessToken}`
    }
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`userinfo_failed:${response.status}:${text.slice(0, 160)}`);
  const payload = parseJson<{ data?: { id?: string; username?: string; name?: string } }>(text);
  const id = payload.data?.id;
  const username = payload.data?.username;
  if (!id || !username) throw new Error("userinfo_missing_user_identity");
  return { id, username };
}

function normalizeXOAuthScope(value: string | undefined) {
  const scope = value?.trim().replace(/\s+/g, " ");
  return scope || DEFAULT_X_OAUTH_SCOPE;
}

function randomBase64Url(bytes: number) {
  return crypto.randomBytes(bytes).toString("base64url");
}

function pkceChallenge(codeVerifier: string) {
  return crypto.createHash("sha256").update(codeVerifier).digest("base64url");
}

function parseJson<T>(text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error("x_oauth_invalid_json_response");
  }
}

function readXSession(req: Request): AuthUser | null {
  return readXSessionFromHeaders(req.headers);
}

function readXSessionFromHeaders(headers: IncomingMessage["headers"]): AuthUser | null {
  const cookie = readCookies(headers.cookie)[SESSION_COOKIE_NAME];
  const config = readXAuthConfig();
  if (!cookie || !config) return null;
  const [encodedPayload, signature] = cookie.split(".");
  if (!encodedPayload || !signature) return null;
  const expectedSignature = signSession(encodedPayload, config.sessionSecret);
  const signatureBuffer = Buffer.from(signature);
  const expectedSignatureBuffer = Buffer.from(expectedSignature);
  if (signatureBuffer.length !== expectedSignatureBuffer.length || !crypto.timingSafeEqual(signatureBuffer, expectedSignatureBuffer)) return null;
  try {
    const payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")) as XSessionPayload;
    if (payload.provider !== "x" || !payload.userId || !payload.username) return null;
    if (Date.now() - payload.issuedAt > SESSION_MAX_AGE_SECONDS * 1000) return null;
    return {
      provider: payload.provider,
      id: payload.userId,
      username: payload.username,
      displayName: `@${payload.username}`
    };
  } catch {
    return null;
  }
}

function readDevAuthUser(req: Request): AuthUser | null {
  if (!isDevAuthEnabled(req)) return null;
  const username = process.env.DEV_AUTH_USERNAME?.trim() || "RegionsPlay7941";
  return {
    provider: "dev",
    id: process.env.DEV_AUTH_USER_ID?.trim() || "local-dev",
    username,
    displayName: `@${username}`
  };
}

function isDevAuthEnabled(req: Request) {
  return isDevAuthEnabledForHostname(req.hostname);
}

function isDevAuthEnabledForHostname(hostname: string) {
  return process.env.DEV_AUTH_BYPASS === "1" &&
    process.env.NODE_ENV !== "production" &&
    isLocalhostHost(hostname);
}

function setXSessionCookie(res: Response, req: Request, payload: XSessionPayload) {
  const config = readXAuthConfig();
  if (!config) return;
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = signSession(encodedPayload, config.sessionSecret);
  const cookie = `${SESSION_COOKIE_NAME}=${encodedPayload}.${signature}; Path=/; HttpOnly; Max-Age=${SESSION_MAX_AGE_SECONDS}${sessionCookieAttributes(req)}`;
  res.append("Set-Cookie", cookie);
}

function clearXSessionCookie(res: Response, req: Request) {
  res.setHeader("Set-Cookie", `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; Max-Age=0${sessionCookieAttributes(req)}`);
}

function signSession(encodedPayload: string, sessionSecret: string) {
  return crypto.createHmac("sha256", sessionSecret).update(encodedPayload).digest("base64url");
}

function readCookies(header: string | undefined) {
  return Object.fromEntries(
    (header ?? "")
      .split(";")
      .map((cookie) => cookie.trim())
      .filter(Boolean)
      .map((cookie) => {
        const separator = cookie.indexOf("=");
        if (separator === -1) return [cookie, ""];
        const name = cookie.slice(0, separator);
        try {
          return [name, decodeURIComponent(cookie.slice(separator + 1))];
        } catch {
          return [name, ""];
        }
      })
  );
}

function hostnameFromHeaders(headers: IncomingMessage["headers"]) {
  const forwarded = firstHeaderValue(headers["x-forwarded-host"]);
  const host = forwarded || firstHeaderValue(headers.host) || "";
  try {
    return new URL(`http://${host}`).hostname;
  } catch {
    return "";
  }
}

function firstHeaderValue(value: string | string[] | undefined) {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw?.split(",")[0]?.trim() ?? "";
}

function readArenaDevIdentity(value: unknown): AuthUser | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as { arenaDevUserId?: unknown; arenaDevUsername?: unknown };
  if (
    typeof candidate.arenaDevUserId !== "string" ||
    typeof candidate.arenaDevUsername !== "string"
  ) {
    return null;
  }
  const id = candidate.arenaDevUserId.trim().replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
  const username = candidate.arenaDevUsername.trim().replace(/[^A-Za-z0-9_]/g, "").slice(0, 32);
  if (!id || !username) return null;
  return {
    provider: "dev",
    id: `dev:${id}`,
    username,
    displayName: `@${username}`
  };
}

function sessionCookieAttributes(req: Request) {
  const sameSite = authCookieSameSite();
  const secure = sameSite === "None" || process.env.AUTH_COOKIE_SECURE === "1" || req.secure || req.headers["x-forwarded-proto"] === "https";
  return `; SameSite=${sameSite}${secure ? "; Secure" : ""}`;
}

function authCookieSameSite(): "Lax" | "Strict" | "None" {
  const configured = process.env.AUTH_COOKIE_SAME_SITE?.trim().toLowerCase();
  if (configured === "none") return "None";
  if (configured === "strict") return "Strict";
  return "Lax";
}

function sanitizeReturnTo(value: unknown) {
  const fallback = defaultClientOrigin();
  if (typeof value !== "string") return fallback;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return fallback;
    if (url.origin !== fallback && !isAllowedGameOrigin(url.origin)) return fallback;
    return url.toString();
  } catch {
    return fallback;
  }
}

function isLocalhostHost(hostname: string) {
  return ["localhost", "127.0.0.1", "::1"].includes(hostname);
}

function redirectWithAuthSuccess(res: Response, returnTo: string) {
  const url = new URL(returnTo);
  url.searchParams.delete("auth_error");
  url.searchParams.set("auth", "success");
  res.redirect(url.toString());
}

function redirectWithAuthError(res: Response, returnTo: string, reason: string) {
  const url = new URL(returnTo);
  url.searchParams.delete("auth");
  url.searchParams.set("auth_error", reason);
  res.redirect(url.toString());
}

function callbackUrlFromRequest(req: Request) {
  const protocol = req.headers["x-forwarded-proto"] === "https" ? "https" : req.protocol;
  return `${protocol}://${req.get("host")}/api/auth/x/callback`;
}

function defaultClientOrigin() {
  return process.env.CLIENT_ORIGIN?.trim() || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "http://127.0.0.1:5173");
}

function hashBrowserToken(token: string) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function setOAuthCookie(res: Response, req: Request, token: string) {
  const maxAge = token ? OAUTH_STATE_MAX_AGE_MS / 1000 : 0;
  const secure = process.env.AUTH_COOKIE_SECURE === "1" || req.secure || req.headers["x-forwarded-proto"] === "https";
  res.append("Set-Cookie", `${OAUTH_COOKIE_NAME}=${token}; Path=${OAUTH_CALLBACK_PATH}; HttpOnly; Max-Age=${maxAge}; SameSite=Lax${secure ? "; Secure" : ""}`);
}
