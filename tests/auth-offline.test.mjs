import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = process.env.AUTH_TEST_ROOT
  ? path.resolve(process.env.AUTH_TEST_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function loadModule(relPath) {
  return import(pathToFileURL(path.join(ROOT, relPath)).href);
}

function fakeMsal(cache) {
  let ssoCalls = 0;
  let lastConfig = null;

  class PublicClientApplication {
    constructor(config) {
      lastConfig = config;
    }
    async initialize() {}
    async handleRedirectPromise() {
      return cache.redirect || null;
    }
    getAllAccounts() {
      return cache.accounts.slice();
    }
    getActiveAccount() {
      return cache.active;
    }
    setActiveAccount(account) {
      cache.active = account;
      if (!cache.accounts.some((item) => item.homeAccountId === account.homeAccountId)) {
        cache.accounts.push(account);
      }
    }
    async acquireTokenSilent(request) {
      cache.silent.push(request);
      if (cache.fail === "interaction") {
        const error = new Error("interaction_required");
        error.errorCode = "interaction_required";
        throw error;
      }
      if (cache.fail === "network") {
        const error = new Error("network");
        error.errorCode = "network";
        throw error;
      }
      return { accessToken: "token-from-refresh", account: request.account };
    }
    async loginRedirect() {
      cache.redirects += 1;
    }
    async ssoSilent() {
      ssoCalls += 1;
      throw new Error("ssoSilent hidden frame is blocked on iOS and must not be called");
    }
  }

  return {
    PublicClientApplication,
    ssoCount: () => ssoCalls,
    config: () => lastConfig,
  };
}

test("Microsoft auth config uses /common authority, omits offline_access, and exports no secrets", async () => {
  const config = await loadModule("js/config.mjs");

  assert.equal(
    config.MICROSOFT_AUTHORITY,
    "https://login.microsoftonline.com/common",
    'MICROSOFT_AUTHORITY must use "/common" (not "/consumers") so sign-in persists across opens',
  );
  assert.match(
    config.MICROSOFT_CLIENT_ID,
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    "MICROSOFT_CLIENT_ID must be a public application UUID",
  );
  assert.deepEqual(
    config.MICROSOFT_SCOPES,
    ["User.Read", "Files.ReadWrite"],
    "MICROSOFT_SCOPES must request only User.Read and Files.ReadWrite; MSAL adds offline_access itself",
  );
  assert.equal(
    config.MICROSOFT_SCOPES.includes("offline_access"),
    false,
    "Do not list offline_access in MICROSOFT_SCOPES; MSAL adds it automatically",
  );

  for (const exportName of Object.keys(config)) {
    assert.doesNotMatch(
      exportName,
      /secret|password|private|key/i,
      `js/config.mjs must not export secrets (found "${exportName}")`,
    );
  }
});

test("createAuth persists tokens in localStorage, never calls ssoSilent, and separates offline/transient/auth failures", async () => {
  const { createAuth } = await loadModule("js/auth.mjs");
  const { MICROSOFT_SCOPES } = await loadModule("js/config.mjs");
  const redirect = "https://gordon55-a11y.github.io/palmyra-rainfall-phone/";

  const cache = {
    accounts: [],
    active: null,
    silent: [],
    redirects: 0,
    redirect: { account: { homeAccountId: "owner.home", username: "owner@example.com" } },
    fail: "",
  };
  const msal = fakeMsal(cache);

  const first = await createAuth({ msal, online: () => true, redirect });
  assert.equal(typeof first.renew, "function", "createAuth must expose renew() returning explicit renewal status");
  assert.equal(msal.config()?.cache?.cacheLocation, "localStorage", 'MSAL cacheLocation must be "localStorage"');
  assert.equal(
    msal.config()?.cache?.temporaryCacheLocation,
    "localStorage",
    'MSAL temporaryCacheLocation must be "localStorage" so iOS redirect state survives reloads',
  );

  cache.redirect = null;
  const second = await createAuth({ msal, online: () => true, redirect });
  assert.equal(second.account?.homeAccountId, "owner.home", "active account must persist across reload");

  const ready = await second.renew();
  assert.equal(ready.status, "ready");
  assert.equal(ready.token, "token-from-refresh");
  assert.equal(cache.silent.length, 1);
  assert.equal(cache.silent[0].forceRefresh, false);
  assert.deepEqual(cache.silent[0].scopes, MICROSOFT_SCOPES);

  cache.silent = [];
  const offlineAuth = await createAuth({ msal, online: () => false, redirect });
  const offlineResult = await offlineAuth.renew();
  assert.equal(offlineResult.status, "offline");
  assert.equal(offlineResult.token, null);
  assert.equal(cache.silent.length, 0, "offline renew() must not contact MSAL");

  cache.fail = "interaction";
  const interactionAuth = await createAuth({ msal, online: () => true, redirect });
  assert.equal((await interactionAuth.renew()).status, "renewal-failed");

  cache.fail = "network";
  const transientAuth = await createAuth({ msal, online: () => true, redirect });
  assert.equal((await transientAuth.renew()).status, "transient");

  assert.equal(msal.ssoCount(), 0, "ssoSilent must never be called");
});

test("createGraphDrive treats a null token as a transient reach error, not SignInNeededError", async () => {
  const { createGraphDrive, SignInNeededError } = await loadModule("js/graph.mjs");
  const fakeFetch = async () => {
    throw new Error("fetch must not be called without a token");
  };

  const transientDrive = createGraphDrive({ fetch: fakeFetch, getToken: async () => null });
  await assert.rejects(
    () => transientDrive.getLog(),
    (error) => {
      assert.notEqual(
        error?.name,
        "SignInNeededError",
        "createGraphDrive must throw ReachError (not SignInNeededError) when getToken() returns null",
      );
      assert.equal(error?.name, "ReachError");
      return true;
    },
  );

  const authDrive = createGraphDrive({
    fetch: fakeFetch,
    getToken: async () => { throw new SignInNeededError(); },
  });
  await assert.rejects(() => authDrive.getLog(), { name: "SignInNeededError" });
});

test("cached figures open offline without prompting sign-in or calling OneDrive", async () => {
  const { createSync } = await loadModule("js/sync.mjs");
  const { memoryStore } = await loadModule("js/store.mjs");

  let driveCalls = 0;
  const drive = {
    async getLog() { driveCalls += 1; throw new Error("network unavailable"); },
    async getBook() { driveCalls += 1; throw new Error("network unavailable"); },
  };
  const store = memoryStore({
    cached: true,
    etag: 'W/"1"',
    needsSignIn: true,
    warning: "stale error",
    book: {
      station: { farmFilled: [] },
      months: [["2026-07", 0, ""], ["2026-11", 12, ""]],
      rain: [["2026-11-03", 12]],
    },
    pending: [],
    log: {
      app: "palmyra-rainfall",
      version: 1,
      station: "Vryburg Palmyra",
      updatedAt: "2026-11-10T08:00:00+02:00",
      days: {
        "2026-11-03": { mm: 12, note: "", source: "phone", savedAt: "2026-11-10T08:00:00+02:00" },
      },
    },
  });

  const sync = createSync({
    drive,
    store,
    now: () => "2026-11-10T08:00:00+02:00",
    online: () => false,
  });

  assert.equal(typeof sync.load, "function", "createSync must expose load() to open cached figures before auth");
  const opened = await sync.load();
  assert.equal(driveCalls, 0, "load() must not hit OneDrive");
  assert.equal(opened.offline, true);
  assert.equal(opened.cached, true);
  assert.equal(opened.warning, "", "load() must not carry stale warnings across reloads");
  assert.equal(opened.needsSignIn, false, "offline open must never prompt Sign in");
  assert.equal(opened.log.days["2026-11-03"].mm, 12);
  assert.equal(sync.noteSignedOut().needsSignIn, false, "noteSignedOut() must stay silent while offline");
});

test("app.mjs paints cached figures from sync.load() before initializing MSAL auth", () => {
  const source = readFileSync(path.join(ROOT, "js/app.mjs"), "utf8");
  const bootStart = source.indexOf("async function boot()");
  assert.notEqual(bootStart, -1, "js/app.mjs must define boot()");
  const bootBody = source.slice(bootStart);

  const loadPos = bootBody.indexOf("await sync.load()");
  const authPos = bootBody.indexOf("await createAuth(");
  assert.notEqual(loadPos, -1, "boot() must call await sync.load() to show cached figures immediately");
  assert.notEqual(authPos, -1, "boot() must initialize auth with createAuth()");
  assert.ok(
    loadPos < authPos,
    "boot() must load and paint cached figures BEFORE awaiting createAuth() so offline open never blocks on MSAL",
  );
});
