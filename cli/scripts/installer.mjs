#!/usr/bin/env node
/** Build a versioned npm archive from the lockfile, or install it under a dedicated prefix.
 * No registry publication, global installation, shell startup edits or account setup. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const { version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const archive = "starcast-" + version + ".tgz";
const sha256 = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function npm(cwd, ...args) {
  execFileSync("npm", [...args, "--no-audit", "--no-fund"], { cwd, stdio: ["ignore", "ignore", "inherit"] });
}

function pack(directory) {
  const output = path.resolve(directory);
  fs.mkdirSync(output, { recursive: true, mode: 0o700 });
  const target = path.join(output, archive);
  if (fs.existsSync(target) || fs.existsSync(target + ".sha256")) throw new Error("Use an empty output directory.");
  const stage = fs.mkdtempSync(path.join(root, ".starcast-pack-"));
  try {
    for (const name of ["src", "examples", "package.json", "package-lock.json", "README.md", "MARKET.md", "tsconfig.json"]) {
      fs.cpSync(path.join(root, name), path.join(stage, name), { recursive: true });
    }
    npm(stage, "ci", "--ignore-scripts");
    // Publishable npm lock metadata fixes all transitive dependency versions in this archive.
    fs.copyFileSync(path.join(stage, "package-lock.json"), path.join(stage, "npm-shrinkwrap.json"));
    npm(stage, "pack", "--silent", "--pack-destination", output);
    const checksum = sha256(target);
    fs.writeFileSync(target + ".sha256", checksum + "  " + archive + "\n", { flag: "wx" });
    return { file: archive, version, sha256: checksum };
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

const marker = (prefix) => path.join(prefix, ".starcast-install.json");
const binary = (prefix) => path.join(prefix, "node_modules", ".bin", "starcast");

function install(input, checksum, prefix) {
  const file = path.resolve(input);
  if (path.basename(file) !== archive || !fs.lstatSync(file).isFile() || !/^[a-f0-9]{64}$/.test(checksum) ||
      sha256(file) !== checksum) throw new Error("Archive name or SHA-256 does not match. Stop and verify the source.");
  if (fs.existsSync(prefix)) throw new Error("Choose a new directory for this version.");
  fs.mkdirSync(prefix, { mode: 0o700 });
  const stage = path.join(prefix, archive);
  fs.copyFileSync(file, stage, fs.constants.COPYFILE_EXCL);
  try {
    if (sha256(stage) !== checksum) throw new Error("The package changed during verification.");
    npm(prefix, "install", "--prefix", prefix, "--ignore-scripts", "--omit=dev", "--no-save", stage);
    const reported = execFileSync(binary(prefix), ["--version"], { encoding: "utf8" }).trim();
    if (reported !== "starcast " + version) throw new Error("Installed version mismatch.");
    fs.writeFileSync(marker(prefix), JSON.stringify({ version, sha256: checksum }), { flag: "wx", mode: 0o600 });
    process.stdout.write(reported + " installed in the selected prefix under node_modules/.bin\n");
  } finally { fs.rmSync(stage, { force: true }); }
}

// Trust is in the reviewed checkout. Never infer a trusted digest from a
// separately supplied package or a checksum downloaded alongside that package.
function fromSource(prefix) {
  if (fs.existsSync(prefix)) throw new Error("Choose a new directory for this version.");
  const build = fs.mkdtempSync(path.join(root, ".starcast-pack-"));
  try {
    const result = pack(build);
    install(path.join(build, result.file), result.sha256, prefix);
    process.stdout.write("Local build SHA-256 " + result.sha256 + "\n");
  } finally { fs.rmSync(build, { recursive: true, force: true }); }
}

function uninstall(prefix) {
  if (!fs.lstatSync(prefix).isDirectory() || !fs.lstatSync(marker(prefix)).isFile() ||
      JSON.parse(fs.readFileSync(marker(prefix), "utf8")).version !== version) {
    throw new Error("Choose a prefix installed by this version.");
  }
  npm(prefix, "uninstall", "--prefix", prefix, "--ignore-scripts", "--no-save", "starcast");
  if (fs.existsSync(binary(prefix))) throw new Error("Check the remaining installation.");
  fs.unlinkSync(marker(prefix));
  process.stdout.write("Uninstalled Starcast. Wallets, profiles and local history were left in place.\n");
}

try {
  if (process.platform === "win32") throw new Error("Use a POSIX environment for this installer.");
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (!(major === 22 && minor >= 13 || major >= 24)) {
    throw new Error("Use Node 22.x from 22.13.0 onward, or Node 24 or later.");
  }
  try { createRequire(import.meta.url)("node:sqlite"); }
  catch { throw new Error("Enable node:sqlite before running the installer."); }
  const [command, ...args] = process.argv.slice(2);
  if (command === "pack" && args.length === 1) process.stdout.write(JSON.stringify(pack(args[0])) + "\n");
  else if (command === "from-source" && args.length === 1) fromSource(path.resolve(args[0]));
  else if (command === "install" && args.length === 3) install(args[0], args[1], path.resolve(args[2]));
  else if (command === "uninstall" && args.length === 1) uninstall(path.resolve(args[0]));
  else throw new Error("Use from-source <new-prefix>, pack <directory>, install <archive> <trusted-sha256> <new-prefix>, or uninstall <prefix>.");
} catch (error) {
  process.stderr.write(error instanceof Error && !("code" in error) && !("status" in error)
    ? error.message + "\n" : "Could not complete the package operation. Check npm, disk space and file permissions.\n");
  process.exitCode = 1;
}
