#!/bin/sh
# Reproduces the C1b B0 evidence (evidence/client-function-coverage.json, evidence/client-c1b-cases.json) on copies.
# Run from the repo root after ops/client-cases/run.sh (it needs the CP0 FileMaker XML exports in
# fixtures/runs/cp0-oracle/). Needs Node 26 and the engine checkout at <upstream-reader>/engine.
set -eu
R=fixtures/runs/c1b-b0
S=ops/client-cases
mkdir -p "$R"
for f in Charts Flicks; do
  cp fixtures/inputs/$f.fmp12 "$R/$f.fmp12"
  node --no-warnings $S/c1b-inventory.ts "$R/$f.fmp12" $f "$R/$f.sites.json"
  python3 $S/c1b_xml_calcs.py fixtures/runs/cp0-oracle/$f.xml "$R/$f.xmlcalcs.json"
done
python3 $S/build_c1b.py
for f in Charts Flicks; do node --no-warnings $S/style-gaps.ts "$R/$f.fmp12" $f "$R/$f.stylegaps.json"; done
python3 $S/style_gaps.py "$R" fixtures/runs/cp0-oracle evidence/client-style-gaps.json
shasum -a 256 fixtures/inputs/Charts.fmp12 fixtures/inputs/Flicks.fmp12
