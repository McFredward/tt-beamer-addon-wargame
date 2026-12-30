import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createBattlemapSourcesService } from "../server/battlemap-sources.mjs";
import { buildOAuthCallbackHtml, createRedditOAuthManager } from "../server/reddit-oauth.mjs";
import { createWargameRouteHandler } from "../server/wargame-routes.mjs";

function makeJsonRes(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map([["content-type", "application/json"]]),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

test("Reddit OAuth2 manager supports user sign-in, token refresh, 401 retry, app credentials, and revoke", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ttb-reddit-oauth-"));
  const filePath = path.join(tmp, "reddit-oauth.json");
  let clock = 1_700_000_000_000;
  let tokenIssueCount = 0;
  let revoked = false;
  const authHeadersSeen = [];
  let rejectFirstOAuthBrowse = false;

  const fakeFetch = async (url, init = {}) => {
    const u = String(url);
    if (u === "https://www.reddit.com/api/v1/access_token") {
      const bodyStr = String(init.body || "");
      tokenIssueCount += 1;
      if (bodyStr.includes("grant_type=authorization_code")) {
        assert.ok(bodyStr.includes("code=AUTH_CODE_123"));
        return makeJsonRes({
          access_token: `user_access_${tokenIssueCount}`,
          refresh_token: "user_refresh_perm",
          expires_in: 3600,
          scope: "read identity",
        });
      }
      if (bodyStr.includes("grant_type=refresh_token")) {
        assert.ok(bodyStr.includes("refresh_token=user_refresh_perm"));
        return makeJsonRes({
          access_token: `user_access_refreshed_${tokenIssueCount}`,
          expires_in: 3600,
          scope: "read identity",
        });
      }
      if (bodyStr.includes("grant_type=client_credentials")) {
        return makeJsonRes({
          access_token: `app_access_${tokenIssueCount}`,
          expires_in: 3600,
        });
      }
    }
    if (u === "https://oauth.reddit.com/api/v1/me") {
      return makeJsonRes({ name: "MapMakerFred" });
    }
    if (u === "https://www.reddit.com/api/v1/revoke_token") {
      revoked = true;
      return makeJsonRes({}, 204);
    }
    if (u.startsWith("https://oauth.reddit.com/r/battlemaps/hot.json")) {
      const auth = init.headers?.Authorization || init.headers?.authorization || "";
      authHeadersSeen.push(auth);
      if (rejectFirstOAuthBrowse) {
        rejectFirstOAuthBrowse = false;
        return makeJsonRes({ message: "Unauthorized" }, 401);
      }
      return makeJsonRes({
        data: {
          children: [{
            data: {
              id: "rd_oauth_1",
              subreddit: "battlemaps",
              title: "Sunken Crypt [30x20]",
              author: "cartographer",
              permalink: "/r/battlemaps/comments/rd_oauth_1/sunken_crypt/",
              url: "https://i.redd.it/sunken_crypt.png",
              post_hint: "image",
            },
          }],
        },
      });
    }
    throw new Error(`Unexpected fetch URL in test: ${u}`);
  };

  try {
    const oauth = createRedditOAuthManager({
      filePath,
      fetchFn: fakeFetch,
      envClientId: "",
      envClientSecret: "",
      now: () => clock,
    });

    const st0 = await oauth.getPublicStatus({ redirectUri: "http://localhost:4173/api/platform/battlemaps/sources/reddit/oauth/callback" });
    assert.equal(st0.connected, false);
    assert.equal(st0.hasClientId, false);

    // 1. Start user Authorization Code flow (installed app with empty clientSecret)
    const started = await oauth.startAuthFlow({
      clientId: "client_id_abc12345",
      clientSecret: "",
      redirectUri: "http://localhost:4173/api/platform/battlemaps/sources/reddit/oauth/callback",
    });
    assert.equal(started.ok, true);
    assert.match(started.authorizeUrl, /^https:\/\/www\.reddit\.com\/api\/v1\/authorize\?/);
    assert.ok(started.authorizeUrl.includes("duration=permanent"));
    assert.ok(started.authorizeUrl.includes("scope=read+identity"));

    // Invalid state must be rejected
    const badCb = await oauth.handleOAuthCallback({ code: "AUTH_CODE_123", state: "wrong-state" });
    assert.equal(badCb.ok, false);

    // Valid callback exchanges code, fetches username, persists with 0600, and masks secrets in public status
    const okCb = await oauth.handleOAuthCallback({ code: "AUTH_CODE_123", state: started.state });
    assert.equal(okCb.ok, true);
    assert.equal(okCb.username, "MapMakerFred");

    // Replaying same state must fail (single-use CSRF token)
    const replayCb = await oauth.handleOAuthCallback({ code: "AUTH_CODE_123", state: started.state });
    assert.equal(replayCb.ok, false);

    const fileSt = await stat(filePath);
    if (process.platform !== "win32") {
      assert.equal(fileSt.mode & 0o777, 0o600, "reddit-oauth.json must have 0600 permissions");
    }

    const st1 = await oauth.getPublicStatus();
    assert.equal(st1.connected, true);
    assert.equal(st1.mode, "user");
    assert.equal(st1.username, "MapMakerFred");
    assert.equal("accessToken" in st1, false);
    assert.equal("refreshToken" in st1, false);
    assert.equal("clientSecret" in st1, false);

    // 2. Browse Reddit Battlemaps uses oauth.reddit.com with Bearer token & auto-refreshes after expiry / 401
    const sources = createBattlemapSourcesService({ fetchFn: fakeFetch, redditAuth: oauth });
    const listInfo = await sources.listSources();
    const rdEntry = listInfo.sources.find(s => s.id === "reddit");
    assert.equal(rdEntry?.requiresAuth, true);
    assert.equal(rdEntry?.authConnected, true);
    assert.equal(rdEntry?.authUsername, "MapMakerFred");

    const browse1 = await sources.browse({ source: "reddit", subFilter: "battlemaps" });
    assert.equal(browse1.items.length, 1);
    assert.equal(browse1.items[0].title, "Sunken Crypt [30x20]");
    assert.equal(authHeadersSeen[0], "Bearer user_access_1");

    // Simulate expired token -> automatic refresh_token renewal
    sources.invalidateRedditCache();
    clock += 3700 * 1000;
    const browse2 = await sources.browse({ source: "reddit", subFilter: "battlemaps" });
    assert.equal(browse2.items.length, 1);
    assert.equal(authHeadersSeen[1], "Bearer user_access_refreshed_2");

    // Simulate 401 on valid-looking token -> automatic forceRefresh retry succeeds!
    sources.invalidateRedditCache();
    rejectFirstOAuthBrowse = true;
    const browse3 = await sources.browse({ source: "reddit", subFilter: "battlemaps" });
    assert.equal(browse3.items.length, 1);
    assert.equal(authHeadersSeen[3], "Bearer user_access_refreshed_3");

    // 3. Disconnect revokes token & preserves Client ID when clearClientApp=false
    const afterOut = await oauth.disconnect({ clearClientApp: false });
    assert.equal(revoked, true);
    assert.equal(afterOut.connected, false);
    assert.equal(afterOut.hasClientId, true);

    // 4. App-only client_credentials flow
    const appSt = await oauth.connectAppCredentials({ clientId: "app_id_xyz987", clientSecret: "super_secret_val" });
    assert.equal(appSt.connected, true);
    assert.equal(appSt.mode, "app");
    assert.equal(await oauth.getAccessToken(), "app_access_4");

    // 5. Forget App ID deletes file cleanly
    await oauth.disconnect({ clearClientApp: true });
    await assert.rejects(() => readFile(filePath, "utf8"));

    // 6. Callback HTML safely escapes user/error text
    const html = buildOAuthCallbackHtml({ ok: false, error: "<script>alert(1)</script>" });
    assert.ok(!html.includes("<script>alert(1)</script>"));
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("Wargame Reddit OAuth HTTP routes block remote clients and enforce same-origin", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ttb-reddit-routes-"));
  try {
    const handler = createWargameRouteHandler({
      platformService: { getSnapshot: () => null },
      getActiveBoardId: () => "wargame",
      getBoard: () => null,
      battlemapsDir: path.join(tmp, "battlemaps"),
      dataDir: path.join(tmp, "data"),
      parseJsonBody: async () => ({ clientId: "abc" }),
      sendJson: (res, code, data) => {
        res.statusCode = code;
        res.body = data;
      },
    });

    // Remote client blocked with 403 on POST /auth/start
    const remoteRes = { statusCode: 0, body: null };
    const handledRemote = await handler(
      {
        method: "POST",
        headers: { host: "192.168.1.5:4173", origin: "http://192.168.1.5:4173" },
        socket: { remoteAddress: "192.168.1.22" },
      },
      remoteRes,
      "/api/platform/battlemaps/sources/reddit/auth/start",
      new URLSearchParams(),
    );
    assert.equal(handledRemote, true);
    assert.equal(remoteRes.statusCode, 403);

    // Localhost GET /auth succeeds and reports localClient=true + redirectUri
    const localRes = { statusCode: 0, body: null };
    const handledLocal = await handler(
      {
        method: "GET",
        headers: { host: "localhost:4173" },
        socket: { remoteAddress: "127.0.0.1" },
      },
      localRes,
      "/api/platform/battlemaps/sources/reddit/auth",
      new URLSearchParams(),
    );
    assert.equal(handledLocal, true);
    assert.equal(localRes.statusCode, 200);
    assert.equal(localRes.body.ok, true);
    assert.equal(localRes.body.auth.localClient, true);
    assert.equal(localRes.body.auth.redirectUri, "http://localhost:4173/api/platform/battlemaps/sources/reddit/oauth/callback");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
