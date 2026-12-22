import { expect, it, vi } from "vitest";
import { bundledPlugins } from ".";

it("keeps built-in conversation features out of the optional catalog", () => {
  const ids = bundledPlugins.map(({ manifest }) => manifest.id);
  expect(ids).not.toContain("buzz.emoji");
  expect(ids).not.toContain("buzz.mentions");
});

it("lists Codex before Claude, so new agents default to the harness without a key step", () => {
  const ids = bundledPlugins.map(({ manifest }) => manifest.id);
  expect(ids.indexOf("buzz.codex")).toBeGreaterThanOrEqual(0);
  expect(ids.indexOf("buzz.codex")).toBeLessThan(
    ids.indexOf("buzz.claude-code"),
  );
});

it("leaves desktop-only plugins out of the web build", async () => {
  vi.stubEnv("VITE_BUZZ_WEB", "1");
  vi.resetModules();
  try {
    const { bundledPlugins: web } = await import(".");
    const ids = web.map(({ manifest }) => manifest.id);
    expect(ids).not.toContain("buzz.codex");
    expect(ids).not.toContain("buzz.relay-staff");
    expect(ids).toContain("buzz.moderation");
    expect(ids.length).toBe(bundledPlugins.length - 21);
  } finally {
    vi.unstubAllEnvs();
  }
});
