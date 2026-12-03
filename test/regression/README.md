# Offline regression suite

`npm run test:regression` runs every `*.test.mjs` here against this checkout, each in its own throwaway HOME under `test/regression/.test-*` (removed afterwards). TAP output goes to `test/regression/.out/`.

- `npm run test:regression -- cursor` runs only fixtures whose name contains `cursor`.
- `RA_REGRESSION_TREE=/path/to/other/tree test/regression/run.sh` runs the env-based fixtures against another source tree (useful for bisecting candidates). Fixtures that import `../../server/...` directly always test this checkout.

These fixtures were collected from the `_shots/` rounds of 2026-12-01..03 (latest version of each family) and adjusted only where the product intentionally changed afterwards; every adjustment carries a comment at the changed assertion. No network, no real credentials, no live CDP: `fixture-guard.mjs` enforces that.

Real-machine acceptance (paired browser, official clients, Fusion end-to-end) is still `npm run qa:browser` and is not replaced by this suite.
