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

// Grabs the titlebar's `.title` lockup (waveform mark svg + wordmark span) out of a
// source string so assertions below can't accidentally match an unrelated aria-hidden
// element (e.g. `.about-tracks`) or an unrelated <svg> elsewhere in the file.
function extractTitleBlock(source: string): string {
  const titleIndex = source.indexOf('className="title"');
  expect(titleIndex).toBeGreaterThanOrEqual(0);
  const svgIndex = source.indexOf("<svg", titleIndex);
  const svgEnd = source.indexOf("</svg>", svgIndex) + "</svg>".length;
  const blockEnd = source.indexOf("</div>", svgEnd);
  return source.slice(titleIndex, blockEnd);
}

describe("titlebar branding", () => {
  const appTsx = readFileSync(join(repoRoot, "src/App.tsx"), "utf-8");
  const sessionsHtml = readFileSync(join(repoRoot, "Sessions.html"), "utf-8");

  for (const [label, source] of [
    ["App.tsx", appTsx],
    ["Sessions.html", sessionsHtml],
  ] as const) {
    describe(label, () => {
      const titleBlock = extractTitleBlock(source);

      it("wraps the wordmark as one accessible word, not two sibling spans", () => {
        // "SeshKi" must read as a single word: Ki nested inside Sesh's element,
        // not a sibling span (which inserts the flex `gap` between them).
        expect(titleBlock).toMatch(
          /Sesh\s*<span[^>]*>\s*Ki\s*<\/span>\s*<\/span>/,
        );
      });

      it("keeps the waveform mark aria-hidden and the wordmark as real text", () => {
        expect(titleBlock).toMatch(/<svg[^>]*aria-hidden="true"/);
      });

      it("uses the simplified 3-peak small mark at 18px, not the detailed 1024 path", () => {
        expect(titleBlock).toMatch(/232\.00 548\.10/);
        expect(titleBlock).not.toMatch(/212\.00 566\.60/);
        expect(titleBlock).toMatch(/strokeWidth="116"/);
      });

      it("keeps the mark monochrome off-white, not the brand orange", () => {
        const svgBlock = titleBlock.slice(0, titleBlock.indexOf("</svg>"));
        expect(svgBlock).toMatch(/#F2EDE4/);
        expect(svgBlock).not.toMatch(/#FF6B35/);
      });

      it("keeps Ki in the brand orange", () => {
        expect(titleBlock).toMatch(/color: "#FF6B35"/);
      });
    });
  }
});

describe("About window branding", () => {
  const aboutTsx = readFileSync(
    join(repoRoot, "src/components/AboutWindow.tsx"),
    "utf-8",
  );

  it("renders the SeshKi wordmark as real text, not a raster image", () => {
    expect(aboutTsx).toMatch(/Sesh<span>Ki<\/span>/);
  });

  it("no longer references the retired arrangement-bar orange", () => {
    expect(aboutTsx).not.toMatch(/#ff5a00/i);
  });

  it("marks its waveform mark aria-hidden since the wordmark already names it", () => {
    const iconIndex = aboutTsx.indexOf("about-icon");
    const svgStart = aboutTsx.lastIndexOf("<svg", iconIndex);
    const svgEnd = aboutTsx.indexOf("</svg>", iconIndex) + "</svg>".length;
    expect(aboutTsx.slice(svgStart, svgEnd)).toMatch(/aria-hidden="true"/);
  });
});

describe("other branding surfaces", () => {
  const appTsx = readFileSync(join(repoRoot, "src/App.tsx"), "utf-8");
  const indexHtml = readFileSync(join(repoRoot, "index.html"), "utf-8");

  it("labels the empty-state lockup with alt text for screen readers", () => {
    expect(appTsx).toMatch(/alt="SeshKi"/);
  });

  it("links the favicon to the served brand mark svg", () => {
    expect(indexHtml).toMatch(
      /<link[^>]*rel="icon"[^>]*href="\/brand\/icon-small\.svg"/,
    );
  });
});
