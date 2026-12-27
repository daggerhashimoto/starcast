/**
 * Fails if a built app contains what must not leave this computer, or what belongs to test builds only.
 *
 *   node scripts/check-release.mjs <Starcast.app>
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** Folders of users on any system, and the parts that `cfg(debug_assertions)` and `drive` keep out. */
const FORBIDDEN = [
  ["a folder of a user", /\/Users\/(?!Shared\/)[^/\0 ]{1,64}\/|\/home\/[^/\0 ]{1,64}\/|[A-Z]:\\Users\\/],
  ["the key file of test builds", /starcast-test-build-key/],
  ["a stand-in of test builds", /stand-in: /],
  ["the test driver", /STARCAST_DRIVE|driveComplaints/],
];

/** What is wrong with these bytes, each with the text around it. */
export function findings(bytes, home = homedir(), user = userInfo().username) {
  const text = bytes.toString("latin1");
  const found = [];
  const note = (what, at) => found.push(`${what}: ${JSON.stringify(text.slice(at, at + 90).replace(/[^\x20-\x7e][^]*/, ""))}`);
  for (const [what, pattern] of FORBIDDEN) {
    const match = pattern.exec(text);
    if (match) note(what, match.index);
  }
  for (const [what, name] of [["this home folder", home], ["the name of this user", user]]) {
    const at = name.length > 3 ? text.indexOf(name) : -1;
    if (at >= 0) note(what, at);
  }
  return found;
}

function* files(path) {
  if (!statSync(path).isDirectory()) return yield path;
  for (const name of readdirSync(path)) yield* files(join(path, name));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const app = process.argv[2];
  if (!app) throw new Error("Which app?");
  let count = 0;
  for (const file of files(app)) {
    for (const finding of findings(readFileSync(file))) {
      console.error(`${file.slice(app.length + 1)}: ${finding}`);
      count++;
    }
  }
  if (count > 0) {
    console.error(`${app} must not be given to anyone`);
    process.exit(1);
  }
  console.log(`${app} says nothing about this computer`);
}
