# Brand assets

Canonical SeshKi logo sources (waveform mark + wordmark), copied as-is from
the design handoff. Brand colors: orange `#FF6B35`, charcoal `#1A1A1A`,
off-white `#F2EDE4`.

These are the source of truth. Two files are duplicated elsewhere so the
frontend can load them at runtime (Vite can't import across the project
root boundary into `assets/`):

- `icon-small.svg` → `public/brand/icon-small.svg` (favicon)
- `lockup-horizontal.svg` → `src/assets/brand/lockup-horizontal.svg` (empty-state lockup)

If you update a source file here, update its runtime copy too.
