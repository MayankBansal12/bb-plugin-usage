import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ProviderLogo, ProviderLogoCatalog } from "./provider-logo";

function render(id: string, name: string, logoUrl?: string) {
  return renderToStaticMarkup(<ProviderLogoCatalog.Provider value={[{ id, name, logoUrl }]}>
    <ProviderLogo id={id} name={name} />
  </ProviderLogoCatalog.Provider>);
}

describe("custom agent branding", () => {
  it("matches exact custom names and slugs to bundled agent logos", () => {
    const cursor = render("cursor", "Cursor");
    expect(render("custom-cursor", "Work agent")).toBe(cursor);
    expect(render("custom-work", "Cursor")).toBe(cursor);
    expect(render("custom-work", "Claude Code")).toBe(render("claude", "Claude"));
  });
  it("gives unknown or similarly named products an initial, not another product's logo", () => {
    expect(render("custom-mystery", "Mystery Agent")).toContain(">M</span>");
    expect(render("custom-cursor-clone", "Cursor Clone")).toContain(">C</span>");
    expect(render("custom-constructor", "Constructor")).toContain(">C</span>");
    expect(render("custom-private", "私のエージェント")).toContain(">私</span>");
  });
  it("uses a registered HTTPS image without injecting markup or a referrer", () => {
    const html = render("custom-example", "Example", "https://agent.example/logo.svg");
    expect(html).toContain('<img src="https://agent.example/logo.svg"');
    expect(html).toContain('referrerPolicy="no-referrer"');
    expect(html).toContain('alt=""');
  });
  it("ignores invalid persisted URLs and falls back to bundled marks or initials", () => {
    expect(render("custom-cursor", "Cursor", "javascript:alert(1)")).toBe(render("cursor", "Cursor"));
    expect(render("custom-example", "Example", "file:///tmp/logo.svg")).toContain(">E</span>");
  });
  it("preserves built-in account logo resolution", () => {
    expect(render("codex-work", "Codex (work)")).toBe(render("codex", "Codex"));
    expect(render("unknown-provider", "Unknown")).toBe("");
  });
});
