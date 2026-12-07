import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LABEL_FONTS } from "@/lib/cards";

const root = process.cwd();
const publicDir = path.join(root, "public");
const cssPath = path.join(root, "src/app/(app)/cards/label-fonts.css");
const css = existsSync(cssPath) ? readFileSync(cssPath, "utf8") : "";
const urls = [...css.matchAll(/url\(\s*["']?([^"')\s]+)["']?\s*\)/g)].map((m) => m[1]);
const fontDir = path.join(publicDir, "fonts/cards");

describe("bundled label fonts", () => {
  it("has a stylesheet that references font files", () => {
    expect(existsSync(cssPath)).toBe(true);
    expect(urls.length).toBeGreaterThan(0);
  });

  it("ships every file the stylesheet references", () => {
    for (const url of urls) {
      expect(url.startsWith("/fonts/cards/"), url).toBe(true);
      expect(existsSync(path.join(publicDir, url)), url).toBe(true);
    }
  });

  it("points no url() at an external host", () => {
    expect(css).not.toMatch(/https?:\/\//);
    expect(css).not.toMatch(/url\(\s*["']?\/\//);
  });

  it("has a rule for every label font choice", () => {
    for (const key of LABEL_FONTS) {
      expect(css, key).toContain(`.label-font-${key}`);
    }
  });

  it("declares font-display: block on every font face", () => {
    const faces = css.match(/@font-face\s*{[^}]*}/g) ?? [];
    expect(faces.length).toBe(urls.length);
    for (const face of faces) expect(face).toMatch(/font-display:\s*block/);
  });

  it("carries the OFL license beside each family's files", () => {
    const families = readdirSync(fontDir).filter((n) => statSync(path.join(fontDir, n)).isDirectory());
    expect(families.length).toBe(3);
    for (const family of families) {
      const license = path.join(fontDir, family, "OFL.txt");
      expect(existsSync(license), family).toBe(true);
      expect(readFileSync(license, "utf8")).toMatch(/SIL OPEN FONT LICENSE/i);
    }
  });

  it("keeps the bundled woff2 files under 400 KB in total", () => {
    const files = readdirSync(fontDir).filter((n) => n.endsWith(".woff2"));
    expect(files.length).toBe(10);
    const total = files.reduce((sum, n) => sum + statSync(path.join(fontDir, n)).size, 0);
    expect(total).toBeLessThan(400 * 1024);
  });
});
