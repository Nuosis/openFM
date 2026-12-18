# openfm CLI

Command-line client for **[openFM](https://github.com/Nuosis/openFM)** — query, edit records, execute native Perform Script layout buttons, invoke OData v4 / MCP endpoints, and author atomic native `.fmp12` schema, calculation, script, and layout changes over HTTPS.

- **Zero runtime dependencies** (pure Python 3.10+ standard library)
- **Native HTTPS & TLS verification** (supports system trust store and custom dev CA bundles via `--ca` / `OPENFM_CA`)
- **Full channel coverage:** MCP JSON-RPC (`Bearer` agent tokens), Client API v1 sessions (cookie + CSRF for `/scripts/run-button`), and OData v4 (`Basic` auth)
- **Machine-friendly JSON output** and `@file.json` input support for CI/automation pipelines

---

## Installation

### From PyPI

```bash
pip install openfm
# or run without installing globally:
uvx openfm --help
```

### From a local checkout

```bash
pip install ./cli
```

### Publishing a new release to PyPI

Build and publish directly from the repo root using `uv` (no GitHub Actions required):

```bash
uv build cli
UV_PUBLISH_TOKEN="<pypi-token>" uv publish cli/dist/*
```

---

## Configuration & Authentication

Pass connection flags directly or set environment variables once per shell:

| Flag | Environment Variable | Default | Description |
|---|---|---|---|
| `-u`, `--url` | `OPENFM_URL` | `https://127.0.0.1:7443` | openFM HTTPS server origin |
| `-d`, `--database` | `OPENFM_DB` | *(required)* | Hosted `.fmp12` database name |
| `-a`, `--account` | `OPENFM_ACCOUNT` | `Admin` | Native FileMaker account name |
| `-p`, `--password` | `OPENFM_PASSWORD` | *(prompts if TTY)* | Native account password |
| `--ca` | `OPENFM_CA` | *(system trust)* | Path to PEM CA certificate bundle |
| `-k`, `--insecure` | — | `false` | Skip TLS certificate verification (local dev only) |

> **Security:** Prefer `OPENFM_PASSWORD` or interactive TTY prompting over passing `-p` on the command line so credentials never appear in shell history or process lists.

```bash
export OPENFM_URL="https://127.0.0.1:7443"
export OPENFM_DB="PortalSec"
export OPENFM_ACCOUNT="Admin"
export OPENFM_CA="runtime/tls/ca.pem"
```

---

## Usage Examples

### Create a blank `.fmp12` file and serve local unhosted files

```bash
# Create a new blank, valid native .fmp12 file (Admin / blank password, Main table + layout)
openfm new ./MyApp.fmp12
# Or customize the starter table/layout name and launch immediately:
openfm new ./MyApp.fmp12 --table Projects --serve

# Serve any local unhosted .fmp12 file (or folder of .fmp12 files) with zero config:
openfm serve ./MyApp.fmp12

# Or start a server with an explicit runtime config:
openfm serve --repo /path/to/openFM --config runtime/config.json
```

### Inspect capabilities, schema, layouts, and scripts

```bash
openfm capabilities
openfm schema
openfm layouts
openfm layouts --describe 2
openfm scripts
```

### Query records in a layout context

```bash
openfm query 2 --page-size 10
openfm query 2 --find '{"requests":[{"criteria":[{"fieldId":3,"value":"==Parent One"}]}]}'
openfm query 2 --sort '[{"occurrenceId":130,"fieldId":3,"direction":"asc"}]'
```

### Create, update, and delete native records

```bash
# Create a record
openfm record create --table-id 130 --values '{"Name":"Acme Corp","Status":"draft"}'

# Update with optimistic concurrency and idempotency key
openfm record update --table-id 130 --record-id 1 --expected-mod-id 0 \
  --tx-id cli-upd-1 --values '{"Status":"review"}'

# Delete a record
openfm record delete --table-id 130 --record-id 20 --expected-mod-id 0
```

### Execute a native Perform Script button

```bash
openfm run-button 2 6 --record-id 1 --expected-mod-id 1
```

### Author native `.fmp12` schema, calculations, scripts, and atomic batches

*(Requires a native `[Full Access]` account with design admission.)*

```bash
# Add a field
openfm design add-field --table-id 130 --name Status --type text

# Add an unstored native calculation (compiled to k4/k5/k6)
openfm design add-calc --table-id 130 --context-occurrence-id 130 \
  --name StatusUpper --formula 'Upper(Status)'

# Add a straight-line script
openfm design add-script --name MarkApproved --steps '[
  {"type":"set_field","occurrenceId":130,"fieldId":5,"valueFormula":"\"APPROVED\""},
  {"type":"commit_records","noDialog":true},
  {"type":"show_custom_dialog","titleFormula":"\"Approved\"","messageFormula":"\"Status is now \" & Status"},
  {"type":"exit_script","resultFormula":"\"OK\""}
]'

# Apply an atomic multi-operation batch from a file (with $handle references)
openfm design apply @design-batch.json --expected-generation 1 --tx-id release-v1
```

### Dev on openFM, Promote to FMS (`openfm branch`)

```bash
# Link a local openFM .fmp12 dev file to a production FileMaker Server target
openfm branch link ./CRMDev.fmp12 --host fms.example.com --database ProductionCRM

# Inspect schema/script/layout diff and run the pre-promotion gate (0 bad blocks)
openfm branch diff CRMDev
openfm branch verify CRMDev

# Export a verified clone with SHA-256 receipt (for OttoFMS or manual FMDataMigration)
openfm branch export CRMDev --out ./release/ProductionCRM.fmp12

# Or execute the 7-step atomic FMDataMigration + official Admin API v2 promotion
FMS_ADMIN_PASSWORD=... FMS_SRC_PASSWORD=... \
  openfm branch promote CRMDev \
    --prod-file "/Library/FileMaker Server/Data/Databases/ProductionCRM.fmp12" \
    --admin-user admin --src-account Admin

# Unlink when done (preserves the .fmp12 file on disk)
openfm branch unlink CRMDev
```

### Direct OData v4 & MCP calls

```bash
# OData v4 GET / PATCH with ETag concurrency
openfm odata GET '/$metadata'
openfm odata GET '/Parents(1)?$select=Name,Status&$expand=Notes'
openfm odata PATCH '/Parents(1)' --if-match 'W/"0"' --data '{"Status":"APPROVED"}'

# Raw MCP discovery and tool calls
openfm mcp tools
openfm mcp call inspect_schema
openfm mcp call describe_layout --args '{"layoutId":2}'
```

---

## License

MIT — see [`LICENSE`](LICENSE).
