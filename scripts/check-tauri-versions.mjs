#!/usr/bin/env node
// Fails the build if npm @tauri-apps/* packages and Rust tauri-* crates
// drift apart in major.minor — that combination breaks `tauri build`.
// Also fails if either side is missing a package/crate the other depends on,
// since that's a hole `tauri build` won't always catch early.
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

function majorMinor(version) {
  const match = version.match(/^(\d+)\.(\d+)/);
  if (!match) throw new Error(`Unparseable version: ${version}`);
  return `${match[1]}.${match[2]}`;
}

function parseCargoLock(text) {
  const versions = new Map();
  for (const block of text.split(/\n(?=\[\[package\]\])/)) {
    const nameMatch = block.match(/^\[\[package\]\]\s*\nname = "([^"]+)"/m);
    const versionMatch = block.match(/\nversion = "([^"]+)"/);
    if (!nameMatch || !versionMatch) continue;
    const name = nameMatch[1];
    if (!versions.has(name)) versions.set(name, new Set());
    versions.get(name).add(versionMatch[1]);
  }
  return versions;
}

function getPackagesMap(npmLockJson) {
  const packages = npmLockJson?.packages;
  if (!packages || typeof packages !== "object" || Array.isArray(packages)) {
    return null;
  }
  return packages;
}

function parseNpmLock(packages) {
  const versions = new Map();
  for (const [path, info] of Object.entries(packages)) {
    const match = path.match(/node_modules\/(@tauri-apps\/[^/]+)$/);
    if (!match || !info?.version) continue;
    const name = match[1];
    if (!versions.has(name)) versions.set(name, new Set());
    versions.get(name).add(info.version);
  }
  return versions;
}

function anyMatch(rustVersions, npmVersions) {
  for (const rust of rustVersions) {
    for (const npm of npmVersions) {
      if (majorMinor(rust) === majorMinor(npm)) return true;
    }
  }
  return false;
}

// Returns { errors: string[] }. Empty errors means the npm and Rust Tauri
// dependencies are present and aligned.
export function checkTauriVersions({ cargoLockPath, npmLockPath }) {
  const errors = [];

  const rustVersions = parseCargoLock(readFileSync(cargoLockPath, "utf8"));
  const npmLockJson = JSON.parse(readFileSync(npmLockPath, "utf8"));

  const packages = getPackagesMap(npmLockJson);
  if (!packages) {
    errors.push(
      `${npmLockPath} has no usable "packages" map — cannot verify Tauri npm/crate alignment.`,
    );
    return { errors };
  }

  const npmVersions = parseNpmLock(packages);
  if (npmVersions.size === 0) {
    errors.push(
      `${npmLockPath} "packages" map has no @tauri-apps/* entries — cannot verify Tauri npm/crate alignment.`,
    );
    return { errors };
  }

  function check(rustName, npmName) {
    const rust = rustVersions.get(rustName);
    const npm = npmVersions.get(npmName);
    if (!rust)
      errors.push(
        `Rust crate "${rustName}" was not found in ${cargoLockPath}.`,
      );
    if (!npm)
      errors.push(`npm package "${npmName}" was not found in ${npmLockPath}.`);
    if (!rust || !npm) return;
    if (!anyMatch(rust, npm)) {
      errors.push(
        `${rustName}@${[...rust].join(",")} (Rust) vs ${npmName}@${[...npm].join(",")} (npm) — major.minor mismatch`,
      );
    }
  }

  check("tauri", "@tauri-apps/api");

  for (const npmName of npmVersions.keys()) {
    const pluginMatch = npmName.match(/^@tauri-apps\/plugin-(.+)$/);
    if (!pluginMatch) continue;
    check(`tauri-plugin-${pluginMatch[1]}`, npmName);
  }

  return { errors };
}

function main() {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const cargoLockPath = join(repoRoot, "src-tauri", "Cargo.lock");
  const npmLockPath = join(repoRoot, "package-lock.json");

  const { errors } = checkTauriVersions({ cargoLockPath, npmLockPath });

  if (errors.length > 0) {
    console.error("Tauri npm/crate version check failed:\n");
    for (const error of errors) console.error(`  - ${error}`);
    console.error(
      "\nInstall/align the missing package(s)/crate(s), or update versions so npm and Rust Tauri dependencies match (major.minor).",
    );
    process.exit(1);
  }

  console.log("Tauri npm/crate versions are aligned.");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main();
}
