import assert from "node:assert/strict";
import { test } from "node:test";
import { findings } from "../scripts/check-release.mjs";

const look = (text) => findings(Buffer.from(`\0\xff${text}\0`, "latin1"), "/data/someone", "someone");

test("finds what must not be in a release", () => {
  for (const [text, what] of [
    ["/Users/ann/.cargo/registry/src/a.rs", "a folder of a user"],
    ["/home/bob/target/x", "a folder of a user"],
    ["C:\\Users\\ann\\x", "a folder of a user"],
    ["/data/someone/x", "this home folder"],
    ["starcast-test-build-key", "the key file of test builds"],
    ["STARCAST_DRIVE", "the test driver"],
    ["stand-in: ", "a stand-in of test builds"],
  ]) {
    assert.ok(look(text).some((line) => line.startsWith(`${what}: `)), `${text}: ${look(text)}`);
  }
});

test("lets the rest through", () => {
  assert.deepEqual(look("/cargo/registry/src/a.rs /rustc/abc/library/core/src/x.rs /Users/Shared /home"), []);
});
