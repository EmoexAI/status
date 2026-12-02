/**
 * Read-only, cached GitHub API proxy for the status page.
 *
 * Without it, every visitor's browser calls api.github.com directly and
 * shares the unauthenticated 60 requests/hour per IP. An office behind one
 * IP burns that in minutes, and Upptime then sends people to a page that asks
 * for a personal access token. Here the worker calls GitHub with its own
 * read-only token and caches the answers, so visitors never touch the GitHub
 * API at all.
 *
 * This is deliberately NOT a generic proxy. Only the handful of read-only
 * endpoints the status page uses are allowed, query parameters are rebuilt
 * from an allow-list in a fixed order (so junk parameters cannot bust the
 * cache), and everything else is a 404.
 *
 * Two error strings must never reach the browser: Upptime redirects to its
 * PAT form when an error message contains "rate limit exceeded" and to
 * /error on "Bad credentials". GitHub's own error bodies are therefore never
 * passed through; failures are served from stale cache or a neutral 503.
 *
 * Routes (prefix /github, mirroring https://api.github.com):
 *   GET /github/repos/EmoexAI/status/issues
 *   GET /github/repos/EmoexAI/status/issues/{number}
 *   GET /github/repos/EmoexAI/status/issues/{number}/comments
 *   GET /github/repos/EmoexAI/status/commits?path=history/{slug}.yml
 */

export const GITHUB_PREFIX = "/github";

const OWNER = "EmoexAI";
const REPO = "status";
const UPSTREAM = "https://api.github.com";

// Served from cache without asking GitHub for this long.
export const FRESH_MS = 5 * 60 * 1000;
// Kept this long so an upstream failure can still be answered with old data.
export const STALE_S = 24 * 60 * 60;
// Hard ceiling on calls to GitHub across the whole worker. The token allows
// 5000/hour; this leaves most of that untouched even if someone walks issue
// numbers to defeat the cache.
export const UPSTREAM_PER_HOUR = 1000;
const UPSTREAM_TIMEOUT_MS = 8000;
// What the browser may keep. Short, because the edge cache already absorbs
// the load and incident updates should show up promptly.
const BROWSER_MAX_AGE_S = 60;

const SLUG = /^[a-z0-9-]{1,64}$/;
const ISSUE_NUMBER = /^[1-9][0-9]{0,6}$/;

const UNAVAILABLE = { message: "Status data temporarily unavailable" };
const NOT_FOUND = { message: "Not Found" };

/**
 * Map an incoming /github/... URL to the canonical upstream path + query, or
 * null when it is not on the allow-list. The result is also the cache key.
 */
export function canonicalize(url) {
  const path = url.pathname.replace(/\/+$/, "");
  if (!path.startsWith(GITHUB_PREFIX + "/")) return null;
  const parts = path.slice(GITHUB_PREFIX.length + 1).split("/");
  if (parts.length < 4 || parts[0] !== "repos") return null;
  if (parts[1].toLowerCase() !== OWNER.toLowerCase() || parts[2].toLowerCase() !== REPO) return null;

  const base = `/repos/${OWNER}/${REPO}`;
  const rest = parts.slice(3);
  const q = url.searchParams;

  if (rest.length === 1 && rest[0] === "issues") {
    const params = [];
    if (!pick(params, q, "state", (v) => ["open", "closed", "all"].includes(v))) return null;
    if (!pick(params, q, "labels", validLabels)) return null;
    if (!pick(params, q, "sort", (v) => ["created", "updated"].includes(v))) return null;
    if (!pick(params, q, "direction", (v) => v === "asc" || v === "desc")) return null;
    if (!pickPaging(params, q)) return null;
    return withQuery(`${base}/issues`, params);
  }
  if (rest.length === 2 && rest[0] === "issues" && ISSUE_NUMBER.test(rest[1])) {
    // Octokit adds sort/direction here; GitHub ignores them, so do we.
    return `${base}/issues/${rest[1]}`;
  }
  if (rest.length === 3 && rest[0] === "issues" && ISSUE_NUMBER.test(rest[1]) && rest[2] === "comments") {
    const params = [];
    if (!pickPaging(params, q)) return null;
    return withQuery(`${base}/issues/${rest[1]}/comments`, params);
  }
  if (rest.length === 1 && rest[0] === "commits") {
    const params = [];
    const historyFile = (v) => {
      const m = /^history\/([^/]+)\.yml$/.exec(v);
      return Boolean(m && SLUG.test(m[1]));
    };
    if (!q.has("path")) return null;
    if (!pick(params, q, "path", historyFile)) return null;
    if (!pickPaging(params, q)) return null;
    return withQuery(`${base}/commits`, params);
  }
  return null;
}

function validLabels(value) {
  const labels = value.split(",");
  return labels.length <= 2 && labels.every((label) => SLUG.test(label));
}

// Copies an allowed parameter when present. Returns false on a bad value.
function pick(params, query, name, valid) {
  if (!query.has(name)) return true;
  const value = query.get(name);
  if (!valid(value)) return false;
  params.push([name, value]);
  return true;
}

function pickPaging(params, query) {
  return (
    pick(params, query, "per_page", (v) => /^[1-9][0-9]?$|^100$/.test(v)) &&
    pick(params, query, "page", (v) => /^([1-9]|10)$/.test(v))
  );
}

function withQuery(path, params) {
  if (!params.length) return path;
  return `${path}?${params.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")}`;
}

/**
 * @param {Request} request  only its method is read; its headers (including
 *                           any Authorization a visitor's browser still
 *                           sends) are never forwarded or logged
 * @param {object}  env      GITHUB_READ_TOKEN secret
 * @param {URL}     url
 * @param {object}  deps     { cache, fetch, budget, now } — injectable for tests
 */
export async function handleGithubProxy(request, env, url, deps) {
  if (request.method !== "GET") return reply(NOT_FOUND, 404);

  const target = canonicalize(url);
  if (!target) return reply(NOT_FOUND, 404);

  const { cache, budget } = deps;
  const fetchImpl = deps.fetch || fetch;
  const now = deps.now ? deps.now() : Date.now();
  const cacheKey = new Request(`https://github-proxy.cache${target}`);

  let cached = null;
  try {
    cached = await cache.match(cacheKey);
  } catch (error) {
    console.error("github proxy: cache read failed", String(error));
  }
  const fetchedAt = cached ? Number(cached.headers.get("x-fetched-at")) : 0;
  if (cached && now - fetchedAt < FRESH_MS) return fromCache(cached, "HIT");

  const fallback = (reason) => {
    console.error(`github proxy: ${reason} for ${target}`);
    return cached ? fromCache(cached, "STALE") : reply(UNAVAILABLE, 503);
  };

  if (!env.GITHUB_READ_TOKEN) return fallback("GITHUB_READ_TOKEN not set");
  if (!(await budget())) return fallback("hourly upstream budget spent");

  let upstream;
  let body;
  try {
    upstream = await fetchImpl(UPSTREAM + target, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${env.GITHUB_READ_TOKEN}`,
        "User-Agent": "emoex-status-proxy",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    // The body read stays inside the guard: headers can arrive and the
    // stream (or the timeout) can still fail while downloading.
    if (upstream.status === 200) body = await upstream.text();
  } catch (error) {
    return fallback(`upstream fetch failed (${error && error.name})`);
  }

  // 404 (no such issue) and 410 (deleted issue) are real answers. Both are
  // cached as a neutral 404, so walking issue numbers does not hit GitHub
  // every time.
  if (upstream.status === 404 || upstream.status === 410) {
    body = JSON.stringify(NOT_FOUND);
  } else if (upstream.status !== 200) {
    return fallback(`upstream status ${upstream.status}`);
  }
  const status = upstream.status === 200 ? 200 : 404;

  const stored = new Response(body, {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": `public, max-age=${STALE_S}`,
      "x-fetched-at": String(now),
    },
  });
  try {
    await cache.put(cacheKey, stored.clone());
  } catch (error) {
    console.error("github proxy: cache write failed", String(error));
  }
  return fromCache(stored, "MISS");
}

/**
 * Hourly fixed-window counter for calls to GitHub, in the same D1 table as
 * the subscribe limiter. Unlike that one it fails CLOSED: if the counter
 * cannot be read, the ceiling cannot be enforced, so no upstream call is made
 * and the caller gets stale data or a 503.
 */
export async function upstreamBudget(env, limit = UPSTREAM_PER_HOUR, windowSeconds = 3600) {
  const now = Math.floor(Date.now() / 1000);
  const windowStart = now - (now % windowSeconds);
  try {
    const row = await env.DB.prepare(
      "INSERT INTO rate_limits (key, window_start, count) VALUES (?1, ?2, 1) " +
        "ON CONFLICT(key) DO UPDATE SET " +
        "count = CASE WHEN rate_limits.window_start = ?2 THEN rate_limits.count + 1 ELSE 1 END, " +
        "window_start = ?2 " +
        "RETURNING count"
    )
      .bind("gh:upstream", windowStart)
      .first();
    return Boolean(row && typeof row.count === "number" && row.count <= limit);
  } catch (error) {
    console.error("github proxy: upstream budget unavailable, failing closed", String(error));
    return false;
  }
}

function fromCache(response, state) {
  return new Response(response.body, {
    status: response.status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": `public, max-age=${BROWSER_MAX_AGE_S}`,
      "x-proxy-cache": state,
    },
  });
}

function reply(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}
