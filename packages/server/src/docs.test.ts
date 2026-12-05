/** The README and the docs point at things that exist: every relative link, and every heading it names. */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const pages = ["README.md", ...readdirSync(resolve(root, "docs")).filter((f) => f.endsWith(".md")).map((f) => `docs/${f}`)];

/** GitHub's name for a heading: lower case, punctuation gone, spaces to hyphens. */
const slug = (heading: string) => heading.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, "").trim().replace(/\s+/g, "-");
const headingsOf = (file: string) =>
  new Set([...readFileSync(file, "utf8").matchAll(/^#{1,6}\s+(.+?)\s*$/gm)].map((m) => slug(m[1]!)));

describe("the documentation", () => {
  for (const page of pages) {
    it(`${page} links only to what exists`, () => {
      const text = readFileSync(resolve(root, page), "utf8").replace(/```[\s\S]*?```/g, "");
      const links = [...text.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]!).filter((l) => !/^(https?:|mailto:)/.test(l));
      const broken: string[] = [];
      for (const link of links) {
        const [path, anchor] = link.split("#");
        const target = path ? resolve(root, dirname(page), path) : resolve(root, page);
        if (!existsSync(target)) broken.push(`${link} (no such file)`);
        else if (anchor && target.endsWith(".md") && !headingsOf(target).has(anchor)) broken.push(`${link} (no such heading)`);
      }
      expect(broken).toEqual([]);
    });
  }

  it("is there to be read", () => {
    expect(pages).toEqual(expect.arrayContaining(["README.md", "docs/api.md", "docs/concepts.md", "docs/configuration.md", "docs/integration.md", "docs/ledger.md", "docs/conformance.md"]));
  });
});
