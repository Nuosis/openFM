# Backend evals

Evals are scripts that drive a **running** server over real HTTPS and check the results. They do not import implementation modules, use mocks or add test dependencies. This repo has no unit, integration or E2E suites. The only oracle available on this host is FileMaker's own engine in FMDeveloperTool 21.1.1 (see `docs/compatibility.md`). Parity with FileMaker Server is reported as NOT ASSESSED until an isolated FMS 21 exists.

## Run

```
sh ops/dev/prepare-runtime.sh            # once: hosting copies, local CA, config (all under runtime/, ignored)
node evals/run.mjs --scenario all --out fixtures/runs/<run-id> --start-server --destructive
```

Options (defaults in brackets):

| Option | Meaning |
|---|---|
| `--scenario` | `S1-01` … `S1-07`, a comma list, or `all` |
| `--out` | Run directory. It receives `manifest.json`, `report.json`, `ours/` (raw exchanges, mode 600) and `oracle/` (throwaway copies). |
| `--base` [`https://127.0.0.1:7443`] | Server under test |
| `--oracle` [`native`] | `native` = FMDeveloperTool 21.1.1 sign-in checks on copies. `fms=<url>` and `captures=<dir>` are reserved; with them every parity check is NOT ASSESSED. |
| `--config` [`runtime/config.json`] | Server config. Gives the hosting root (digests, S1-05), the log directory (S1-07) and the server to start. |
| `--ca` [`runtime/tls/ca.pem`] | CA that must validate the server certificate |
| `--credentials-file` [`fixtures/private/credentials.json`] | Protected credentials (mode 600), read at run time. Values never go into arguments, reports or logs. |
| `--fixture-manifest` [`fixtures/fixture-manifest.json`] | Original digests (S1-05) |
| `--start-server` | The run starts and stops the server itself. Required for the S1-05 restart check and the S1-06 replacement check. Without it, a running server is used and those checks are NOT ASSESSED. |
| `--native-reader` [handoff `engine/packages/fmp12/src/index.ts`] | Independent native-record oracle (`evals/lib/native-dump.ts`). It never loads this repo's `vendor/` or `src/`. It walks record chunks with the handoff engine's chunk/SCSU primitives directly so stored CR and CRLF are preserved verbatim without line-ending normalization. |
| `--destructive` | With `--start-server`: S1-06 replaces the hosted Flicks copy with an identical copy (new inode) to prove refusal, then restarts |

`report.json` holds one result per check: PASS, FAIL or NOT ASSESSED. Each check lists the exact exchanges (`ours/NNNNN.json`: request line, headers with credential *references*, status, response headers and body) made since the previous check. A scenario fails if any of its checks fails. **Exit status:** 0 when nothing failed (NOT ASSESSED does not fail a run), 1 when any check failed, 2 on bad arguments.

With `--start-server`, some probes start isolated auxiliary servers, each with its own hosting root, logs and port under the run directory: a zero-filled `Broken.fmp12` (refused and logged), `requestMs=1` (time-budget 503), a second instance on port+1 with the same hosting root (ownership refusal: exit 3 and `refused (owned-elsewhere)`, not a port collision), and `maxPageSize=2` (expansion paging against native expected children).

## Scenarios

| ID | Covers |
|---|---|
| S1-01 | Service documents and `$metadata` for both native files. Cross-file credentials refused. Path traversal and encoded-path tricks. Service-root listing. |
| S1-02 | Account matrix on both files (admin, editor, reader, unicode, no_odata, disabled; own, other-file and wrong credentials). FMDeveloperTool native sign-in comparison. Case variants, blank, unknown and [Guest]. Anonymous and malformed headers. Rate limit. |
| S1-03 | The plan's query on NativeCore (no records). Validation on an empty table and in short-circuited branches. Charts `Congress` compared with native records, plus filter/order/slice/count consistency. Key reads. Decode errors for undecodable stored text. Explicit 400/501 for malformed and unsupported options. |
| S1-04 | Paging completeness. Whole-table native comparisons: Charts NW Line Items dates and decimals; Flicks MOVIE_GLOBAL_RATING 20-digit decimals and timestamps (exact JSON literals); Flicks SOLUTION/LIBRARY_CODE long text up to about 110k characters. Decode errors. Repetitions. Unicode round trip. Navigation vs `$expand` vs `$filter`, including `$orderby` before `$top`. Expansion page limit with maxPageSize 2 on both entry points, top omitted and `$top=3`, following `<nav>@odata.nextLink` to the native expected children. Second occurrence in the CSDL. Refused fields. |
| S1-05 | Writes refused (405). Digests unchanged after reads, failed sign-ins and a restart. No new files and no SQLite. Identical answers from a fresh instance. |
| S1-06 | TLS with the CA, without it, and at TLS 1.1. Plaintext. 30 parallel cross-file reads. Second instance on another port refused by ownership. Stale continuation across a restart (410). External replacement (destructive). |
| S1-07 | Access/audit/event correlation by `X-Request-Id`. A host.open check per configured file (expected opaque id). One canary per channel (header, body, query literal, unknown option name, path, key, wrong credential), checked in each stream. Malformed native file. Time budget. Length and depth bounds. |

## Notes

- NativeCore and NativeOther have no records yet, so record reads use the public Charts and Flicks copies. Those copies are served through the development-only `devGrantFmodataToFullAccess` override (see `docs/compatibility.md` §5). FileMaker Server would refuse them.
- Rate limits: 10 sign-in failures per minute per (file, account name) and 100 per client address. `--scenario all` stays under the per-address limit. Back-to-back full runs inside one minute can hit it.
- Raw exchanges in `ours/` include response bodies (fixture data only). Request credentials are recorded only as references (`credentials.json#db/key` or `synthetic:<account>`). Any spelling of a credential-bearing header is redacted.
- Number fields holding non-numeric text (Charts Congress `ACLU`, `District` and others) now give a decode error. Scenarios avoid those fields except where they check that error.
