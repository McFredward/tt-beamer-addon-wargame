// Reddit OAuth2 credential & token store for the Wargame / RPG add-on.
// Supports BOTH:
//   1. User Authorization Code OAuth2 (`duration=permanent`, `scope=read identity`)
//      via browser sign-in popup + automatic `refresh_token` renewal.
//   2. App-only `client_credentials` OAuth2 when Client ID + Client Secret are configured.
//
// Credentials and tokens are stored strictly inside `extensions/wargame-data/reddit-oauth.json`
// with 0600 file permissions (never HTTP-exposed, never committed, preserved across updates).

import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

const DEFAULT_USER_AGENT = "TableTopBeamer/2.4 (+https://github.com/McFredward/TableTop-Beamer)";
const REDDIT_AUTHORIZE_URL = "https://www.reddit.com/api/v1/authorize";
const REDDIT_TOKEN_URL = "https://www.reddit.com/api/v1/access_token";
const REDDIT_REVOKE_URL = "https://www.reddit.com/api/v1/revoke_token";
const REDDIT_ME_URL = "https://oauth.reddit.com/api/v1/me";
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

function maskSecretId(value) {
  const s = String(value || "").trim();
  if (!s) return "";
  if (s.length <= 6) return `${s.slice(0, 2)}***`;
  return `${s.slice(0, 4)}…${s.slice(-3)}`;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function buildOAuthCallbackHtml({ ok, username = "", error = "" } = {}) {
  const title = ok ? "Reddit Connected" : "Reddit Sign-In Failed";
  const subtitle = ok
    ? (username ? `Signed in as u/${username}. You can close this window.` : "Signed in to Reddit. You can close this window.")
    : (error || "Could not complete Reddit OAuth sign-in.");
  const payload = JSON.stringify({
    type: "ttb-reddit-oauth-done",
    ok: Boolean(ok),
    username: username || null,
    error: ok ? null : (error || "Reddit sign-in failed."),
  }).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(title)} — TableTop Beamer</title>
  <style>
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #0f1117; color: #f1f5f9; display: grid; place-items: center; min-height: 100vh; padding: 20px; }
    .card { max-width: 420px; width: 100%; padding: 24px; border-radius: 14px; background: #171a23; border: 1px solid ${ok ? "rgba(50,211,163,.45)" : "rgba(244,63,94,.45)"}; box-shadow: 0 18px 40px rgba(0,0,0,.45); text-align: center; }
    h1 { margin: 0 0 10px; font-size: 18px; color: ${ok ? "#32d3a3" : "#fb7185"}; }
    p { margin: 0 0 16px; font-size: 13.5px; line-height: 1.5; color: #cbd5e1; }
    button { padding: 8px 18px; border-radius: 8px; border: 1px solid rgba(255,255,255,.16); background: #232838; color: #f8fafc; font-size: 13px; font-weight: 600; cursor: pointer; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(subtitle)}</p>
    <button type="button" onclick="window.close()">Close window</button>
  </div>
  <script>
    try {
      if (window.opener && !window.opener.closed) {
        window.opener.postMessage(${payload}, window.location.origin);
      }
    } catch {}
    ${ok ? "setTimeout(function () { try { window.close(); } catch {} }, 900);" : ""}
  </script>
</body>
</html>`;
}

export function createRedditOAuthManager({
  filePath,
  fetchFn = globalThis.fetch,
  userAgent = DEFAULT_USER_AGENT,
  envClientId = process.env.TT_BEAMER_REDDIT_CLIENT_ID || "",
  envClientSecret = process.env.TT_BEAMER_REDDIT_CLIENT_SECRET || "",
  now = Date.now,
} = {}) {
  const pendingStates = new Map(); // state -> { redirectUri, clientId, clientSecret, expiresAt }
  let stateData = null; // loaded lazily from disk
  let loaded = false;
  let inFlightTokenPromise = null;

  function pruneExpiredStates() {
    const t = now();
    for (const [key, rec] of pendingStates.entries()) {
      if (t >= rec.expiresAt) pendingStates.delete(key);
    }
  }

  async function ensureLoaded() {
    if (loaded) return stateData;
    loaded = true;
    if (!filePath) {
      stateData = {};
      return stateData;
    }
    try {
      const raw = await readFile(filePath, "utf8");
      const parsed = JSON.parse(raw);
      stateData = parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      stateData = {};
    }
    return stateData;
  }

  async function persist(next) {
    stateData = { ...(next || {}) };
    loaded = true;
    if (!filePath) return;
    const dir = path.dirname(filePath);
    await mkdir(dir, { recursive: true });
    const tmp = `${filePath}.tmp-${process.pid}-${now()}`;
    await writeFile(tmp, `${JSON.stringify(stateData, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(tmp, filePath);
    try { await chmod(filePath, 0o600); } catch { /* Windows NTFS */ }
  }

  function resolveClientCredentials(data = stateData || {}) {
    const storedId = String(data.clientId || "").trim();
    const storedSecret = String(data.clientSecret || "").trim();
    const fallbackId = String(envClientId || "").trim();
    const fallbackSecret = String(envClientSecret || "").trim();
    if (storedId) {
      return {
        clientId: storedId,
        clientSecret: storedSecret,
        fromEnv: false,
      };
    }
    if (fallbackId) {
      return {
        clientId: fallbackId,
        clientSecret: fallbackSecret,
        fromEnv: true,
      };
    }
    return { clientId: "", clientSecret: "", fromEnv: false };
  }

  async function requestRedditToken(formParams, { clientId, clientSecret }) {
    const auth = Buffer.from(`${clientId}:${clientSecret || ""}`).toString("base64");
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12_000);
    try {
      const resp = await fetchFn(REDDIT_TOKEN_URL, {
        method: "POST",
        headers: {
          "Authorization": `Basic ${auth}`,
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": userAgent,
        },
        body: new URLSearchParams(formParams).toString(),
        signal: ctrl.signal,
      });
      const body = await resp.json().catch(() => null);
      if (!resp.ok || !body?.access_token) {
        const msg = body?.error_description || body?.message || body?.error || `Reddit OAuth returned HTTP ${resp.status}`;
        const err = new Error(String(msg));
        err.statusCode = resp.status === 401 ? 401 : 502;
        throw err;
      }
      return {
        accessToken: String(body.access_token),
        refreshToken: typeof body.refresh_token === "string" && body.refresh_token.trim() ? body.refresh_token.trim() : "",
        expiresAt: now() + Math.max(60, Number(body.expires_in) || 3600) * 1000,
        scope: typeof body.scope === "string" ? body.scope : "",
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchRedditUsername(accessToken) {
    if (!accessToken) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8_000);
    try {
      const resp = await fetchFn(REDDIT_ME_URL, {
        headers: {
          "Authorization": `Bearer ${accessToken}`,
          "User-Agent": userAgent,
          "Accept": "application/json",
        },
        signal: ctrl.signal,
      });
      if (!resp.ok) return null;
      const body = await resp.json().catch(() => null);
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      return name || null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function isConnected() {
    const data = await ensureLoaded();
    const creds = resolveClientCredentials(data);
    if (!creds.clientId) return false;
    if (data.mode === "user") {
      return Boolean(data.refreshToken || (data.accessToken && now() < Number(data.expiresAt || 0) - 30_000));
    }
    if (data.mode === "app") {
      return Boolean(creds.clientId && creds.clientSecret);
    }
    // Environment variables with both ID + Secret allow zero-config app OAuth
    if (creds.fromEnv && creds.clientId && creds.clientSecret) {
      return true;
    }
    return false;
  }

  async function getPublicStatus({ redirectUri = "", localClient = true } = {}) {
    const data = await ensureLoaded();
    const creds = resolveClientCredentials(data);
    const connected = await isConnected();
    const effectiveMode = data.mode === "user"
      ? "user"
      : (data.mode === "app" || (creds.fromEnv && creds.clientId && creds.clientSecret) ? "app" : null);
    return {
      connected,
      mode: connected ? effectiveMode : null,
      username: connected && effectiveMode === "user" ? (data.username || null) : null,
      hasClientId: Boolean(creds.clientId),
      hasClientSecret: Boolean(creds.clientSecret),
      clientIdPreview: maskSecretId(creds.clientId),
      fromEnv: creds.fromEnv,
      redirectUri,
      localClient: Boolean(localClient),
    };
  }

  async function startAuthFlow({ clientId = "", clientSecret = "", redirectUri = "" } = {}) {
    const data = await ensureLoaded();
    const cleanRedirect = String(redirectUri || "").trim();
    if (!cleanRedirect || !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\//i.test(cleanRedirect)) {
      const err = new Error("Redirect URI must be a localhost callback URL.");
      err.statusCode = 400;
      throw err;
    }
    const existing = resolveClientCredentials(data);
    const nextClientId = String(clientId || "").trim() || existing.clientId;
    const suppliedSecret = typeof clientSecret === "string" ? clientSecret.trim() : "";
    const nextClientSecret = suppliedSecret
      ? suppliedSecret
      : (String(clientId || "").trim() && String(clientId || "").trim() !== existing.clientId ? "" : existing.clientSecret);

    if (!nextClientId) {
      const err = new Error("Enter your Reddit OAuth Client ID first.");
      err.statusCode = 400;
      throw err;
    }

    // Persist entered client app settings (without clobbering any existing valid session yet)
    if (String(clientId || "").trim()) {
      await persist({
        ...data,
        clientId: nextClientId,
        clientSecret: nextClientSecret,
      });
    }

    pruneExpiredStates();
    const state = randomBytes(24).toString("hex");
    pendingStates.set(state, {
      redirectUri: cleanRedirect,
      clientId: nextClientId,
      clientSecret: nextClientSecret,
      expiresAt: now() + OAUTH_STATE_TTL_MS,
    });

    const params = new URLSearchParams({
      client_id: nextClientId,
      response_type: "code",
      state,
      redirect_uri: cleanRedirect,
      duration: "permanent",
      scope: "read identity",
    });

    return {
      ok: true,
      authorizeUrl: `${REDDIT_AUTHORIZE_URL}?${params.toString()}`,
      state,
      redirectUri: cleanRedirect,
    };
  }

  async function handleOAuthCallback({ code = "", state = "", error = "" } = {}) {
    pruneExpiredStates();
    const cleanState = String(state || "").trim();
    const pending = cleanState ? pendingStates.get(cleanState) : null;
    if (cleanState) pendingStates.delete(cleanState);

    if (!pending) {
      return { ok: false, statusCode: 400, error: "Invalid or expired Reddit OAuth session state. Please start sign-in again." };
    }
    if (error) {
      const msg = error === "access_denied"
        ? "Reddit sign-in was cancelled."
        : `Reddit rejected authorization: ${String(error)}`;
      return { ok: false, statusCode: 400, error: msg };
    }
    const cleanCode = String(code || "").trim();
    if (!cleanCode) {
      return { ok: false, statusCode: 400, error: "Missing authorization code from Reddit." };
    }

    try {
      const tok = await requestRedditToken({
        grant_type: "authorization_code",
        code: cleanCode,
        redirect_uri: pending.redirectUri,
      }, {
        clientId: pending.clientId,
        clientSecret: pending.clientSecret,
      });
      const username = await fetchRedditUsername(tok.accessToken);
      const prev = await ensureLoaded();
      await persist({
        ...prev,
        mode: "user",
        clientId: pending.clientId,
        clientSecret: pending.clientSecret,
        accessToken: tok.accessToken,
        refreshToken: tok.refreshToken || "",
        expiresAt: tok.expiresAt,
        username: username || null,
        updatedAt: new Date(now()).toISOString(),
      });
      return { ok: true, username: username || null };
    } catch (err) {
      return { ok: false, statusCode: err?.statusCode || 502, error: err?.message || "Failed to exchange Reddit OAuth code." };
    }
  }

  async function connectAppCredentials({ clientId = "", clientSecret = "" } = {}) {
    const data = await ensureLoaded();
    const existing = resolveClientCredentials(data);
    const nextId = String(clientId || "").trim() || existing.clientId;
    const nextSecret = String(clientSecret || "").trim() || (nextId === existing.clientId ? existing.clientSecret : "");
    if (!nextId || !nextSecret) {
      const err = new Error("Both Client ID and Client Secret are required for app-only OAuth credentials.");
      err.statusCode = 400;
      throw err;
    }

    const tok = await requestRedditToken(
      { grant_type: "client_credentials" },
      { clientId: nextId, clientSecret: nextSecret },
    );

    await persist({
      ...data,
      mode: "app",
      clientId: nextId,
      clientSecret: nextSecret,
      accessToken: tok.accessToken,
      refreshToken: "",
      expiresAt: tok.expiresAt,
      username: null,
      updatedAt: new Date(now()).toISOString(),
    });
    return getPublicStatus({ localClient: true });
  }

  async function getAccessToken({ forceRefresh = false } = {}) {
    const data = await ensureLoaded();
    const creds = resolveClientCredentials(data);
    if (!creds.clientId) return null;

    if (!forceRefresh && data.accessToken && now() < Number(data.expiresAt || 0) - 30_000) {
      return data.accessToken;
    }

    if (inFlightTokenPromise) return inFlightTokenPromise;

    const run = (async () => {
      try {
        if (data.mode === "user") {
          if (!data.refreshToken) return null;
          const tok = await requestRedditToken(
            { grant_type: "refresh_token", refresh_token: data.refreshToken },
            creds,
          );
          await persist({
            ...data,
            accessToken: tok.accessToken,
            refreshToken: tok.refreshToken || data.refreshToken,
            expiresAt: tok.expiresAt,
            updatedAt: new Date(now()).toISOString(),
          });
          return tok.accessToken;
        }
        if ((data.mode === "app" || creds.fromEnv) && creds.clientId && creds.clientSecret) {
          const tok = await requestRedditToken(
            { grant_type: "client_credentials" },
            creds,
          );
          if (!creds.fromEnv) {
            await persist({
              ...data,
              mode: "app",
              accessToken: tok.accessToken,
              expiresAt: tok.expiresAt,
              updatedAt: new Date(now()).toISOString(),
            });
          } else {
            stateData = {
              ...data,
              accessToken: tok.accessToken,
              expiresAt: tok.expiresAt,
            };
          }
          return tok.accessToken;
        }
        return null;
      } catch {
        return null;
      }
    })().finally(() => {
      if (inFlightTokenPromise === run) inFlightTokenPromise = null;
    });
    inFlightTokenPromise = run;
    return run;
  }

  async function disconnect({ clearClientApp = false } = {}) {
    const data = await ensureLoaded();
    const creds = resolveClientCredentials(data);
    // Best-effort revoke refresh/access token at Reddit
    if (creds.clientId && (data.refreshToken || data.accessToken)) {
      const auth = Buffer.from(`${creds.clientId}:${creds.clientSecret || ""}`).toString("base64");
      const token = data.refreshToken || data.accessToken;
      const hint = data.refreshToken ? "refresh_token" : "access_token";
      try {
        await fetchFn(REDDIT_REVOKE_URL, {
          method: "POST",
          headers: {
            "Authorization": `Basic ${auth}`,
            "Content-Type": "application/x-www-form-urlencoded",
            "User-Agent": userAgent,
          },
          body: new URLSearchParams({ token, token_type_hint: hint }).toString(),
          signal: AbortSignal.timeout(5000),
        });
      } catch { /* best-effort */ }
    }

    if (clearClientApp) {
      stateData = {};
      loaded = true;
      if (filePath) {
        await unlink(filePath).catch(() => {});
      }
    } else {
      await persist({
        ...(data.clientId ? { clientId: data.clientId } : {}),
        ...(data.clientSecret ? { clientSecret: data.clientSecret } : {}),
      });
    }
    return getPublicStatus({ localClient: true });
  }

  return {
    isConnected,
    getPublicStatus,
    startAuthFlow,
    handleOAuthCallback,
    connectAppCredentials,
    getAccessToken,
    disconnect,
  };
}
