# Third-Party Notices

This repository ships third-party fonts, icon artwork, the libraries of the player's subtitle layer, and the npm packages the client bundles. The notices below apply only to the identified material. Streamarr's own code and all other project material remain subject to the project license in `LICENSE` unless stated otherwise. No upstream creator or project endorses Streamarr or its use of the material.

The complete license texts ship with the client under `public/licenses/`, so every deployment serves them beside the material they cover. `src/thirdPartyNotices.test.ts` holds each text to its pinned bytes and checks that this file names every one of them.

## npm packages bundled into the client

Minified code keeps none of the license headers of the npm packages the client bundles. During `npm run build`, Vite lists each package in the main bundle with its version, its license and the license file the package ships, and every deployment serves that list at `/licenses/bundled-packages.txt`.

Vite's list leaves out four kinds of bundled code, so their notices are here:

- **A package that only a worker bundles**, since a worker build gets no list of its own. Today that is `lfa-ponyfill`, which only JASSUB's worker bundles. Source: <https://github.com/ThaUnknown/lfa-ponyfill>. License: MIT, as its manifest declares. It ships no license text, so the standard MIT text is served at `public/licenses/MIT.txt`.
- **Vite and Rolldown**, whose helper code the build adds to the bundles. License: MIT. Vite's own license, as the package's `LICENSE.md` gives it above the licenses of Vite's dependencies, is served at `public/licenses/vite-MIT.txt`. Rolldown's license and the licenses of the libraries its code derives from, byte-identical to the package's `LICENSE` and `THIRD-PARTY-LICENSE`, are served at `public/licenses/rolldown-MIT.txt` and `public/licenses/rolldown-THIRD-PARTY-LICENSE.txt`.
- **The license text of a package that ships none**, which Vite lists with its license alone. Where the package's repository holds one, that text is served:
  - `blurhash`, Copyright (c) 2018 Wolt Enterprises, from <https://github.com/woltapp/blurhash> at commit `712a47f946b98c30097eb1ada086ea00b18681ec`, at `public/licenses/blurhash-MIT.txt`;
  - `react-remove-scroll-bar`, Copyright (c) 2025 Anton Korzunov, from <https://github.com/theKashey/react-remove-scroll-bar> at commit `40feef13e0eb9df430e0e425c5664de93dc2750b`, at `public/licenses/react-remove-scroll-bar-MIT.txt`.

  `@wry/context` and `@wry/trie` come from the repository of `@wry/caches` and `@wry/equality`, whose license the list gives. The repositories of `lfa-ponyfill`, `throughput` and `abslink` hold no license text, so the standard texts of the licenses their manifests name, MIT and Apache-2.0, are served from the SPDX License List at `public/licenses/MIT.txt` and `public/licenses/Apache-2.0.txt`. The MIT text keeps its placeholder copyright line because no notice exists to fill it: neither these packages nor their repositories state one, and the manifests of `lfa-ponyfill` and `throughput` name only their author, ThaUnknown.

- **Notices inside a package's code that its license file lacks**, for code the package derives from another project:
  - `hls.js` carries the notices of a UTF-8 decoder, Copyright (C) 1999 Masanao Izumo; of vtt.js, Copyright 2013 vtt.js Contributors, under the Apache License 2.0; and of dash.js's CEA-608 parser, Copyright (c) 2015-2016, DASH Industry Forum, under the BSD license. The three, as the package's build writes them, are served at `public/licenses/hls.js-embedded-notices.txt`.
  - `@tanstack/router-core` reimplements qss, Copyright (c) Luke Edwards, under the MIT license. Its license, from <https://github.com/lukeed/qss> at commit `4d3699a0711c1879e89cd86433b1badaea5db1da`, is served at `public/licenses/qss-MIT.txt`.

A dependency change that adds code of one of these kinds needs its notice added here by hand.

## Lucide (icons)

The application's icons are Lucide glyphs, imported by name from the `lucide-react` package and rendered through `src/ui/Icon.tsx` as the approved subset in streamarr-ux's `ICONOGRAPHY.md`.

Version: the `lucide-react` release pinned by `package-lock.json`.

Copyright notices retained from the package:

> Copyright (c) 2026 Lucide Icons and Contributors
> Copyright (c) 2013-present Cole Bemis

Source: <https://github.com/lucide-icons/lucide>

License: ISC, together with the MIT notice for the Feather artwork Lucide inherited. The complete text, byte-identical to the package's `LICENSE`, is served at `public/licenses/lucide-ISC.txt`.

Modifications by Streamarr contributors: none. Each glyph keeps its geometry; the client sets only its size, stroke width, and color.

## Space Grotesk (font)

Copyright 2020 The Space Grotesk Project Authors (<https://github.com/floriankarsten/space-grotesk>)

Self-hosted as `public/fonts/SpaceGrotesk.woff2` and declared under its own family name in `src/styles/fonts.css`; Streamarr claims no Reserved Font Name.

License: SIL Open Font License, Version 1.1. The complete text is served at `public/licenses/SpaceGrotesk-OFL.txt`.

## JetBrains Mono (font)

Copyright 2020 The JetBrains Mono Project Authors (<https://github.com/JetBrains/JetBrainsMono>)

Self-hosted as the `public/fonts/JetBrainsMono-*.woff2` weights and declared under its own family name in `src/styles/fonts.css`; Streamarr claims no Reserved Font Name.

License: SIL Open Font License, Version 1.1. The complete text is served at `public/licenses/JetBrainsMono-OFL.txt`.

## JASSUB (subtitle layer)

The player's subtitle layer draws ASS original documents with JASSUB, imported from the `jassub` package by `src/streaming/jassubSubtitleLayer.ts`. Vite serves the package's worker, its two WebAssembly builds with their loaders, and its fallback font as the client's own assets.

Version: the `jassub` release pinned exactly in `package.json`.

Copyright notices retained from the package:

> Copyright (c) 2021-2022 JASSUB contributors
> Copyright (c) 2017-2021 JavascriptSubtitlesOctopus contributors

Source: <https://github.com/ThaUnknown/jassub>

License: MIT. The complete text, byte-identical to the package's `LICENSE`, is served at `public/licenses/jassub-MIT.txt`.

Modifications by Streamarr contributors: none.

### Libraries inside JASSUB's WebAssembly builds

Each build compiles these libraries, at the commits that JASSUB's repository pins as submodules:

- **libass**, which draws the subtitles. Copyright (C) 2006-2016 libass contributors. Source: <https://github.com/libass/libass>. License: ISC, served at `public/licenses/libass-ISC.txt`.
- **FreeType**, which reads the fonts. Portions of this software are copyright © The FreeType Project (<https://freetype.org>). All rights reserved. Source: <https://gitlab.freedesktop.org/freetype/freetype>. License: the FreeType License, chosen from its dual license, served at `public/licenses/FreeType-FTL.txt`.
- **FriBidi**, which orders bidirectional text. Source: <https://github.com/fribidi/fribidi>. License: GNU Lesser General Public License, version 2.1 or later, served at `public/licenses/FriBidi-LGPL-2.1.txt`. The library's source is at the link above, and JASSUB's repository holds the build that links it.
- **HarfBuzz**, which shapes text. Source: <https://github.com/harfbuzz/harfbuzz>. License: the "Old MIT" license, served with HarfBuzz's copyright notices at `public/licenses/HarfBuzz-MIT.txt`.
- **Brotli**, which decompresses WOFF2 fonts. Copyright (c) 2009, 2010, 2013-2016 by the Brotli Authors. Source: <https://github.com/google/brotli>. License: MIT, served at `public/licenses/Brotli-MIT.txt`.

Some source files in these libraries carry their own notices under further licenses: MIT, the MIT Open Group and XFree86 licenses, Zlib, HPND, NTP, BSD-2-Clause and the Unlicense. JASSUB's build lists every notice with its `build/license_extract.sh`, but the package does not ship that list. `public/licenses/jassub-libraries-COPYRIGHT.txt` holds the same list, made by that script from the sources at the commits that the pinned JASSUB release builds, followed by the full text of each license it names.

Modifications by Streamarr contributors: none.

## Liberation Sans (font)

Digitized data copyright (c) 2010 Google Corporation, with Reserved Font Arimo, Tinos and Cousine. Copyright (c) 2012 Red Hat, Inc., with Reserved Font Name Liberation.

JASSUB ships Liberation Sans Regular, version 2.00.5, as `jassub/dist/default.woff2`. The subtitle layer loads it with every drawing and draws a line in it when no font of the media file holds the line, so a line never disappears. Streamarr redistributes the font unmodified under its own family name.

Source: <https://github.com/liberationfonts/liberation-fonts>

License: SIL Open Font License, Version 1.1. The complete text, from the font's 2.00.5 release, is served at `public/licenses/LiberationSans-OFL.txt`.
