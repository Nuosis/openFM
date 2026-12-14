# Assessment artifacts

Keep new assessment runs outside this checkout, under an explicitly supplied
output directory such as `/Users/server/outputs/fm-rebuild/<run-label>/`.
Reports, screenshots, raw responses, fixture copies, credentials, process
receipts and disposable probes are private run artifacts. They are not product
source and must not be added to Git.

The existing `runs/` directory contains retained December 12–13, 2026 assessment
artifacts. It remains in place so existing report links work. The December 14
checkout audit recorded its file hashes at
`/Users/server/outputs/git-worktree-audit-2026-12-14/fm-rebuild-run-artifacts-manifest.json`.
Ignoring this directory does not remove its files or change assessment verdicts.
Its historical WO-4 R7 plan describes the C2–C4 work already committed in
`981dbf9`, `732f128` and `b2b4a03`.

Put reusable scenarios and tooling in their existing source directories, and
durable plans in `docs/`. An ignored run directory is never a place to leave
unfinished implementation. Close each source change with its commit, upstream
integration and publication evidence; report deployment separately.
