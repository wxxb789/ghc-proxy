---
name: verify
description: Run the single local release gate with `bun run check` before pushing or releasing.
---

Run the repository gate from any directory:

```bash
bun run check
```

It runs ESLint, the `engines.node` LTS baseline, the tracked LF check, the
CI-parity proof, typecheck, the split Bun suite with coverage, Dashboard UI
tests, harness self-tests, build, and packaged Bun/Node smoke. Report the
`GATE:` verdict; on `GATE: FAIL`, show the bounded failure output and stop.
Groups, `--json`, and statuses are documented in `.harness/README.md`.
