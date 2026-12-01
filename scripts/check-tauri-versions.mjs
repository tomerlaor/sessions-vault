#!/usr/bin/env node
// Fails the build if npm @tauri-apps/* packages and Rust tauri-* crates
// drift apart in major.minor — that combination breaks `tauri build`.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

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

function parseNpmLock(json) {
  const versions = new Map();
  for (const [path, info] of Object.entries(json.packages ?? {})) {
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

const cargoLockPath = join(repoRoot, "src-tauri", "Cargo.lock");
const npmLockPath = join(repoRoot, "package-lock.json");

const rustVersions = parseCargoLock(readFileSync(cargoLockPath, "utf8"));
const npmVersions = parseNpmLock(JSON.parse(readFileSync(npmLockPath, "utf8")));

const mismatches = [];

function check(rustName, npmName) {
  const rust = rustVersions.get(rustName);
  const npm = npmVersions.get(npmName);
  if (!rust || !npm) return;
  if (!anyMatch(rust, npm)) {
    mismatches.push(
      `${rustName}@${[...rust].join(",")} (Rust) vs ${npmName}@${[...npm].join(",")} (npm)`,
    );
  }
}

check("tauri", "@tauri-apps/api");

for (const rustName of rustVersions.keys()) {
  const pluginMatch = rustName.match(/^tauri-plugin-(.+)$/);
  if (!pluginMatch) continue;
  check(rustName, `@tauri-apps/plugin-${pluginMatch[1]}`);
}

if (mismatches.length > 0) {
  console.error("Tauri npm/crate version mismatch (major.minor must match):\n");
  for (const mismatch of mismatches) console.error(`  - ${mismatch}`);
  console.error(
    "\nUpdate the npm package(s) or the Rust crate(s) so their major.minor versions align.",
  );
  process.exit(1);
}

console.log("Tauri npm/crate versions are aligned.");
