import { test } from "node:test";
import assert from "node:assert/strict";
import { shortcodes, TOKEN } from "../src/shortcode.js";

const names = (s) => [...shortcodes(s)].map((m) => m[1]);

test("times, ranges and timestamps are not shortcodes", () => {
  for (const s of [
    "10:18 Chapter 3", "12:30-7:00", "48:55 Principle 10", "1:46:49 intro", "at 10:07:00",
    "(10:00-11:00)", "5:30-7:00 am", "2025-08-20T23:46:00", "HH:mm:ss", "bottom:concentric:at",
    "3:0:X:1", "https://x.com:docker:", ":30:", ":00-11:",
  ]) assert.deepEqual(names(s), [], s);
});

test("valid uses still match", () => {
  assert.deepEqual(names(":docker:"), ["docker"]);
  assert.deepEqual(names(":google: Pixel"), ["google"]);
  assert.deepEqual(names("I use :android: and :linux:, also"), ["android", "linux"]);
  assert.deepEqual(names("#:vinted: heading"), ["vinted"]);
  assert.deepEqual(names("**:android:**"), ["android"]);
  assert.deepEqual(names(":arch:+hyperland"), ["arch"]);
  assert.deepEqual(names("(:white_check_mark:)"), ["white_check_mark"]);
  assert.deepEqual(names(":microsoft-azure: :8ball: :1st_place_medal:"), ["microsoft-azure", "8ball", "1st_place_medal"]);
});

test("index points at the opening colon", () => {
  const [m] = shortcodes("x :tada: y");
  assert.equal(m.index, 2);
  assert.equal(m[0], ":tada:");
});

test("TOKEN agrees with the matcher", () => {
  for (const n of ["docker", "8ball", "git-branch"]) assert.ok(TOKEN.test(n), n);
  for (const n of ["100", "30-7", "x", "a-"]) assert.ok(!TOKEN.test(n), n);
});
