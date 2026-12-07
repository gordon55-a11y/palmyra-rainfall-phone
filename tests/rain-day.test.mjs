import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = process.env.RAIN_DAY_TEST_ROOT
  ? path.resolve(process.env.RAIN_DAY_TEST_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function load(relPath) {
  return import(pathToFileURL(path.join(ROOT, relPath)).href);
}

function source(relPath) {
  return readFileSync(path.join(ROOT, relPath), "utf8");
}

test("the month list asks for rain days and does not list every logged day", () => {
  const app = source("js/app.mjs");
  assert.match(
    app,
    /rainDaysInMonth\(days,\s*monthKey\)/,
    "js/app.mjs must build Logged this month with rainDaysInMonth, which keeps dry days out of the list",
  );
  assert.doesNotMatch(
    app,
    /startsWith\(monthKey\)/,
    "js/app.mjs must not filter the month list with startsWith(monthKey); that lists dry days too",
  );
});

test("rain days stay in the month list and dry days stay only in the file", async () => {
  const { rainDaysInMonth } = await load("js/merge.mjs");
  const days = {
    "2026-11-01": { mm: 0, savedAt: "2026-11-01T08:00:00+02:00" },
    "2026-11-03": { mm: 8, savedAt: "2026-11-03T08:00:00+02:00" },
    "2026-11-08": { mm: 12.5, savedAt: "2026-11-08T08:00:00+02:00" },
    "2026-10-22": { mm: 9.5, savedAt: "2026-10-22T08:00:00+02:00" },
  };
  assert.deepEqual(rainDaysInMonth(days, "2026-11"), ["2026-11-03", "2026-11-08"]);
  assert.equal(days["2026-11-01"].mm, 0);
});

test("a later reading replaces the earlier one and the two are not added", async () => {
  const { mergeDays } = await load("js/merge.mjs");
  const earlier = { mm: 5, savedAt: "2026-11-01T08:00:00+02:00" };
  const later = { mm: 9, savedAt: "2026-11-01T20:00:00+02:00" };
  const replaced = mergeDays({ "2026-11-01": earlier }, { "2026-11-01": later });
  assert.equal(replaced["2026-11-01"].mm, 9);
  assert.notEqual(replaced["2026-11-01"].mm, 14);
  const kept = mergeDays({ "2026-11-01": later }, { "2026-11-01": earlier });
  assert.equal(kept["2026-11-01"].mm, 9);
});

test("a blank is not a reading and zero is a dry day", async () => {
  const { readingFromText } = await load("js/merge.mjs");
  const blank = readingFromText("   ");
  assert.equal(blank.ok, false);
  const dry = readingFromText("", { dry: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.mm, 0);
  const comma = readingFromText("12,5");
  assert.equal(comma.ok, true);
  assert.equal(comma.mm, 12.5);
});
