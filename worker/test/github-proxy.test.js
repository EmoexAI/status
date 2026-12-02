/**
 * GitHub API proxy: allow-list, cache key normalisation, caching, stale
 * fallback, and the two error strings that must never reach Upptime.
 */

import test from "node:test";
import assert from "node:assert/strict";

import worker from "../src/index.js";
import {
  FRESH_MS,
  UPSTREAM_PER_HOUR,
  canonicalize,
  handleGithubProxy,
  upstreamBudget,
} from "../src/github-proxy.js";

const BASE = "https://status-api.emoexai.com/github";
const ENV = { GITHUB_READ_TOKEN: "test-token" };

const canon = (path) => canonicalize(new URL(BASE + path));
const get = (path, headers) => new Request(BASE + path, { headers });

function fakeCache() {
  const store = new Map();
  return {
    store,
    async match(key) {
      const hit = store.get(key.url);
      return hit ? hit.clone() : undefined;
    },
    async put(key, response) {
      store.set(key.url, response.clone());
    },
  };
}

function fakeFetch(responder) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    return responder(url, init);
  };
  impl.calls = calls;
  return impl;
}

const ok = (body = [{ number: 1, title: "API is down" }]) => () =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

function setup({ responder = ok(), budget = true, now = 1_000_000, env = ENV } = {}) {
  const deps = {
    cache: fakeCache(),
    fetch: fakeFetch(responder),
    budget: async () => budget,
    now: () => deps.clock,
    clock: now,
  };
  const call = (path, headers) => handleGithubProxy(get(path, headers), env, new URL(BASE + path), deps);
  return { deps, call };
}

/* ---------------------------- allow-list ---------------------------- */

test("canonicalizes the requests Upptime and status.js make", () => {
  assert.equal(
    canon("/repos/EmoexAI/status/issues?state=open&filter=all&sort=created&direction=desc&labels=status"),
    "/repos/EmoexAI/status/issues?state=open&labels=status&sort=created&direction=desc"
  );
  assert.equal(
    canon("/repos/EmoexAI/status/issues?state=closed&filter=all&sort=created&direction=desc&labels=status%2Capi"),
    "/repos/EmoexAI/status/issues?state=closed&labels=status%2Capi&sort=created&direction=desc"
  );
  assert.equal(
    canon("/repos/EmoexAI/status/issues?state=all&labels=status&sort=updated&direction=desc&per_page=100&page=3"),
    "/repos/EmoexAI/status/issues?state=all&labels=status&sort=updated&direction=desc&per_page=100&page=3"
  );
  assert.equal(canon("/repos/EmoexAI/status/issues/42?sort=created&direction=desc"), "/repos/EmoexAI/status/issues/42");
  assert.equal(canon("/repos/EmoexAI/status/issues/42/comments"), "/repos/EmoexAI/status/issues/42/comments");
  assert.equal(
    canon("/repos/EmoexAI/status/commits?path=history%2Fapi.yml&per_page=28"),
    "/repos/EmoexAI/status/commits?path=history%2Fapi.yml&per_page=28"
  );
});

test("parameter order and unknown parameters do not change the cache key", () => {
  const a = canon("/repos/EmoexAI/status/issues?labels=status&state=open");
  const b = canon("/repos/emoexai/STATUS/issues/?state=open&labels=status&cachebust=123&filter=all");
  assert.equal(a, b);
});

test("rejects everything outside the allow-list", () => {
  for (const path of [
    "",
    "/",
    "/rate_limit",
    "/user",
    "/repos/EmoexAI/other/issues",
    "/repos/someone/status/issues",
    "/repos/EmoexAI/status",
    "/repos/EmoexAI/status/contents/README.md",
    "/repos/EmoexAI/status/pulls",
    "/repos/EmoexAI/status/issues/0",
    "/repos/EmoexAI/status/issues/abc",
    "/repos/EmoexAI/status/issues/1/events",
    "/repos/EmoexAI/status/issues?state=bogus",
    "/repos/EmoexAI/status/issues?labels=Status",
    "/repos/EmoexAI/status/issues?labels=a,b,c",
    "/repos/EmoexAI/status/issues?per_page=101",
    "/repos/EmoexAI/status/issues?page=11",
    "/repos/EmoexAI/status/commits",
    "/repos/EmoexAI/status/commits?path=README.md",
    "/repos/EmoexAI/status/commits?path=history/../secret.yml",
    "/repos/EmoexAI/status/commits?path=history/api.yml/x",
  ]) {
    assert.equal(canon(path), null, path);
  }
});

test("disallowed paths and methods are a 404 and never reach GitHub", async () => {
  const { deps, call } = setup();
  const res = await call("/user");
  assert.equal(res.status, 404);
  const post = await handleGithubProxy(
    new Request(BASE + "/repos/EmoexAI/status/issues", { method: "POST", body: "{}" }),
    ENV,
    new URL(BASE + "/repos/EmoexAI/status/issues"),
    deps
  );
  assert.equal(post.status, 404);
  assert.equal(deps.fetch.calls.length, 0);
});

/* ------------------------------ caching ----------------------------- */

test("fetches once with the worker token, then serves from cache", async () => {
  const { deps, call } = setup();
  const first = await call("/repos/EmoexAI/status/issues?state=open&labels=status");
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("x-proxy-cache"), "MISS");
  assert.deepEqual(await first.json(), [{ number: 1, title: "API is down" }]);

  const [upstream] = deps.fetch.calls;
  assert.equal(upstream.url, "https://api.github.com/repos/EmoexAI/status/issues?state=open&labels=status");
  assert.equal(upstream.init.headers.Authorization, "Bearer test-token");

  for (let i = 0; i < 50; i += 1) {
    const again = await call("/repos/EmoexAI/status/issues?labels=status&state=open&junk=" + i);
    assert.equal(again.status, 200);
    assert.equal(again.headers.get("x-proxy-cache"), "HIT");
  }
  assert.equal(deps.fetch.calls.length, 1);
});

test("refetches after the fresh window", async () => {
  const { deps, call } = setup();
  await call("/repos/EmoexAI/status/issues/7");
  deps.clock += FRESH_MS - 1;
  assert.equal((await call("/repos/EmoexAI/status/issues/7")).headers.get("x-proxy-cache"), "HIT");
  deps.clock += 2;
  assert.equal((await call("/repos/EmoexAI/status/issues/7")).headers.get("x-proxy-cache"), "MISS");
  assert.equal(deps.fetch.calls.length, 2);
});

test("a visitor's Authorization header is never forwarded", async () => {
  const { deps, call } = setup();
  await call("/repos/EmoexAI/status/issues/1", { Authorization: "token visitor-pat" });
  const sent = JSON.stringify(deps.fetch.calls[0].init.headers);
  assert.ok(!sent.includes("visitor-pat"));
});

for (const upstreamStatus of [404, 410]) {
  test(`GitHub ${upstreamStatus} is cached and answered as a neutral 404`, async () => {
    const { deps, call } = setup({
      responder: () => new Response('{"message":"This issue was deleted"}', { status: upstreamStatus }),
    });
    assert.equal((await call("/repos/EmoexAI/status/issues/999")).status, 404);
    const again = await call("/repos/EmoexAI/status/issues/999");
    assert.equal(again.status, 404);
    assert.equal(again.headers.get("x-proxy-cache"), "HIT");
    assert.deepEqual(await again.json(), { message: "Not Found" });
    assert.equal(deps.fetch.calls.length, 1);
  });
}

/* --------------------------- failure modes -------------------------- */

const TRIGGERS = /rate limit exceeded|bad credentials/i;

for (const [name, responder] of [
  ["rate limit", () => new Response('{"message":"API rate limit exceeded for 1.2.3.4."}', { status: 403 })],
  ["bad credentials", () => new Response('{"message":"Bad credentials"}', { status: 401 })],
  ["server error", () => new Response("oops", { status: 502 })],
  ["network error", () => { throw new TypeError("fetch failed"); }],
]) {
  test(`${name}: stale data when cached, neutral 503 when not, never a trigger string`, async () => {
    let fail = false;
    const { deps, call } = setup({ responder: (...a) => (fail ? responder(...a) : ok()()) });

    const cold = setup({ responder });
    const coldRes = await cold.call("/repos/EmoexAI/status/issues?state=open");
    assert.equal(coldRes.status, 503);
    assert.doesNotMatch(await coldRes.text(), TRIGGERS);

    await call("/repos/EmoexAI/status/issues?state=open");
    fail = true;
    deps.clock += FRESH_MS + 1;
    const stale = await call("/repos/EmoexAI/status/issues?state=open");
    assert.equal(stale.status, 200);
    assert.equal(stale.headers.get("x-proxy-cache"), "STALE");
    assert.doesNotMatch(await stale.text(), TRIGGERS);
  });
}

test("without a token it never calls GitHub anonymously", async () => {
  const { deps, call } = setup({ env: {} });
  const res = await call("/repos/EmoexAI/status/issues?state=open");
  assert.equal(res.status, 503);
  assert.equal(deps.fetch.calls.length, 0);
});

test("spent upstream budget serves stale or 503 without calling GitHub", async () => {
  const { deps, call } = setup({ budget: false });
  assert.equal((await call("/repos/EmoexAI/status/issues?state=open")).status, 503);
  assert.equal(deps.fetch.calls.length, 0);
});

test("a 200 whose body fails mid-download falls back to stale or 503", async () => {
  const broken = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("[{"));
          controller.error(new Error("connection reset"));
        },
      }),
      { status: 200 }
    );

  const cold = setup({ responder: broken });
  const coldRes = await cold.call("/repos/EmoexAI/status/issues/3");
  assert.equal(coldRes.status, 503);

  let fail = false;
  const { deps, call } = setup({ responder: (...a) => (fail ? broken(...a) : ok()()) });
  await call("/repos/EmoexAI/status/issues/3");
  fail = true;
  deps.clock += FRESH_MS + 1;
  const stale = await call("/repos/EmoexAI/status/issues/3");
  assert.equal(stale.status, 200);
  assert.equal(stale.headers.get("x-proxy-cache"), "STALE");
});

/* ------------------------------ budget ------------------------------ */

const fakeDB = (first) => ({ prepare: () => ({ bind: () => ({ first }) }) });

test("upstream budget allows up to the limit and fails closed", async () => {
  assert.equal(await upstreamBudget({ DB: fakeDB(async () => ({ count: 1 })) }), true);
  assert.equal(await upstreamBudget({ DB: fakeDB(async () => ({ count: UPSTREAM_PER_HOUR })) }), true);
  assert.equal(await upstreamBudget({ DB: fakeDB(async () => ({ count: UPSTREAM_PER_HOUR + 1 })) }), false);
  assert.equal(await upstreamBudget({ DB: fakeDB(async () => null) }), false);
  assert.equal(
    await upstreamBudget({ DB: fakeDB(async () => { throw new Error("D1 quota exceeded"); }) }),
    false
  );
});

/* ------------------------- through the router ----------------------- */

test("router: /github goes to the proxy with CORS, and the budget uses D1", async (t) => {
  const cache = fakeCache();
  const upstream = fakeFetch(ok());
  const realFetch = globalThis.fetch;
  globalThis.caches = { default: cache };
  globalThis.fetch = upstream;
  t.after(() => {
    globalThis.fetch = realFetch;
    delete globalThis.caches;
  });

  const budgetKeys = [];
  const DB = {
    prepare: () => ({
      bind: (key) => ({
        first: async () => {
          budgetKeys.push(key);
          return { count: 1 };
        },
      }),
    }),
  };
  const env = { ...ENV, DB, ALLOWED_ORIGINS: "https://status.emoexai.com" };
  const res = await worker.fetch(
    new Request(BASE + "/repos/EmoexAI/status/issues?state=open&labels=maintenance", {
      headers: { Origin: "https://status.emoexai.com" },
    }),
    env
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "https://status.emoexai.com");
  assert.deepEqual(budgetKeys, ["gh:upstream"]);
  assert.equal(upstream.calls.length, 1);
  assert.ok(UPSTREAM_PER_HOUR > 0);

  const miss = await worker.fetch(new Request(BASE + "/rate_limit"), env);
  assert.equal(miss.status, 404);
  assert.equal(upstream.calls.length, 1);
});

test("router: a broken D1 never lets a request reach GitHub", async (t) => {
  const cache = fakeCache();
  const upstream = fakeFetch(ok());
  const realFetch = globalThis.fetch;
  globalThis.caches = { default: cache };
  globalThis.fetch = upstream;
  t.after(() => {
    globalThis.fetch = realFetch;
    delete globalThis.caches;
  });

  let dbUp = true;
  const DB = fakeDB(async () => {
    if (!dbUp) throw new Error("D1 unavailable");
    return { count: 1 };
  });
  const env = { ...ENV, DB };
  const path = "/repos/EmoexAI/status/issues?state=open";

  dbUp = false;
  const cold = await worker.fetch(new Request(BASE + "/repos/EmoexAI/status/issues/5"), env);
  assert.equal(cold.status, 503);
  assert.equal(upstream.calls.length, 0);

  dbUp = true;
  assert.equal((await worker.fetch(new Request(BASE + path), env)).status, 200);
  assert.equal(upstream.calls.length, 1);

  // Age the cached entry past the fresh window, then lose D1.
  for (const [key, response] of cache.store) {
    const headers = new Headers(response.headers);
    headers.set("x-fetched-at", String(Date.now() - FRESH_MS - 1));
    cache.store.set(key, new Response(await response.clone().text(), { status: response.status, headers }));
  }
  dbUp = false;
  const stale = await worker.fetch(new Request(BASE + path), env);
  assert.equal(stale.status, 200);
  assert.equal(stale.headers.get("x-proxy-cache"), "STALE");
  assert.equal(upstream.calls.length, 1);
});

test("router: CORS preflight allows the user-agent header Octokit sets", async () => {
  const res = await worker.fetch(
    new Request(BASE + "/repos/EmoexAI/status/issues", {
      method: "OPTIONS",
      headers: {
        Origin: "https://status.emoexai.com",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "user-agent",
      },
    }),
    { ALLOWED_ORIGINS: "https://status.emoexai.com" }
  );
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("access-control-allow-origin"), "https://status.emoexai.com");
  const allowed = res.headers.get("access-control-allow-headers").split(",").map((h) => h.trim());
  assert.ok(allowed.includes("user-agent"));
});
