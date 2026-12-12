# Sammā site design tokens

Observed / intentional tokens for the marketing site. Unobserved interaction states are marked `unknown`.

## Material language

- **Matte ink**: velvet slate (`--tile-ink-top` → mid → bottom) with noise soft-light + luminance mask (MWG `visually-texture-content`), not flat fill.
- **Liquid glass**: specular edge gradients + `backdrop-filter: blur + saturate + brightness`, multi-inset rim light (MWG `visual-effects`).
- **Tide**: organic multi-harmonic SVG morph (peaks/troughs phase over time via rAF) — not a sideways-sliding silhouette; soft bloomed crest, no displacement roughness.

## Color (light)

| Token | Value | Notes |
| --- | --- | --- |
| `--color-background` | `#eef2f7` | Soft matte canvas |
| `--color-foreground` | `#0f1520` | |
| `--color-primary` | `#2a6ae8` | |
| `--color-accent` | `#0a8a8d` | |
| `--color-wave-from` | `#3a9bff` | |
| `--color-wave-to` | `#1fc4b8` | |
| Mixing space | `color-mix(in oklab, …)` | MWG: avoid `oklch` for neutrals |

## Typography

| Role | Spec |
| --- | --- |
| Body | Onest (variable 100–900) |
| Display / brand | Onest 700–800 — `.samma-brand`, `.samma-display`, `.samma-section-title` (single family) |
| Body measure | ~34–68ch, `text-wrap: pretty` / `balance` on headings |

## Motion (MWG)

- Infinite waves: **opt-in** via `@media (prefers-reduced-motion: no-preference)`.
- Prefer `opacity` / `translate`; reveals may use short `filter: blur` (degrades under reduced-motion).
- Scroll reveals + parallax: `animation-timeline: view()` inside `@supports` (`scroll-entry-exit-effects`, `parallax-scroll-effects`).
- Decorative infinite motion: **Pause motion** (WCAG 2.2.2) + off-screen pause + SMIL pause.
- Cross-document: `@view-transition { navigation: auto; }`.

## Components

| Class | Role |
| --- | --- |
| `.samma-matte` | Textured ink panels |
| `.samma-glass` | Specular frosted surfaces |
| `.samma-cta` / `.samma-cta-secondary` | Primary / secondary actions |
| `.site-header` | Sticky glass header; Popover nav when collapsed |

## Unknown (not audited in browser yet)

- Hover/active focus rings on every CTA variant beyond `:focus-visible`
- Forced-colors appearance of wave SVG fills
- Popover open animation timing on Safari &lt; 17
- SMIL `animate` / `feTurbulence` under `prefers-reduced-motion` (should be omitted when `still`)
