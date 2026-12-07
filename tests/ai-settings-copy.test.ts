// #143 acceptance criterion: none of the removed jargon may appear in the
// Settings AI provider section's user-facing copy again.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REMOVED_PHRASES = [
  "decisions model",
  "candidate generator",
  "ranks but can't write",
  "Used by the Tab structure generator",
];

describe("AIProviderSection: removed #143 jargon never reappears", () => {
  const source = readFileSync(
    join(__dirname, "../src/components/settings/AIProviderSection.tsx"),
    "utf-8",
  );

  for (const phrase of REMOVED_PHRASES) {
    it(`does not contain "${phrase}"`, () => {
      expect(source.toLowerCase()).not.toContain(phrase.toLowerCase());
    });
  }
});

describe("SettingsModal: removed #143 jargon never reappears", () => {
  const source = readFileSync(
    join(__dirname, "../src/components/settings/SettingsModal.tsx"),
    "utf-8",
  );

  for (const phrase of REMOVED_PHRASES) {
    it(`does not contain "${phrase}"`, () => {
      expect(source.toLowerCase()).not.toContain(phrase.toLowerCase());
    });
  }
});
