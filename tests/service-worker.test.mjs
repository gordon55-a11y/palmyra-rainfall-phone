import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const ROOT = process.env.SW_TEST_ROOT
  ? path.resolve(process.env.SW_TEST_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const ORIGIN = "https://example.github.io";
const BASE_URL = `${ORIGIN}/palmyra-rainfall-phone/`;

function loadWorkerHarness({ fetchImpl } = {}) {
  const source = readFileSync(path.join(ROOT, "sw.js"), "utf8");
  const listeners = new Map();
  const store = new Map();
  let skipWaitingCalled = false;
  let claimCalled = false;

  const normalizeKey = (req) => {
    const raw = typeof req === "string" ? req : req.url;
    return new URL(raw, BASE_URL).href;
  };

  function bucket(name) {
    if (!store.has(name)) store.set(name, new Map());
    const map = store.get(name);
    return {
      async put(req, res) {
        map.set(normalizeKey(req), res);
      },
      async match(req) {
        return map.get(normalizeKey(req)) || undefined;
      },
    };
  }

  const caches = {
    async open(name) {
      return bucket(name);
    },
    async keys() {
      return [...store.keys()];
    },
    async delete(name) {
      return store.delete(name);
    },
    async match(req) {
      const key = normalizeKey(req);
      for (const map of store.values()) {
        if (map.has(key)) return map.get(key);
      }
      return undefined;
    },
  };

  const fetchCalls = [];
  const defaultFetch = async (input) => {
    fetchCalls.push(input);
    return new Response("ok", { status: 200 });
  };

  class FakeRequest {
    constructor(input, init = {}) {
      this.url = typeof input === "string" ? new URL(input, BASE_URL).href : input.url;
      this.method = init.method || (typeof input === "object" && input.method) || "GET";
      this.cache = init.cache ?? (typeof input === "object" ? input.cache : "default");
      this.credentials = init.credentials ?? (typeof input === "object" ? input.credentials : "same-origin");
      this.mode = init.mode ?? (typeof input === "object" ? input.mode : "cors");
    }
  }

  const selfObj = {
    location: new URL(`${BASE_URL}sw.js`),
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    async skipWaiting() {
      skipWaitingCalled = true;
    },
    clients: {
      async claim() {
        claimCalled = true;
      },
    },
  };

  const context = vm.createContext({
    self: selfObj,
    caches,
    fetch: fetchImpl ? (input) => { fetchCalls.push(input); return fetchImpl(input); } : defaultFetch,
    Request: FakeRequest,
    Response,
    URL,
    Promise,
  });

  vm.runInContext(source, context, { filename: "sw.js" });

  async function dispatch(type, extra = {}) {
    const handler = listeners.get(type);
    assert.ok(handler, `sw.js must register a "${type}" listener`);
    let waited = Promise.resolve();
    let responded = null;
    const event = {
      ...extra,
      waitUntil(promise) {
        waited = promise;
      },
      respondWith(promise) {
        responded = promise;
      },
    };
    handler(event);
    await waited;
    return responded ? await responded : undefined;
  }

  return {
    store,
    fetchCalls,
    FakeRequest,
    dispatch,
    wasSkipWaitingCalled: () => skipWaitingCalled,
    wasClaimCalled: () => claimCalled,
  };
}

function listRuntimeFiles() {
  const files = ["./index.html", "./manifest.webmanifest"];
  for (const dir of ["css", "js", "icons", "vendor"]) {
    const full = path.join(ROOT, dir);
    if (!existsSync(full)) continue;
    for (const entry of readdirSync(full, { withFileTypes: true })) {
      if (entry.isFile()) files.push(`./${dir}/${entry.name}`);
    }
  }
  return files.sort();
}

function htmlLocalAssets(html) {
  const assets = [];
  for (const match of html.matchAll(/<(?:link|script)\b[^>]*?\b(?:href|src)="(\.\/[^"]+)"/g)) {
    assets.push(match[1]);
  }
  return assets;
}

test("sw.js CACHE version matches ?v=N query strings on index.html and SHELL assets", async () => {
  const harness = loadWorkerHarness();
  await harness.dispatch("install");

  const cacheNames = [...harness.store.keys()];
  assert.equal(cacheNames.length, 1, "sw.js install must open exactly one cache");
  const cacheName = cacheNames[0];
  const versionMatch = /^palmyra-rain-pwa-v(\d+)$/.exec(cacheName);
  assert.ok(
    versionMatch,
    `sw.js CACHE name "${cacheName}" must match palmyra-rain-pwa-v<N>; update CACHE_VERSION in sw.js`,
  );
  const version = versionMatch[1];

  const html = readFileSync(path.join(ROOT, "index.html"), "utf8");
  const stylesheet = /<link\b[^>]*rel="stylesheet"[^>]*href="([^"]+)"/.exec(html)?.[1];
  const moduleScript = /<script\b[^>]*type="module"[^>]*src="([^"]+)"/.exec(html)?.[1];
  assert.equal(
    stylesheet,
    `./css/app.css?v=${version}`,
    `index.html stylesheet must be "./css/app.css?v=${version}" to match sw.js CACHE ${cacheName}`,
  );
  assert.equal(
    moduleScript,
    `./js/app.mjs?v=${version}`,
    `index.html module script must be "./js/app.mjs?v=${version}" to match sw.js CACHE ${cacheName}`,
  );

  const cachedUrls = new Set(harness.store.get(cacheName).keys());
  for (const asset of htmlLocalAssets(html)) {
    const abs = new URL(asset, BASE_URL).href;
    assert.ok(
      cachedUrls.has(abs),
      `Asset "${asset}" referenced by index.html must appear verbatim in sw.js SHELL`,
    );
    const relPath = asset.split("?")[0].replace(/^\.\//, "");
    assert.ok(existsSync(path.join(ROOT, relPath)), `Asset "${relPath}" referenced by index.html does not exist on disk`);
  }

  const manifest = JSON.parse(readFileSync(path.join(ROOT, "manifest.webmanifest"), "utf8"));
  for (const icon of manifest.icons || []) {
    const abs = new URL(icon.src, BASE_URL).href;
    assert.ok(
      cachedUrls.has(abs),
      `Icon "${icon.src}" from manifest.webmanifest must appear in sw.js SHELL`,
    );
  }
});

test("sw.js SHELL caches every shipped runtime file and never caches rain data or external URLs", async () => {
  const harness = loadWorkerHarness();
  await harness.dispatch("install");
  assert.equal(harness.wasSkipWaitingCalled(), true);

  for (const req of harness.fetchCalls) {
    assert.equal(
      req.cache,
      "reload",
      `sw.js install must fetch "${req.url}" with { cache: "reload" } to bypass GitHub Pages 10-minute cache`,
    );
  }

  const [cacheName] = [...harness.store.keys()];
  const cachedUrls = [...harness.store.get(cacheName).keys()];
  const cachedPaths = new Set();

  for (const fullUrl of cachedUrls) {
    const parsed = new URL(fullUrl);
    assert.equal(parsed.origin, ORIGIN, `sw.js SHELL must only cache same-origin files, found ${fullUrl}`);
    assert.doesNotMatch(
      parsed.pathname,
      /(?:rain-log|rainfall-book)\.json$/i,
      `sw.js SHELL must never cache rain data files (${fullUrl})`,
    );
    cachedPaths.add(`.${parsed.pathname.replace(/^\/palmyra-rainfall-phone/, "")}`);
  }

  for (const file of listRuntimeFiles()) {
    assert.ok(
      cachedPaths.has(file),
      `Runtime file "${file}" is missing from sw.js SHELL; add it to SHELL so offline open still works`,
    );
  }
});

test("sw.js activate deletes stale caches and claims clients", async () => {
  const harness = loadWorkerHarness();
  harness.store.set("palmyra-rain-pwa-v1", new Map());
  await harness.dispatch("install");
  await harness.dispatch("activate");

  assert.equal(harness.wasClaimCalled(), true);
  assert.equal(harness.store.has("palmyra-rain-pwa-v1"), false, "activate must remove older caches");
});

test("sw.js fetch revalidates with cache: no-cache, falls back offline, and never caches OneDrive or sw.js", async () => {
  let networkOnline = true;
  const harness = loadWorkerHarness({
    fetchImpl: async (req) => {
      if (!networkOnline) throw new TypeError("offline");
      return new Response(`fresh:${req.url}`, { status: 200 });
    },
  });
  await harness.dispatch("install");
  harness.fetchCalls.length = 0;

  const navReq = new harness.FakeRequest(BASE_URL, { method: "GET", mode: "navigate", cache: "default" });
  const navRes = await harness.dispatch("fetch", { request: navReq });
  assert.equal(navRes.status, 200);
  assert.equal(harness.fetchCalls.length, 1);
  assert.notEqual(
    harness.fetchCalls[0],
    navReq,
    "sw.js fetch must build a fresh Request instead of passing event.request directly",
  );
  assert.equal(
    harness.fetchCalls[0].cache,
    "no-cache",
    'sw.js fetch must use cache: "no-cache" so GitHub Pages max-age=600 cannot mix old scripts with new HTML',
  );
  assert.equal(harness.fetchCalls[0].credentials, "same-origin");

  networkOnline = false;
  const offlineRes = await harness.dispatch("fetch", { request: navReq });
  assert.equal(offlineRes.status, 200, "offline navigation must fall back to cached page");

  harness.fetchCalls.length = 0;
  const graphReq = new harness.FakeRequest(
    "https://graph.microsoft.com/v1.0/me/drive/root:/Farming%20Apps/Palmyra%20Rainfall/rain-log.json:/content",
  );
  const graphRes = await harness.dispatch("fetch", { request: graphReq });
  assert.equal(graphRes, undefined, "sw.js must not intercept or cache cross-origin OneDrive requests");
  assert.equal(harness.fetchCalls.length, 0);

  const swReq = new harness.FakeRequest(`${BASE_URL}sw.js`);
  const swRes = await harness.dispatch("fetch", { request: swReq });
  assert.equal(swRes, undefined, "sw.js must not intercept requests for sw.js itself");

  const putReq = new harness.FakeRequest(`${BASE_URL}index.html`, { method: "PUT" });
  const putRes = await harness.dispatch("fetch", { request: putReq });
  assert.equal(putRes, undefined, "sw.js must ignore non-GET requests");
});
