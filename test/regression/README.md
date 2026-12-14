# Offline regression suite

`npm run test:regression` runs every `*.test.mjs` here against this checkout, each in its own throwaway HOME under `test/regression/.test-*` (removed afterwards). The default Rust binary is this checkout’s `bin/ra-core`. Set `RA_TEST_RUST_CORE_BIN` to an absolute path for an explicit test override; the service’s inherited `RA_RUST_CORE_BIN` is ignored. Both regression and contract entrypoints validate the selected binary against the source build commit before running tests. The regression runner passes the validated path as `RA_RUST_CORE_BIN` to every isolated HOME and its subprocesses.

- `npm run test:regression -- cursor` runs only fixtures whose name contains `cursor`.
- `RA_REGRESSION_TREE=/path/to/other/tree test/regression/run.sh` runs the env-based fixtures against another source tree (useful for bisecting candidates). Fixtures that import `../../server/...` directly always test this checkout.
- 筛选条件无匹配时返回非零状态并报出筛选词，上一轮 TAP 保留。
- Each run writes TAP files and `core-identity.json` into a fresh `test/regression/.out/run-*` directory, printed at startup. Existing evidence is preserved. Set `RA_REGRESSION_OUT=/absolute/evidence/directory` to use another parent directory; concurrent and filtered runs each get a separate run directory.

`scripts/source-fingerprint.mjs` 的 `regressionSuiteFingerprint(root)` 单独标识 `test/regression/` 下的 runner、套件和夹具。README、.gitignore、忽略的 TAP 和临时 HOME 不参与计算。它沿用内容 SHA-256，并与现有只覆盖 `scripts/` 的 `qaSha256` 分开记录。

These fixtures were collected from the `_shots/` rounds of 2026-12-01..03 (latest version of each family) and adjusted only where the product intentionally changed afterwards; every adjustment carries a comment at the changed assertion. No network, no real credentials, no live CDP: `fixture-guard.mjs` enforces that.

Real-machine acceptance (paired browser, official clients, Fusion end-to-end) is still `npm run qa:browser` and is not replaced by this suite.

`browser-public-interactions.mjs <candidate> <conflict-screenshot.png>` runs the
signed settings round trip, mirrored native forms, and PWA/MCP save conflict
against a paired Chrome profile and an ephemeral loopback relay. Run it with
an empty `HOME` created by `mktemp -d /tmp/.test-raopt-live-XXXXXX`. Native
desktop and ACP replies are fixtures. The script closes the temporary relay
and Chrome. Remove the throwaway HOME after the run.
