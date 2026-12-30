# Themes

A theme is a folder:

```
themes/<id>/
  theme.json    {"name", "author", "version", "base": "dark" | "light", "apiVersion": 1}
  theme.css     overrides of --st-* variables (plus optional extra rules, no stability guarantee)
  assets/       images, icons, fonts, referenced relatively from theme.css
```

Bundled themes live in `app/themes/` (Dark, Light, High contrast). User themes go to
`~/.config/striptease/themes/` (Linux) or `%APPDATA%\striptease\themes\` (Windows); a user
theme with the same id replaces the bundled one. Files are served through
`striptease-theme://<id>/…`, so `url(assets/bg.webp)` in `theme.css` resolves inside the
theme folder. The content security policy allows images and fonts only from that protocol
and `data:` – themes cannot load anything from the internet.

## Variable API, version 1

Only the `--st-*` variables are a stable interface. Defaults are in
`app/src/renderer/styles/tokens.css`.

| Group | Variables |
|---|---|
| Surfaces | `--st-color-bg`, `--st-color-surface`, `--st-color-surface-2`, `--st-color-border` |
| Text | `--st-color-fg`, `--st-color-fg-muted`, `--st-color-fg-disabled` |
| Accent / states | `--st-color-accent`, `--st-color-accent-hover`, `--st-color-accent-fg`, `--st-color-focus`, `--st-color-danger`, `--st-color-warning`, `--st-color-success`, `--st-color-info` |
| Lists | `--st-color-row-alt`, `--st-color-row-hover`, `--st-color-selection`, `--st-color-separator-bg`, `--st-color-separator-fg` |
| Status | `--st-color-conflict-win`, `--st-color-conflict-lose`, `--st-color-conflict-both`, `--st-color-update` |
| Typography | `--st-font-family`, `--st-font-mono`, `--st-font-size`, `--st-font-size-small`, `--st-font-size-large` |
| Spacing / shape | `--st-space-1` … `--st-space-4`, `--st-radius`, `--st-radius-large`, `--st-header-height` (first header row; the page tabs sit in a second row below) |
| Density | `--st-row-height` (px; every virtualized list reads it at runtime) |
| Images | `--st-image-background`, `--st-image-logo` (`url(...)` or `none`; the logo defaults to the app icon and shows in the header and as a faint watermark on the start page) |
| Icons | `--st-icon-folder`, `-plus`, `-trash`, `-search`, `-warning`, `-win`, `-lose`, `-hidden`, `-back`, `-settings`, `-terminal`, `-detach`, `-collapse`, `-expand`, `-jump`, `-filter`, `-play`, `-profiles` (SVG `url(...)`, used as `mask-image`, so they take the text color) |

Theme switching applies immediately. Live reload on file changes (for theme authors) is not
implemented yet.
