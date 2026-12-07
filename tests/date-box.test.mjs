import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = process.env.DATE_BOX_TEST_ROOT
  ? path.resolve(process.env.DATE_BOX_TEST_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function lastRule(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const found = [...css.matchAll(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`, "g"))];
  assert.ok(found.length, `css/app.css is missing a "${selector}" rule`);
  return found[found.length - 1][1];
}

function decl(body, property, value) {
  assert.match(
    body,
    new RegExp(`${property}\\s*:\\s*${value}\\s*;`),
    `The date box needs ${property}: ${value} or iPhone Safari draws it wider than the screen`,
  );
}

test("the date field stays inside the screen on iPhone Safari", () => {
  const css = readFileSync(path.join(ROOT, "css/app.css"), "utf8");
  const html = readFileSync(path.join(ROOT, "index.html"), "utf8");
  const date = lastRule(css, 'input[type="date"]');
  decl(date, "box-sizing", "border-box");
  decl(date, "width", "100%");
  decl(date, "max-width", "100%");
  decl(date, "min-width", "0");
  decl(date, "-webkit-appearance", "none");
  decl(date, "(?<!-webkit-)appearance", "none");
  const page = lastRule(css, "html, body");
  decl(page, "max-width", "100%");
  decl(page, "overflow-x", "hidden");
  assert.match(
    html,
    /id="rain-date"[^>]*type="date"/,
    'The date field must stay type="date" so the date-box width rules apply to it',
  );
});
