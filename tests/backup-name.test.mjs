import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = process.env.BACKUP_TEST_ROOT
  ? path.resolve(process.env.BACKUP_TEST_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function load(relPath) {
  return import(pathToFileURL(path.join(ROOT, relPath)).href);
}

function source(relPath) {
  return readFileSync(path.join(ROOT, relPath), "utf8");
}

function logBody(days) {
  return {
    app: "palmyra-rainfall",
    version: 1,
    station: "Vryburg Palmyra",
    updatedAt: "2026-11-10T08:00:00+02:00",
    days,
  };
}

test("backup filenames are built by one path-guard helper", async () => {
  const guard = source("js/path-guard.mjs");
  const graph = source("js/graph.mjs");
  const sync = source("js/sync.mjs");

  assert.match(guard, /export const BACKUP_NAME_RE/);
  assert.match(guard, /export function backupNameForTimestamp/);
  assert.doesNotMatch(
    graph,
    /function backupName\b/,
    "js/graph.mjs must not keep a second backup-name helper; use backupNameForTimestamp from path-guard.mjs",
  );
  assert.doesNotMatch(
    graph,
    /rain-log-\[/,
    "js/graph.mjs must use BACKUP_NAME_RE instead of a copied backup-name pattern",
  );
  assert.doesNotMatch(
    sync,
    /function stampName\b|rain-log-\$\{/,
    "js/sync.mjs must not build backup filenames itself; call backupNameForTimestamp",
  );
  assert.doesNotMatch(
    sync,
    /\/\^rain-log-\//,
    "js/sync.mjs must prune with BACKUP_NAME_RE, not the wider /^rain-log-/ filter",
  );

  const { BACKUP_NAME_RE, PathRefused, backupNameForTimestamp } = await load("js/path-guard.mjs");
  const name = backupNameForTimestamp("2026-11-10T08:00:00+02:00");
  assert.equal(name, "rain-log-20261110T080000+0200.json");
  assert.match(name, BACKUP_NAME_RE);
  assert.throws(() => backupNameForTimestamp("not a timestamp"), PathRefused);
});

function driveWithBackups(names, { failDelete = false } = {}) {
  const backups = names.slice();
  const deleted = [];
  const drive = {
    etag: 'W/"1"',
    days: {},
    deleted,
    async getLog() {
      const body = logBody(drive.days);
      return { ok: true, status: 200, etag: drive.etag, body, raw: `${JSON.stringify(body)}\n` };
    },
    async putLog(next) {
      drive.days = { ...next.days };
      drive.etag = 'W/"3"';
      return { ok: true, status: 200, etag: drive.etag, body: next };
    },
    async putBackup(name) {
      backups.push(name);
      return { ok: true, status: 200 };
    },
    async listBackups() {
      return backups.slice();
    },
    async deleteBackup(name) {
      if (failDelete) throw new Error("could not delete the spare copy");
      deleted.push(name);
      const at = backups.indexOf(name);
      if (at >= 0) backups.splice(at, 1);
      return true;
    },
    async getBook() {
      return null;
    },
  };
  return drive;
}

test("pruning keeps real backups when the folder also lists other rain-log names", async () => {
  const { createSync } = await load("js/sync.mjs");
  const { memoryStore } = await load("js/store.mjs");
  const kept = [];
  for (let n = 1; n <= 29; n += 1) {
    kept.push(`rain-log-202001${String(n).padStart(2, "0")}T000000+0200.json`);
  }
  const oldest = kept[0];
  const drive = driveWithBackups([...kept, "rain-log-not-a-backup"]);
  const sync = createSync({
    drive,
    store: memoryStore(),
    now: () => "2026-11-10T08:00:00+02:00",
    online: () => true,
  });
  await sync.init();
  const saved = await sync.saveText("2026-11-10", "3", "");
  assert.equal(saved.pending.length, 0);
  assert.equal(drive.days["2026-11-10"].mm, 3);
  assert.equal(
    drive.deleted.includes(oldest),
    false,
    "A name that is not a backup file must not count toward the 30 copies, or the oldest real backup is deleted",
  );
  assert.equal(drive.deleted.includes("rain-log-not-a-backup"), false);
});

test("a failed backup delete still leaves the reading saved", async () => {
  const { createSync } = await load("js/sync.mjs");
  const { memoryStore } = await load("js/store.mjs");
  const names = [];
  for (let n = 1; n <= 31; n += 1) names.push(`rain-log-202001${String(n).padStart(2, "0")}T000000+0200.json`);
  const drive = driveWithBackups(names, { failDelete: true });
  const sync = createSync({
    drive,
    store: memoryStore(),
    now: () => "2026-11-10T08:00:00+02:00",
    online: () => true,
  });
  await sync.init();
  const saved = await sync.saveText("2026-11-10", "3", "");
  assert.equal(saved.ok, true);
  assert.equal(saved.pending.length, 0);
  assert.equal(drive.days["2026-11-10"].mm, 3);
  assert.equal(saved.warning, "");
});
