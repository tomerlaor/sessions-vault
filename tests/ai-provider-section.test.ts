import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import AIProviderSection, {
  removeKeyConfirmMessage,
} from "../src/components/settings/AIProviderSection";
import type { AIConfig } from "../src/types";

function renderSection(cfg: AIConfig, overrides: Record<string, unknown> = {}) {
  const props = {
    cfg,
    keySaved: false,
    setCfg: () => {},
    saveCfg: () => {},
    onRemoveKey: () => {},
    testing: false,
    testResult: null,
    testDurationMs: null,
    testErr: null,
    onTest: () => {},
    ...overrides,
  };
  return renderToStaticMarkup(createElement(AIProviderSection, props));
}

const openRouterCfg: AIConfig = {
  provider: "openrouter",
  apiKey: "",
  baseUrl: "",
  model: "anthropic/claude-haiku-5.5",
};

describe("AIProviderSection markup", () => {
  it("shows the new title/subtitle, not the old 'AI Assistant' copy", () => {
    const html = renderSection(openRouterCfg);
    expect(html).toContain("AI provider");
    expect(html).toContain(
      "Powers the lyrics helper and the Tab structure generator.",
    );
  });

  it("every labelled control has a visible <label> linked via htmlFor/id", () => {
    const html = renderSection(openRouterCfg);
    const pairs: [string, string][] = [
      ["ai-provider-key", "API key"],
      ["ai-provider-model", "Model"],
    ];
    for (const [id, text] of pairs) {
      expect(html).toContain(`for="${id}"`);
      expect(html).toContain(`id="${id}"`);
      expect(html).toContain(text);
    }
  });

  it("shows a Server address field (not API key) for Ollama/LM Studio", () => {
    const html = renderSection({
      provider: "ollama",
      apiKey: "",
      baseUrl: "",
      model: "llama3",
    });
    expect(html).toContain("Server address");
    expect(html).toContain('for="ai-provider-server"');
    expect(html).not.toContain("API key");
  });

  it("shows the saved-key row with Replace/Remove once a key is saved, no bare input", () => {
    const html = renderSection(openRouterCfg, { keySaved: true });
    expect(html).toContain("Key saved in Keychain");
    expect(html).toContain("Replace");
    expect(html).toContain("Remove");
    expect(html).not.toContain('id="ai-provider-key"');
  });

  it("shows the Recommended badge on the default model and the 'Used for every AI feature' help text", () => {
    const html = renderSection(openRouterCfg);
    expect(html).toContain("Recommended");
    expect(html).toContain(
      "Used for every AI feature unless you change it under Advanced.",
    );
  });

  it("shows the OpenRouter-only privacy checkbox, checked by default, with its help line", () => {
    const html = renderSection(openRouterCfg);
    expect(html).toContain(
      "Only use providers that don&#x27;t store or train on your prompts",
    );
    expect(html).toContain("Some models may be unavailable.");
    expect(html).toContain('for="ai-provider-privacy"');
    expect(html).toMatch(/id="ai-provider-privacy"[^>]*checked=""/);
  });

  it("omits the privacy checkbox for non-OpenRouter providers", () => {
    const html = renderSection({
      provider: "openai",
      apiKey: "",
      baseUrl: "",
      model: "gpt-4.1-mini",
    });
    expect(html).not.toContain("store or train on your prompts");
  });

  it("the Test connection result region is aria-live=polite", () => {
    const html = renderSection(openRouterCfg);
    expect(html).toContain('aria-live="polite"');
  });

  it("shows the connected message with the friendly model name and duration", () => {
    const html = renderSection(openRouterCfg, {
      testResult: "ok",
      testDurationMs: 420,
    });
    expect(html).toContain("Connected to Claude Haiku 5.5 (0.4 s)");
  });

  it("shows the test error text", () => {
    const html = renderSection(openRouterCfg, {
      testResult: "error",
      testErr: "Invalid API key",
    });
    expect(html).toContain("Invalid API key");
  });

  it("Advanced is a <button> with aria-expanded, collapsed by default", () => {
    const html = renderSection(openRouterCfg);
    expect(html).toMatch(/<button[^>]*aria-expanded="false"[^>]*>/);
    expect(html).toContain("Advanced model settings");
    // Collapsed: the per-feature rows aren't in the markup at all,
    // and aria-controls is omitted so it doesn't point at an unmounted node.
    expect(html).not.toContain("Lyrics suggestions");
    expect(html).not.toContain("Suggestion ranking");
    expect(html).not.toContain("aria-controls");
  });

  describe("Advanced model settings, open", () => {
    const html = renderSection(openRouterCfg, { initialAdvancedOpen: true });

    it("aria-expanded flips to true and aria-controls points at the mounted region", () => {
      expect(html).toMatch(/<button[^>]*aria-expanded="true"[^>]*>/);
      expect(html).toContain('aria-controls="ai-provider-advanced"');
      expect(html).toContain('id="ai-provider-advanced"');
    });

    it("shows labelled per-feature rows defaulting to 'Same as default'", () => {
      expect(html).toContain("Lyrics suggestions");
      expect(html).toContain("Tab structure");
      expect(html).toContain('for="ai-provider-lyrics-model"');
      expect(html).toContain('for="ai-provider-tab-model"');
      expect(html).toContain("Same as default");
    });

    it("shows Suggestion ranking disabled with a Coming soon badge and its help text", () => {
      expect(html).toContain("Suggestion ranking");
      expect(html).toContain("Coming soon");
      expect(html).toContain("Rank lyric suggestions with a second model");
      expect(html).toContain(
        "Your lyrics model writes a few options, then the ranking model picks the best one. Slower, sometimes better.",
      );
      expect(html).toMatch(/id="ai-provider-ranking-enabled"[^>]*disabled=""/);
      expect(html).toContain('for="ai-provider-ranking-enabled"');
      expect(html).toContain('id="ai-provider-ranking-coming-soon"');
      expect(html).toContain(
        'aria-describedby="ai-provider-ranking-coming-soon"',
      );
    });

    it("hides the live Ranking model / Options per suggestion rows while RANKING_ENABLED is off", () => {
      expect(html).not.toContain("Ranking model");
      expect(html).not.toContain("Options per suggestion");
    });

    it("warns when a ranking-only model is picked as the Lyrics suggestions writer", () => {
      const withBadPick = renderSection(
        { ...openRouterCfg, lyricsModel: "typesafe/jev-router" },
        { initialAdvancedOpen: true },
      );
      expect(withBadPick).toContain(
        "This model can only rank suggestions, not write them. Suggestion ranking is coming soon.",
      );
    });
  });

  it("Remove confirm names the provider and says the key is deleted from Keychain", () => {
    expect(removeKeyConfirmMessage("OpenRouter")).toBe(
      "Remove the saved OpenRouter API key from Keychain? AI features will stop working until you add a new one.",
    );
  });
});
