# Dashboard UI (`ui/`)

Svelte 5 (runes) + Vite SPA embedded into `src/slices/dashboard/embedded-ui.generated.ts` via `bun run build:ui`.

## Commands

```bash
bun run dev:ui                 # Vite dev server proxying /dashboard/api -> 127.0.0.1:4141
UI_MOCK=1 bun run dev:ui       # Standalone dev server with mock fixtures (default|busy|legacy|m365|fault)
bun run test:ui                # Vitest + Testing Library + jsdom suite
bun run typecheck              # TypeScript + svelte-check (--fail-on-warnings)
bun run lint ui/               # ESLint (incl. CSP & Svelte rules)
bun run build:ui               # Build, run CSP & gzip budget checks, regenerate embedded-ui.generated.ts
```

## Hard Constraints

- **CSP (`style-src 'self'`, `script-src 'self'`)**: Never use inline `style="..."` attributes, Svelte transitions (`svelte/transition`, `svelte/animate`, `svelte/motion`), or `{@html}`. Motion and dynamic layout state use CSS classes, `@keyframes`, and CSSOM (`element.style` from JS) only.
- **Single-file bundle budget** (gzip -9, enforced by `scripts/build-ui.ts`):
  - JS: soft `112 kB`, hard `128 kB`
  - CSS: soft `12 kB`, hard `20 kB`
- **Design tokens (`ui/src/styles/app.css`)**: Both `:root` (dark) and `:root[data-theme='light']` declare the 36 hex tokens verified by `ui/src/styles/contrast.test.ts` for WCAG AA contrast. Keep auxiliary alpha/shadow tokens non-hex (`rgba(...)`) so token counts stay exact.
- **Responsive breakpoints & orientation**:
  - `> 900px`: persistent `220px` left rail + sticky context bar
  - `<= 900px`: top bar + slide-over rail drawer (`100dvh`, two-column grid when `orientation: landscape` and `max-height: 520px`)
  - `721px–900px` landscape: Requests keeps master-detail side by side; Overview Runtime uses 2 columns
  - `<= 560px`: mobile card reflows, fixed bottom selection bar on Models, compact top bar
  - Safe areas: `viewport-fit=cover` with `--safe-top/right/bottom/left` insets
