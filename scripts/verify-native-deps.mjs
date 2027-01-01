import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const WRAPPERS = ["fff-bun", "fff-node"];
const REGISTRY = "https://registry.npmjs.org/";
const PLATFORM_PREFIX = "@ff-labs/fff-bin-";

export function platformPackageNames(root = process.cwd()) {
  const names = readdirSync(join(root, "packages"))
    .filter((entry) => entry.startsWith("fff-bin-"))
    .map((entry) => {
      const pkg = JSON.parse(readFileSync(join(root, "packages", entry, "package.json"), "utf8"));
      if (!/^fff-bin-[a-z0-9-]+$/.test(entry) || pkg.name !== "@ff-labs/" + entry) {
        throw new Error("invalid upstream platform manifest: " + entry);
      }
      return pkg.name;
    })
    .sort();
  if (names.length === 0) throw new Error("no @ff-labs platform packages found");
  return names;
}

export async function verifyNativeDependencies(version, root = process.cwd(), fetchFn = fetch) {
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error("invalid exact npm release version");
  }
  const names = platformPackageNames(root);
  // Check BOTH final wrapper manifests before making any registry request.
  for (const wrapper of WRAPPERS) {
    const pkg = JSON.parse(readFileSync(join(root, "packages", wrapper, "package.json"), "utf8"));
    if (pkg.name !== "@groeponline/" + wrapper || pkg.version !== version) {
      throw new Error("wrapper identity/version mismatch: " + wrapper);
    }
    const dependencies = pkg.optionalDependencies || {};
    const nativeNames = Object.keys(dependencies).filter((name) => name.startsWith(PLATFORM_PREFIX)).sort();
    if (JSON.stringify(nativeNames) !== JSON.stringify(names)) {
      throw new Error("wrapper native platform set mismatch: " + wrapper);
    }
    for (const name of names) {
      if (dependencies[name] !== version) {
        throw new Error("wrapper native version mismatch: " + wrapper + " " + name);
      }
    }
  }

  // Exact public metadata, not dist-tags, ranges, or authenticated npm config.
  // All requests are bounded and any ambiguity prevents every wrapper publish.
  for (const name of names) {
    const url = new URL(encodeURIComponent(name) + "/" + encodeURIComponent(version), REGISTRY);
    const identity = name + "@" + version;
    let metadata;
    try {
      const response = await fetchFn(url, {
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error("HTTP " + response.status);
      metadata = await response.json();
    } catch (error) {
      // Do not log request headers, response bodies, or credentials.
      const reason = /^HTTP \d{3}$/.test(error?.message) ? error.message : "unavailable or invalid metadata";
      throw new Error("native package " + identity + ": " + reason);
    }
    if (metadata?.name !== name || metadata?.version !== version) {
      throw new Error("native package exact identity mismatch: " + identity);
    }
  }
  return names.length;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const count = await verifyNativeDependencies(process.argv[2]);
    console.log("Verified " + count + " exact upstream native packages for both wrappers.");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
