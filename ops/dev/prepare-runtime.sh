#!/bin/sh
# Prepare an ignored local runtime: hosting root with copies of the fixtures, a self-signed CA + server
# certificate for 127.0.0.1/localhost, a log-identity key and runtime/config.json. Idempotent; never touches
# fixtures/originals except to copy from them.
set -eu
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
RT="$ROOT/runtime"
HOSTING="$RT/hosting"
TLS="$RT/tls"
mkdir -p "$HOSTING" "$TLS" "$RT/logs"
chmod 700 "$TLS"

copy() { # src name
  if [ ! -f "$HOSTING/$2" ]; then cp "$1" "$HOSTING/$2"; chmod 444 "$HOSTING/$2"; fi
}
copy "$ROOT/fixtures/originals/NativeCore-schema.fmp12" NativeCore.fmp12
copy "$ROOT/fixtures/originals/NativeOther-schema.fmp12" NativeOther.fmp12
copy "$ROOT/fixtures/inputs/Charts.fmp12" Charts.fmp12
copy "$ROOT/fixtures/inputs/Flicks.fmp12" Flicks.fmp12
# Generated C1b security fixtures (FX1/FX2, label generated-schema): no development overrides.
copy "$ROOT/fixtures/originals/PortalSec-schema.fmp12" PortalSec.fmp12
copy "$ROOT/fixtures/originals/PortalIso-schema.fmp12" PortalIso.fmp12
# FX3b: Charts with fmapp granted to [Full Access] by FMUpgradeTool (stored-calculation fidelity only; no overrides).
copy "$ROOT/fixtures/originals/Charts-fmapp.fmp12" Charts-fmapp.fmp12
# FileMaker-authored records (label fms21-authored-records, evidence/oracle/fms21): no development overrides.
copy "$ROOT/fixtures/originals/NativeCore-fms-populated.fmp12" NativeCore-fms-populated.fmp12
copy "$ROOT/fixtures/originals/PortalSec-fms-populated.fmp12" PortalSec-fms-populated.fmp12

if [ ! -f "$TLS/ca.pem" ]; then
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 825 \
    -subj "/CN=fm-rebuild local dev CA" -keyout "$TLS/ca-key.pem" -out "$TLS/ca.pem" \
    -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" 2>/dev/null
fi
if [ ! -f "$TLS/server.pem" ]; then
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=localhost" \
    -keyout "$TLS/server-key.pem" -out "$TLS/server.csr" 2>/dev/null
  printf 'subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n' > "$TLS/server.ext"
  openssl x509 -req -in "$TLS/server.csr" -CA "$TLS/ca.pem" -CAkey "$TLS/ca-key.pem" -CAcreateserial \
    -days 397 -extfile "$TLS/server.ext" -out "$TLS/server.pem" 2>/dev/null
  rm -f "$TLS/server.csr" "$TLS/server.ext"
fi
chmod 600 "$TLS"/*-key.pem
[ -f "$RT/log-id.key" ] || { openssl rand -hex 32 > "$RT/log-id.key"; chmod 600 "$RT/log-id.key"; }

if [ ! -f "$RT/config.json" ]; then
cat > "$RT/config.json" <<JSON
{
  "listen": { "host": "127.0.0.1", "port": 7443 },
  "tls": { "cert": "$TLS/server.pem", "key": "$TLS/server-key.pem" },
  "logs": { "dir": "$RT/logs", "idKeyFile": "$RT/log-id.key" },
  "limits": { "requestMs": 10000, "maxPageSize": 10000, "defaultPageSize": 1000, "maxFilterChars": 8192 },
  "hostingRoot": "$HOSTING",
  "databases": [
    { "name": "NativeCore", "file": "NativeCore.fmp12" },
    { "name": "NativeOther", "file": "NativeOther.fmp12" },
    { "name": "Charts", "file": "Charts.fmp12", "devGrantFmodataToFullAccess": true, "devGrantClientToFullAccess": true },
    { "name": "Flicks", "file": "Flicks.fmp12", "devGrantFmodataToFullAccess": true, "devGrantClientToFullAccess": true },
    { "name": "PortalSec", "file": "PortalSec.fmp12" },
    { "name": "PortalIso", "file": "PortalIso.fmp12" },
    { "name": "Charts-fmapp", "file": "Charts-fmapp.fmp12" },
    { "name": "NativeCore-fms-populated", "file": "NativeCore-fms-populated.fmp12" },
    { "name": "PortalSec-fms-populated", "file": "PortalSec-fms-populated.fmp12" }
  ]
}
JSON
fi
# Existing configs: add the generated fixtures once (no overrides).
python3 - "$RT/config.json" <<'PY2'
import json, sys
p = sys.argv[1]; c = json.load(open(p)); names = {d['name'] for d in c['databases']}
for n in ('PortalSec', 'PortalIso', 'Charts-fmapp', 'NativeCore-fms-populated', 'PortalSec-fms-populated'):
    if n not in names: c['databases'].append({'name': n, 'file': f'{n}.fmp12'})
json.dump(c, open(p, 'w'), indent=1)
PY2
echo "runtime ready: $RT (CA: $TLS/ca.pem)"
