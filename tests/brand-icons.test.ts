import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const tauriDir = join(repoRoot, "src-tauri");

describe("tauri bundle icons", () => {
  const conf = JSON.parse(
    readFileSync(join(tauriDir, "tauri.conf.json"), "utf-8"),
  );

  it("lists at least the 16x16 and icon.png slots alongside the existing sizes", () => {
    expect(conf.bundle.icon).toEqual(
      expect.arrayContaining([
        "icons/16x16.png",
        "icons/32x32.png",
        "icons/128x128.png",
        "icons/128x128@2x.png",
        "icons/icon.png",
        "icons/icon.icns",
        "icons/icon.ico",
      ]),
    );
  });

  it("every file referenced in bundle.icon exists on disk", () => {
    for (const iconPath of conf.bundle.icon as string[]) {
      expect(existsSync(join(tauriDir, iconPath))).toBe(true);
    }
  });
});

describe("titlebar and About window branding", () => {
  const appTsx = readFileSync(join(repoRoot, "src/App.tsx"), "utf-8");
  const aboutTsx = readFileSync(
    join(repoRoot, "src/components/AboutWindow.tsx"),
    "utf-8",
  );

  it("renders the SeshKi wordmark as real text, not a raster image", () => {
    expect(appTsx).toMatch(/>\s*Sesh\s*</);
    expect(appTsx).toMatch(/>\s*Ki\s*</);
    expect(aboutTsx).toMatch(/Sesh<span>Ki<\/span>/);
  });

  it("no longer references the retired arrangement-bar orange", () => {
    expect(appTsx).not.toMatch(/#ff5a00/i);
    expect(aboutTsx).not.toMatch(/#ff5a00/i);
  });

  it("marks the decorative waveform marks aria-hidden since the wordmark already names them", () => {
    expect(appTsx).toMatch(/aria-hidden="true"/);
    expect(aboutTsx).toMatch(/aria-hidden="true"/);
  });
});
