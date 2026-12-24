# Prayanm — brand kit

A logo, an app icon and an animated splash screen, all drawn from one idea: a single line that leaves an origin and arrives. The symbol is that line in the shape of a P, ending in a station dot. The wordmark is drawn (not typeset) with the same kind of line, so the splash can write it stroke by stroke.

Nothing in the app is wired to these files yet. `app.json` is untouched.

## What is here

| Path | What it is |
| --- | --- |
| `prayanm-identity-plate.png` / `.pdf` | One-sheet overview: construction of the symbol, the wordmark, the icon and the palette. PNG is 3600 × 4800, PDF is 18 × 24 in vector. |
| `design-philosophy.md` | The visual philosophy the kit was designed under. |
| `logo/svg/` | Vector masters: horizontal and stacked lockups, symbol, wordmark. Filled outlines, no fonts or strokes to expand. |
| `logo/png/` | The same at high resolution (lockups 4096 px and 3000 px wide, symbol 2048 px tall). `-on-dark` and `-on-light` are transparent; `-indigo-ground` and `-ivory-ground` include the background and clear space. |
| `icon/` | App icon at 2048, 1024, 512, 192 and 180 px (opaque, no alpha), Android adaptive layers, favicons, and the SVG master. |
| `splash/` | Stills for light and dark, and the animation as Lottie, a self-contained HTML player, MP4 at 1080 × 1920 and 2160 × 3840 (60 fps) and a small preview GIF. |
| `src/` | The scripts that generate everything above. |

## Colour

| Name | Hex | Role |
| --- | --- | --- |
| Indigo | `#12143A` | The field. Icon and splash background. |
| Ember | `#F0452B` | Start of the line. |
| Saffron | `#FF8A1F` | Middle of the line. |
| Marigold | `#FFB627` | End of the line. |
| Ivory | `#FBF4E6` | Station dot, lettering on dark, light background. |

On pale backgrounds the line uses a deeper cut of the same gradient (`#E5361D` → `#F87214` → `#FF9A0A`) so the bright end keeps its contrast. The `-on-light` files already use it.

## Using it in the Expo app

| Slot | File |
| --- | --- |
| `expo.icon` | `icon/app-icon-1024.png` |
| `android.adaptiveIcon.foregroundImage` | `icon/android-adaptive-foreground.png` |
| `android.adaptiveIcon.backgroundImage` (or `backgroundColor: "#12143A"`) | `icon/android-adaptive-background.png` |
| `android.adaptiveIcon.monochromeImage` | `icon/android-adaptive-monochrome.png` |
| `web.favicon` | `icon/favicon-48.png` |
| Native splash image, background `#12143A` | `splash/splash-lockup-dark-1440.png` |

Android 12 and later mask the native splash image to a circle. The wide lockup will be cropped there, so use the symbol on its own for Android (`icon/android-adaptive-foreground.png` already sits inside the safe zone).

The animation is `splash/prayanm-splash.json` (`-light.json` for a pale background). It is a 1200 × 1200 transparent canvas, 3.5 s at 60 fps, meant to be centred on a full-screen `#12143A` view and played once. Playing it needs a Lottie player such as `lottie-react-native`, which this app does not have installed yet. Its last frame matches the still splash, so the hand-off to a static screen is seamless. Use the MP4s for previews and store listings, not in the app: video colour is not exact enough to sit invisibly on the indigo background.

The Lottie file has been played and checked frame by frame in lottie-web 5.13 only. It uses shapes, trim paths and one gradient stroke, which the iOS and Android players support, but it has not been run on a device.

## Rebuilding

The name is one constant, `NAME` in `src/brand.py`. Change it and rebuild to re-letter every file (file names follow it too). The wordmark alphabet currently has drawings for `a m n p r y`; any other letter needs adding to `_glyph` first.

```bash
python3 src/build.py
```

```bash
python3 src/build_splash.py
```

```bash
python3 src/build_plate.py
```

Requirements: Python 3 with Pillow, Node with Playwright and Chromium, and ffmpeg for the videos.

## Licences

The symbol and wordmark are original drawings and contain no font outlines. The identity plate sets its small labels in DM Mono and its one phrase in Instrument Serif, both under the SIL Open Font License (texts in `src/fonts/`). The HTML player embeds lottie-web under the MIT licence (`src/vendor/`).
