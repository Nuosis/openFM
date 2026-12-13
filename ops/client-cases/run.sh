#!/bin/sh
# Reproduces the CP0 evidence (evidence/client-read-cases.json) from the public inputs, on copies only.
# Run from the repo root. Needs Node 26 and the engine checkout at <upstream-reader>/engine
# (revision 907e8f9; imported read-only). FMDeveloperTool --saveAsXML rewrites its input, so it gets its own copy.
set -eu
R=fixtures/runs/cp0-oracle
S=ops/client-cases
mkdir -p "$R"
for f in Charts Flicks; do
  cp fixtures/inputs/$f.fmp12 "$R/$f-xml.fmp12"
  cp fixtures/inputs/$f.fmp12 "$R/$f-reader.fmp12"
  # Public sample files: Admin with the blank credential.
  runtime/tools/fm26.0.3/bin/FMDeveloperTool --saveAsXML "$R/$f-xml.fmp12" Admin "" -t "$R/$f.xml" -id -q
  node --no-warnings $S/inventory.ts "$R/$f-reader.fmp12" "$R/$f.inventory.json"
done
cp fixtures/originals/NativeCore-schema.fmp12 "$R/NativeCore-copy.fmp12"
cp fixtures/originals/NativeOther-schema.fmp12 "$R/NativeOther-copy.fmp12"
(cd "$R" && node --no-warnings ../../../$S/privs.ts Charts-reader.fmp12 Flicks-reader.fmp12 NativeCore-copy.fmp12 NativeOther-copy.fmp12 > privs.json)
(cd "$R" && node --no-warnings ../../../$S/cases.ts Charts-reader.fmp12 Flicks-reader.fmp12 cases.json)
python3 $S/build_cases.py
# Supplementary listings used while writing docs/client-compatibility.md (stdout only):
#   node --no-warnings $S/extra.ts $R/Charts-reader.fmp12 $R/Flicks-reader.fmp12
#   node --no-warnings $S/formats.ts $R/Charts-reader.fmp12 31 45
#   node --no-warnings $S/a1.ts $R/Flicks-reader.fmp12
#   node --no-warnings $S/nlayouts.ts $R/NativeCore-copy.fmp12 $R/NativeOther-copy.fmp12
shasum -a 256 fixtures/inputs/Charts.fmp12 fixtures/inputs/Flicks.fmp12
