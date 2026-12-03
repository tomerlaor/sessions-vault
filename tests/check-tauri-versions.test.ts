import { describe, it, expect } from "vitest";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { checkTauriVersions } from "../scripts/check-tauri-versions.mjs";

const fixturesDir = join(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "check-tauri-versions",
);

function fixture(name: string) {
  return join(fixturesDir, name);
}

describe("checkTauriVersions", () => {
  it("passes when npm and Rust Tauri versions are aligned, including a Rust-only plugin", () => {
    const { errors } = checkTauriVersions({
      cargoLockPath: fixture("cargo-aligned.lock"),
      npmLockPath: fixture("npm-aligned.json"),
    });
    expect(errors).toEqual([]);
  });

  it("fails on a major.minor mismatch between tauri and @tauri-apps/api", () => {
    const { errors } = checkTauriVersions({
      cargoLockPath: fixture("cargo-aligned.lock"),
      npmLockPath: fixture("npm-mismatch.json"),
    });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join("\n")).toMatch(/mismatch/);
  });

  it("fails when tauri is missing from Cargo.lock", () => {
    const { errors } = checkTauriVersions({
      cargoLockPath: fixture("cargo-missing-tauri.lock"),
      npmLockPath: fixture("npm-aligned.json"),
    });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join("\n")).toMatch(/Rust crate "tauri" was not found/);
  });

  it("fails when @tauri-apps/api is missing from package-lock.json", () => {
    const { errors } = checkTauriVersions({
      cargoLockPath: fixture("cargo-aligned.lock"),
      npmLockPath: fixture("npm-missing-api.json"),
    });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join("\n")).toMatch(
      /npm package "@tauri-apps\/api" was not found/,
    );
  });

  it("fails when an npm plugin has no matching Rust crate", () => {
    const { errors } = checkTauriVersions({
      cargoLockPath: fixture("cargo-aligned.lock"),
      npmLockPath: fixture("npm-extra-plugin.json"),
    });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join("\n")).toMatch(
      /Rust crate "tauri-plugin-shell" was not found/,
    );
  });

  it("fails when package-lock.json has no usable packages map", () => {
    const { errors } = checkTauriVersions({
      cargoLockPath: fixture("cargo-aligned.lock"),
      npmLockPath: fixture("npm-no-packages-map.json"),
    });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join("\n")).toMatch(/no usable "packages" map/);
  });

  it("fails when package-lock.json has a packages map but no @tauri-apps entries", () => {
    const { errors } = checkTauriVersions({
      cargoLockPath: fixture("cargo-aligned.lock"),
      npmLockPath: fixture("npm-no-tauri-entries.json"),
    });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join("\n")).toMatch(/no @tauri-apps\/\* entries/);
  });
});
