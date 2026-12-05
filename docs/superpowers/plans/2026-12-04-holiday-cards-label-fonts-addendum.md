# Holiday cards: label font addendum

Date: 2026-12-04
Status: approved by the owner ("go with your suggestions") after seeing the font mockup
Read with: `claude/holiday-cards-design.md` and `claude/holiday-cards-plan.md`. Where this differs from them, this wins. When the docs are copied into the repo at the start of the build, fold this into both.

## Decision

The label font is a per-account setting with a short fixed list. Each choice styles the name line and the address lines as a pair.

| Key | Name line | Address lines | Note |
| --- | --- | --- | --- |
| `script` (default) | Dancing Script 600 | EB Garamond 400 | Friendly handwriting for the name only |
| `garamond` | EB Garamond 600 | EB Garamond 400 | Sturdy serif |
| `playfair` | Playfair Display 700 | Playfair Display 400 | Classic, high contrast |
| `plain` | System sans-serif, bold | System sans-serif | No font file needed |

Left off the list on purpose: Cormorant Garamond and Great Vibes. Their thin strokes are likely to break up on a thermal printer, and Great Vibes wrapped a normal-length name onto two lines in the mockup. A script face is never used for address lines, so mail sorting can read them.

**(call)** Which four made the list. The owner accepted Claude's suggestions without naming fonts individually.

## What this changes in the design

- **Non-goals:** "any new dependency" stays true for code. Font files are added to the repo; no npm package is added.
- **Data:** `UserPreference` gains `cardLabelFont`, a short text column defaulting to `script`. It is not encrypted. Unknown values are treated as `script`.
- **Settings screen:** a label font picker showing a sample label for each choice.
- **Labels:** the print page applies the chosen pair. Sizing rules still hold: text steps down and wraps so one label never spills onto a second page. Script name lines start one size step smaller than serif ones because they run wide.
- **Security:** fonts are served by the app itself from `public/fonts/cards/`. The existing policy (`font-src 'self'`) already allows this and is not changed. Nothing is loaded from an outside service.
- **Licensing:** all three families are SIL Open Font License 1.1. Each family's `OFL.txt` ships beside its files, and the README credits them.

Constraint found in the code: the app bundles no font files today. Its `--font-geist-sans` variable is never defined, so the interface falls back to system fonts. This is the first place the app ships fonts.

## What this changes in the plan

**Task 2 (schema):** add `cardLabelFont String @default("script") @db.VarChar(16)` to `UserPreference`, and the matching drop to `down.sql`.

**Task 4 (pure logic):** add to `src/lib/cards.ts`:

```ts
export const LABEL_FONTS = ["script", "garamond", "playfair", "plain"] as const;
export type LabelFont = (typeof LABEL_FONTS)[number];
export function resolveLabelFont(value: string | null | undefined): LabelFont;   // unknown → "script"
```

Tests: `resolveLabelFont("garamond")` is `"garamond"`; `resolveLabelFont("comic")`, `null` and `undefined` are `"script"`.

**Task 7 (label data):** `LabelSheet` gains `font: LabelFont`.

**Task 8 (actions):** `saveCardSettingsAction` accepts `cardLabelFont` and rejects a value outside `LABEL_FONTS` with a field error. Test both.

**New Task 9a, before Task 9: bundle the label fonts**

- Create `public/fonts/cards/` holding the Latin `woff2` files for Dancing Script 600, EB Garamond 400 and 600, Playfair Display 400 and 700, plus one `OFL.txt` per family.
- Create `src/app/(app)/cards/label-fonts.css` with one `@font-face` per file, `font-display: block`, and one class per `LabelFont` setting the name and address families. Import it only from the labels page and the settings page, so no other page downloads the fonts.
- Source: copy the files from the `@fontsource/*` packages at a pinned version in a scratch directory. Do not add those packages to `package.json`.
- Verify: `tests/e2e/csp.spec.ts` passes on the labels page; in `tests/e2e/cards.spec.ts`, after choosing each font, `document.fonts.check` is true for the name line's family and the overflow assertion (Review Focus 2) passes for the 60-character name in every font.
- Commit `feat: bundle label fonts`.

**Task 9 (pages):** the settings form gets the picker; `label-sheet` takes the `font` and applies the class; the print button waits for `document.fonts.ready` before calling `window.print()`, so a label is never printed in a fallback font.

**Task 11 (docs):** note the bundled fonts and their license in `README.md` and `docs/privacy.md` (fonts are local; nothing is fetched from a font service).

**Review Focus, added:** a name containing characters the Latin font files lack (for example Greek, Cyrillic or accented Vietnamese). Expected: those characters fall back to a system font and the label still fits; no blank boxes. Test in Task 9 with one such name.
