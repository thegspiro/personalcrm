# Label fonts

Self-hosted fonts for the holiday card label page (`src/app/(app)/cards/label-fonts.css`).
The files are the `latin` and `latin-ext` subsets, normal style, `woff2` only, copied
unmodified from the fontsource packages below at version 5.3.0.

| Family | Weights | Copyright | License | Package |
| --- | --- | --- | --- | --- |
| Dancing Script | 600 | Copyright 2016 The Dancing Script Project Authors (https://github.com/googlefonts/DancingScript), with Reserved Font Name 'Dancing Script'. | SIL Open Font License 1.1 (`dancing-script/OFL.txt`) | `@fontsource/dancing-script` 5.3.0 |
| EB Garamond | 400, 600 | Copyright 2017 The EB Garamond Project Authors (https://github.com/octaviopardo/EBGaramond12) | SIL Open Font License 1.1 (`eb-garamond/OFL.txt`) | `@fontsource/eb-garamond` 5.3.0 |
| Playfair Display | 400, 700 | Copyright 2017 The Playfair Display Project Authors (https://github.com/clauseggers/Playfair-Display), with Reserved Font Name "Playfair Display". | SIL Open Font License 1.1 (`playfair-display/OFL.txt`) | `@fontsource/playfair-display` 5.3.0 |

The `unicode-range` on each `@font-face` is the fontsource one for that subset, so a
browser fetches a `latin-ext` file only when a name needs it.
