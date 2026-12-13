# FileMaker rebuild — scope

Status: **active** (server scope decided by Marcus 2026-12-10)

## Goal
Open and serve native `.fmp12` files with our own server and client, so that people and agents can work on a file at the database, logic and UI layers. The file must stay native `.fmp12`: no conversion to another format, and real FileMaker Pro must still open it afterward without errors.

## Fixed by Marcus (2026-12-10)
- Client: open `.fmp12`; programmatic access to data, logic (calcs/scripts) and UI (layouts). No WYSIWYG layout editing. Layouts may render with web tech.
- Server: serve `.fmp12` files securely; OData; logging. Remote management (Admin Console equivalent) is out of scope.
- Reuse the work already started on the MacBook.
- Build order: server features first, then client features.

## Shared foundation (both server and client need it)
1. **fmp12 storage engine**: block/sector layout, the internal path/B-tree index, transactional writes that real FileMaker accepts.
2. **Catalog**: tables, fields (types, options, auto-enter, validation), table occurrences, relationships, value lists, accounts/privilege sets, custom functions.
3. **Record I/O**: read/write records, container references, indexes kept consistent.
4. **Calculation engine**: tokenized calc decode plus evaluator for the function set the target files use.
5. **Script engine** (client logic layer, and server-side scripts if chosen).
6. **Layout decoder**: layout objects to a JSON model that a web renderer can draw.

## Server candidates
| Feature | Proposed | Notes |
|---|---|---|
| Host multiple `.fmp12` files, open/close, single-writer consistency | Core | |
| TLS, auth against the file's own accounts, privilege-set enforcement | Core | "served securely" |
| OData v4 (`$metadata`, query, CRUD) matching `/fmi/odata/v4/{db}` | Core | FileMaker-MCP already speaks this route |
| Access, event and audit logging | Core | |
| FileMaker Data API (REST) | Out | Marcus 2026-12-10 |
| FileMaker Pro/Go wire protocol (port 5003) | Out | Marcus 2026-12-10 |
| Server-side scripts and schedules | Nice-to-have, after core | Marcus 2026-12-10; depends on the script engine |
| Scheduled backups | Out | Marcus 2026-12-10 |
| Admin Console / remote management, WebDirect, ODBC/ESS, Custom Web Publishing | Out | |

## RE materials on this host (local-host)
- FileMaker Server 21 install: `/Library/FileMaker Server` (`fmserverd`, `fmodata`, `FMDeveloperTool`, `fmsadmin` and others).
- FileMaker Pro.app.
- Hosted files in `/Library/FileMaker Server/Data/Databases`, e.g. `SampleApp.fmp12`, `ServiceApp.fmp12`, `Sample/`. Work only on copies.
