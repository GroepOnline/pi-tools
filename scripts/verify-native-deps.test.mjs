import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { platformPackageNames, verifyNativeDependencies } from "./verify-native-deps.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const version = "0.10.8";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-native-release-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = readdirSync(join(repo, "packages")).filter((entry) => entry.startsWith("fff-bin-"));
  for (const dir of [...paths, "fff-bun", "fff-node"]) {
    mkdirSync(join(root, "packages", dir), { recursive: true });
    writeFileSync(join(root, "packages", dir, "package.json"),
      readFileSync(join(repo, "packages", dir, "package.json")));
  }
  for (const wrapper of ["fff-bun", "fff-node"]) {
    const run = spawnSync(process.execPath, [join(repo, "scripts/set-npm-version.mjs"),
      "packages/" + wrapper, version], { cwd: root, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
  }
  return root;
}

function mutate(root, dir, change) {
  const file = join(root, "packages", dir, "package.json");
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  change(pkg);
  writeFileSync(file, JSON.stringify(pkg));
}

function registry(calls, fault = () => undefined) {
  return async (url, options) => {
    assert.equal(url.origin, "https://registry.npmjs.org");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.accept, "application/json");
    assert.ok(options.signal instanceof AbortSignal);
    const [name, candidate] = url.pathname.slice(1).split("/").map(decodeURIComponent);
    assert.ok(name.startsWith("@ff-labs/fff-bin-"));
    assert.equal(candidate, version);
    calls.push(name);
    const result = fault(name);
    if (result instanceof Error) throw result;
    return result || { ok: true, async json() { return { name, version: candidate }; } };
  };
}

test("all exact published versions allow both generated wrappers", async (t) => {
  const root = fixture(t);
  const calls = [];
  const count = await verifyNativeDependencies(version, root, registry(calls));
  const names = platformPackageNames(root);
  assert.equal(count, names.length);
  assert.deepEqual(calls, names);
  assert.ok(names.includes("@ff-labs/fff-bin-linux-x64-gnu"));
});

for (const status of [404, 401, 403, 429, 500]) {
  test("HTTP " + status + " refuses publication without version fallback", async (t) => {
    const root = fixture(t);
    const calls = [];
    await assert.rejects(verifyNativeDependencies(version, root, registry(calls, (name) =>
      name === "@ff-labs/fff-bin-linux-x64-gnu" ? { ok: false, status } : undefined)),
      new RegExp("native package @ff-labs/fff-bin-linux-x64-gnu@0.10.8: HTTP " + status));
    assert.equal(calls.at(-1), "@ff-labs/fff-bin-linux-x64-gnu");
  });
}

for (const [label, fault, message] of [
  ["wrong version", (name) => ({ ok: true, async json() { return { name, version: "0.10.6" }; } }), /exact identity mismatch/],
  ["wrong package", () => ({ ok: true, async json() { return { name: "@other/bin", version }; } }), /exact identity mismatch/],
  ["malformed JSON", () => ({ ok: true, async json() { throw new Error("private response"); } }), /unavailable or invalid metadata/],
  ["transport error", () => new Error("private headers"), /unavailable or invalid metadata/],
  ["timeout", () => new DOMException("timeout", "TimeoutError"), /unavailable or invalid metadata/],
]) {
  test(label + " fails closed", async (t) => {
    const root = fixture(t);
    const calls = [];
    await assert.rejects(verifyNativeDependencies(version, root, registry(calls, fault)), message);
    assert.equal(calls.length, 1);
  });
}

for (const [label, change, message] of [
  ["wrong wrapper version", (pkg) => { pkg.version = "0.10.6"; }, /identity\/version mismatch/],
  ["missing platform", (pkg) => { delete pkg.optionalDependencies["@ff-labs/fff-bin-linux-x64-gnu"]; }, /platform set mismatch/],
  ["wrong platform version", (pkg) => { pkg.optionalDependencies["@ff-labs/fff-bin-linux-x64-gnu"] = "^0.10.6"; }, /native version mismatch/],
  ["unexpected platform", (pkg) => { pkg.optionalDependencies["@ff-labs/fff-bin-other"] = version; }, /platform set mismatch/],
]) {
  test(label + " in second wrapper blocks all registry requests", async (t) => {
    const root = fixture(t);
    mutate(root, "fff-node", change);
    const calls = [];
    await assert.rejects(verifyNativeDependencies(version, root, registry(calls)), message);
    assert.equal(calls.length, 0);
  });
}

test("invalid upstream scope and empty platform discovery fail before network", async (t) => {
  const root = fixture(t);
  const calls = [];
  mutate(root, "fff-bin-linux-x64-gnu", (pkg) => { pkg.name = "@groeponline/fff-bin-linux-x64-gnu"; });
  await assert.rejects(verifyNativeDependencies(version, root, registry(calls)), /invalid upstream platform manifest/);
  for (const dir of readdirSync(join(root, "packages")).filter((dir) => dir.startsWith("fff-bin-"))) {
    rmSync(join(root, "packages", dir), { recursive: true });
  }
  await assert.rejects(verifyNativeDependencies(version, root, registry(calls)), /no @ff-labs platform packages/);
  assert.equal(calls.length, 0);
});

test("exact dependency preflight runs before any wrapper publish", () => {
  const workflow = readFileSync(join(repo, ".github/workflows/release.yaml"), "utf8");
  const gate = workflow.indexOf("node scripts/verify-native-deps.mjs");
  assert.ok(gate > 0);
  assert.ok(gate < workflow.indexOf("npm publish --tag", workflow.indexOf("  npm-publish:")));
  for (const wrapper of ["fff-bun", "fff-node"]) {
    const generator = "make set-npm-version PKG=packages/" + wrapper;
    assert.equal(workflow.split(generator).length, 2);
    assert.ok(workflow.indexOf(generator) < gate);
  }
});


test("PR and main CI cover release preflight changes before package installation", () => {
  const workflow = readFileSync(join(repo, ".github/workflows/oxc.yml"), "utf8");
  for (const path of [
    "scripts/set-npm-version.mjs",
    "scripts/verify-native-deps.mjs",
    "scripts/verify-native-deps.test.mjs",
    ".github/workflows/release.yaml",
  ]) {
    assert.equal(workflow.split("      - " + path + "\n").length, 3);
  }
  const offline = workflow.indexOf("node --test ../scripts/verify-native-deps.test.mjs");
  const install = workflow.indexOf("bun install --frozen-lockfile");
  assert.ok(offline > 0 && offline < install);
});
