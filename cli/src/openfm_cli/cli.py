"""Command-line entrypoint for `openfm`."""

from __future__ import annotations

import argparse
import getpass
import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

from . import __version__
from .client import OpenFMAdminClient, OpenFMClient, OpenFMError


def _parse_json_arg(raw: str, label: str) -> Any:
    if raw.startswith("@"):
        p = Path(raw[1:])
        return json.loads(p.read_text(encoding="utf-8"))
    try:
        return json.loads(raw)
    except json.JSONDecodeError as err:
        raise SystemExit(f"Invalid JSON for {label}: {err}") from None


def _resolve_repo(explicit_repo: str | None) -> Path:
    candidates: list[Path] = []
    if explicit_repo:
        candidates.append(Path(explicit_repo).expanduser().resolve())
    env_repo = os.environ.get("OPENFM_REPO")
    if env_repo:
        candidates.append(Path(env_repo).expanduser().resolve())
    candidates.append(Path.cwd().resolve())
    # Editable install inside <repo>/cli/src/openfm_cli/cli.py
    pkg_parent = Path(__file__).resolve().parents[3]
    candidates.append(pkg_parent)
    for c in candidates:
        if (c / "src" / "server" / "main.ts").is_file():
            return c
    return Path(explicit_repo or ".").expanduser().resolve()


def _default_ca_file(url: str, explicit_ca: str | None, insecure: bool) -> str | None:
    if insecure or explicit_ca:
        return explicit_ca
    env_ca = os.environ.get("OPENFM_CA")
    if env_ca:
        return env_ca
    lower = url.lower()
    if lower.startswith("https://127.0.0.1") or lower.startswith("https://localhost") or lower.startswith("https://[::1]"):
        state_dir = os.environ.get("OPENFM_LOCAL_STATE_DIR")
        ca = (Path(state_dir).expanduser() if state_dir else Path.home() / ".openfm" / "local") / "tls" / "ca.pem"
        if ca.is_file():
            return str(ca)
    return None


def _make_client(args: argparse.Namespace) -> OpenFMClient:
    url = args.url or os.environ.get("OPENFM_URL") or "https://127.0.0.1:7443"
    db = args.database or os.environ.get("OPENFM_DB")
    if not db:
        raise SystemExit("Database name required (--database / -d or OPENFM_DB)")
    account = args.account or os.environ.get("OPENFM_ACCOUNT") or "Admin"
    password = args.password
    if password is None:
        password = os.environ.get("OPENFM_PASSWORD")
    if password is None:
        if sys.stdin.isatty():
            password = getpass.getpass(f"Password for {account}@{db}: ")
        else:
            password = ""
    ca_file = _default_ca_file(url, args.ca, bool(args.insecure))
    return OpenFMClient(
        base_url=url,
        database=db,
        account=account,
        password=password,
        ca_file=ca_file,
        insecure=bool(args.insecure),
    )


def _emit(data: Any) -> None:
    if isinstance(data, str):
        print(data)
    else:
        print(json.dumps(data, indent=2, ensure_ascii=False))


def _make_admin_client(args: argparse.Namespace) -> OpenFMAdminClient:
    url = args.url or os.environ.get("OPENFM_URL") or "https://127.0.0.1:7443"
    ca_file = _default_ca_file(url, args.ca, bool(args.insecure))
    token = getattr(args, "admin_token", None) or os.environ.get("OPENFM_ADMIN_TOKEN")
    if not token and getattr(args, "token_file", None):
        tf = Path(args.token_file)
        if tf.is_file():
            token = tf.read_text(encoding="utf-8").strip()
    username = (
        getattr(args, "admin_user", None)
        or os.environ.get("OPENFM_ADMIN_USER")
        or args.account
        or "admin"
    )
    cred = getattr(args, "admin_pass", None)
    if cred is None:
        cred = os.environ.get("OPENFM_ADMIN_PASSWORD")
    if cred is None and not token:
        cred = getattr(args, "password", None)
    if cred is None and not token:
        if sys.stdin.isatty():
            cred = getpass.getpass(f"Admin credential for {username}@{url}: ")
        else:
            raise SystemExit("Admin credentials required (--admin-pass / OPENFM_ADMIN_PASSWORD or --admin-token / OPENFM_ADMIN_TOKEN)")
    return OpenFMAdminClient(
        base_url=url,
        username=username,
        cred=cred or "",
        token=token,
        ca_file=ca_file,
        insecure=bool(args.insecure),
    )


def _cmd_admin_init(args: argparse.Namespace) -> int:
    repo = Path(args.repo).resolve()
    entry = repo / "src" / "server" / "admin-init.ts"
    if not entry.exists():
        raise SystemExit(f"Could not find openFM admin-init at {entry}. Pass --repo <path-to-openFM>.")
    cmd = [
        "node",
        "--no-warnings",
        str(entry),
        "--config",
        str(Path(args.config).resolve()),
        "--username",
        args.username,
    ]
    if args.credentials_file:
        cmd.extend(["--credentials-file", str(Path(args.credentials_file).resolve())])
    if args.stdin_cred:
        cmd.append("--password-stdin")
    return subprocess.call(cmd, cwd=repo)


def _cmd_admin(args: argparse.Namespace) -> int:
    if args.admin_cmd == "init":
        return _cmd_admin_init(args)

    try:
        if args.admin_cmd == "login":
            client = _make_admin_client(args)
            res = client.login()
            if args.save_token:
                out_path = Path(args.save_token).expanduser().resolve()
                flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
                fd = os.open(str(out_path), flags, 0o600)
                try:
                    os.fchmod(fd, 0o600)
                    os.write(fd, (str(res["token"]) + "\n").encode("utf-8"))
                finally:
                    os.close(fd)
                _emit({"saved": str(out_path), "tokenType": res.get("tokenType"), "expiresAt": res.get("expiresAt")})
            else:
                _emit(res)
            return 0

        if args.admin_cmd == "logout":
            client = _make_admin_client(args)
            _emit(client.logout())
            return 0

        with _make_admin_client(args) as client:
            if args.admin_cmd == "status":
                _emit(client.status())
            elif args.admin_cmd == "databases":
                if args.name:
                    _emit(client.get_database(args.name))
                else:
                    _emit(client.list_databases())
            elif args.admin_cmd == "upload":
                _emit(
                    client.upload_database(
                        args.file,
                        name=args.name,
                        file_name=args.remote_file,
                        open_db=not args.closed,
                        read_only=bool(args.read_only),
                        replace=bool(args.replace),
                    )
                )
            elif args.admin_cmd == "register":
                _emit(
                    client.register_database(
                        name=args.name,
                        file_name=args.remote_file,
                        open_db=not args.closed,
                        read_only=bool(args.read_only),
                    )
                )
            elif args.admin_cmd == "open":
                _emit(client.open_database(args.name))
            elif args.admin_cmd == "close":
                _emit(client.close_database(args.name))
            elif args.admin_cmd == "readonly":
                _emit(client.set_read_only(args.name, bool(args.on)))
            elif args.admin_cmd == "remove":
                _emit(client.remove_database(args.name, force=bool(args.force), keep_file=bool(args.keep_file)))
    except OpenFMError as err:
        print(f"error: {err}", file=sys.stderr)
        return 1
    return 0


def _cmd_serve(args: argparse.Namespace) -> int:
    repo = _resolve_repo(args.repo)
    entry = repo / "src" / "server" / "main.ts"
    build = repo / "ops" / "client" / "build.mjs"
    if not entry.exists():
        raise SystemExit(f"Could not find openFM server at {entry}. Pass --repo <path-to-openFM>.")
    if not args.no_build and build.exists():
        subprocess.run(["node", "--no-warnings", str(build)], cwd=repo, check=True)
    target = getattr(args, "target", None) or getattr(args, "file", None)
    if target:
        cmd = ["node", "--no-warnings", str(entry), "--file", str(Path(target).expanduser().resolve())]
        if getattr(args, "port", None) is not None:
            cmd.extend(["--port", str(args.port)])
        if getattr(args, "host", None):
            cmd.extend(["--host", args.host])
        if getattr(args, "read_only", False):
            cmd.append("--read-only")
        if getattr(args, "name", None):
            cmd.extend(["--name", args.name])
        if getattr(args, "state_dir", None):
            cmd.extend(["--state-dir", str(Path(args.state_dir).expanduser().resolve())])
    else:
        cmd = ["node", "--no-warnings", str(entry), "--config", str(Path(args.config).expanduser().resolve())]
    return subprocess.call(cmd, cwd=repo)


def _cmd_new(args: argparse.Namespace) -> int:
    repo = _resolve_repo(args.repo)
    entry = repo / "src" / "server" / "new-file.ts"
    if not entry.exists():
        raise SystemExit(f"Could not find openFM new-file tool at {entry}. Pass --repo <path-to-openFM>.")
    out_path = str(Path(args.output).expanduser().resolve())
    cmd = ["node", "--no-warnings", str(entry), out_path]
    if args.table:
        cmd.extend(["--table", args.table])
    if args.force:
        cmd.append("--force")
    proc = subprocess.run(cmd, cwd=repo, capture_output=True, text=True)
    if proc.returncode != 0:
        if proc.stderr:
            print(proc.stderr.strip(), file=sys.stderr)
        return proc.returncode
    created_path = out_path
    try:
        info = json.loads(proc.stdout)
        created_path = str(info.get("path", out_path))
        _emit(info)
    except json.JSONDecodeError:
        if proc.stdout:
            print(proc.stdout.strip())
    if args.serve:
        serve_args = argparse.Namespace(
            repo=str(repo),
            target=created_path,
            file=None,
            config=None,
            port=args.port,
            host=args.host,
            read_only=False,
            name=None,
            state_dir=args.state_dir,
            no_build=args.no_build,
        )
        return _cmd_serve(serve_args)
    return 0


def _cmd_init(args: argparse.Namespace) -> int:
    repo = _resolve_repo(args.repo)
    script = repo / "src" / "server" / "init-workspace.ts"
    if not script.exists():
        raise SystemExit(f"Could not find openFM init script at {script}. Pass --repo <path-to-openFM>.")
    target = str(Path(args.dir or ".").expanduser().resolve())
    cmd = ["node", "--no-warnings", str(script), target]
    if args.force:
        cmd.append("--force")
    return subprocess.run(cmd, cwd=repo).returncode


def _cmd_branch(args: argparse.Namespace) -> int:
    raw_args = list(args.branch_args or [])
    explicit_repo: str | None = args.repo
    forwarded: list[str] = []
    i = 0
    while i < len(raw_args):
        tok = raw_args[i]
        if tok == "--repo" and i + 1 < len(raw_args):
            explicit_repo = raw_args[i + 1]
            i += 2
            continue
        if tok.startswith("--repo="):
            explicit_repo = tok.split("=", 1)[1]
            i += 1
            continue
        forwarded.append(tok)
        i += 1
    repo = _resolve_repo(explicit_repo)
    script = repo / "src" / "server" / "branch-cli.ts"
    if not script.exists():
        raise SystemExit(f"Could not find openFM branch tool at {script}. Pass --repo <path-to-openFM>.")
    cmd = ["node", "--no-warnings", str(script), *forwarded]
    return subprocess.run(cmd).returncode


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="openfm",
        description="openFM CLI — interact with native .fmp12 openFM servers over HTTPS (OData v4, Client API, MCP).",
    )
    p.add_argument("--version", action="version", version=f"openfm {__version__}")
    p.add_argument("-u", "--url", help="openFM server base URL (env: OPENFM_URL, default: https://127.0.0.1:7443)")
    p.add_argument("-d", "--database", help="Hosted database name (env: OPENFM_DB)")
    p.add_argument("-a", "--account", help="Native FileMaker account name (env: OPENFM_ACCOUNT, default: Admin)")
    p.add_argument("-p", "--password", help="Account password (env: OPENFM_PASSWORD; prompts if interactive)")
    p.add_argument("--ca", help="Path to TLS CA PEM bundle (env: OPENFM_CA)")
    p.add_argument("-k", "--insecure", action="store_true", help="Skip TLS certificate verification (local dev only)")

    sub = p.add_subparsers(dest="command", required=True)

    # serve
    sp_serve = sub.add_parser("serve", help="Build the PWA client and launch a local openFM server (supports a local .fmp12 file, directory, or --config)")
    sp_serve.add_argument("target", nargs="?", help="Optional path to a local unhosted .fmp12 file or directory of .fmp12 files (zero-config loopback mode)")
    sp_serve.add_argument("--file", help="Path to a local unhosted .fmp12 file or directory (alias for positional target)")
    sp_serve.add_argument("--repo", default=None, help="Path to openFM repository checkout (auto-detected if omitted)")
    sp_serve.add_argument("--config", default="runtime/config.json", help="Path to server config JSON (used when no local file/dir target is given)")
    sp_serve.add_argument("--port", type=int, help="Loopback HTTPS port for local file mode (default: 7443)")
    sp_serve.add_argument("--host", help="Loopback host for local file mode (default: 127.0.0.1)")
    sp_serve.add_argument("--name", help="Database name override when serving a single local .fmp12 file")
    sp_serve.add_argument("--read-only", action="store_true", help="Serve local file(s) in read-only mode")
    sp_serve.add_argument("--state-dir", help="State directory for local TLS certs and logs (default: ~/.openfm/local)")
    sp_serve.add_argument("--no-build", action="store_true", help="Skip rebuilding the browser PWA before starting")

    # new
    sp_new = sub.add_parser("new", help="Create a new blank, valid native .fmp12 file")
    sp_new.add_argument("output", help="Destination path for the new .fmp12 file (e.g. ./MyApp.fmp12)")
    sp_new.add_argument("--table", help="Starter base table and layout name (default: Main)")
    sp_new.add_argument("--force", "-f", action="store_true", help="Overwrite destination file if it already exists")
    sp_new.add_argument("--serve", action="store_true", help="Immediately serve the newly created file with openfm serve")
    sp_new.add_argument("--port", type=int, help="Loopback HTTPS port when using --serve (default: 7443)")
    sp_new.add_argument("--host", help="Loopback host when using --serve (default: 127.0.0.1)")
    sp_new.add_argument("--state-dir", help="State directory for local TLS certs and logs when using --serve")
    sp_new.add_argument("--no-build", action="store_true", help="Skip rebuilding the browser PWA when using --serve")
    sp_new.add_argument("--repo", default=None, help="Path to openFM repository checkout (auto-detected if omitted)")

    sp_init = sub.add_parser("init", help="Initialize a .openfm/ workspace (preferences.json, context.md, .gitignore)")
    sp_init.add_argument("dir", nargs="?", default=".", help="Project directory to initialize (default: current directory)")
    sp_init.add_argument("--force", "-f", action="store_true", help="Overwrite existing .openfm files")
    sp_init.add_argument("--repo", default=None, help="Path to openFM repository checkout (auto-detected if omitted)")

    # branch (Dev on openFM, Promote to FMS)
    sp_branch = sub.add_parser(
        "branch",
        add_help=False,
        help="Manage openFM dev branches targeting FileMaker Server (link, list, unlink, diff, verify, export, promote)",
    )
    sp_branch.add_argument("--repo", default=None, help="Path to openFM repository checkout (auto-detected if omitted)")
    sp_branch.add_argument("branch_args", nargs=argparse.REMAINDER)

    # capabilities / schema / layouts / scripts
    sub.add_parser("capabilities", help="Inspect server and principal capabilities")
    sub.add_parser("schema", help="Inspect authorized native tables, fields, occurrences, relationships, and layouts")

    sp_lay = sub.add_parser("layouts", help="List layouts or describe one layout's render model")
    sp_lay.add_argument("--describe", type=int, metavar="LAYOUT_ID", help="Return full render model for LAYOUT_ID")

    sub.add_parser("scripts", help="List native scripts (requires design admission)")

    # query
    sp_q = sub.add_parser("query", help="Query records in a layout context with optional find/sort")
    sp_q.add_argument("layout_id", type=int, help="Target layout ID")
    sp_q.add_argument("--find", help="Find request JSON (or @file.json)")
    sp_q.add_argument("--sort", help="Sort keys JSON array (or @file.json)")
    sp_q.add_argument("--page-size", type=int, default=25, help="Records per page (default: 25)")

    # record CRUD
    sp_rec = sub.add_parser("record", help="Create, update, or delete native records")
    rec_sub = sp_rec.add_subparsers(dest="record_cmd", required=True)

    rc_create = rec_sub.add_parser("create", help="Create a record in a native table")
    rc_create.add_argument("--table-id", type=int, required=True)
    rc_create.add_argument("--values", required=True, help="JSON object of field names/IDs to values (or @file.json)")
    rc_create.add_argument("--tx-id", help="Optional idempotency transactionId")

    rc_update = rec_sub.add_parser("update", help="Update an existing native record")
    rc_update.add_argument("--table-id", type=int, required=True)
    rc_update.add_argument("--record-id", type=int, required=True)
    rc_update.add_argument("--values", required=True, help="JSON object of fields to update (or @file.json)")
    rc_update.add_argument("--expected-mod-id", type=int, help="Optimistic concurrency expectedModId")
    rc_update.add_argument("--tx-id", help="Optional idempotency transactionId")

    rc_delete = rec_sub.add_parser("delete", help="Delete an existing native record")
    rc_delete.add_argument("--table-id", type=int, required=True)
    rc_delete.add_argument("--record-id", type=int, required=True)
    rc_delete.add_argument("--expected-mod-id", type=int, help="Optimistic concurrency expectedModId")
    rc_delete.add_argument("--tx-id", help="Optional idempotency transactionId")

    # run-button
    sp_btn = sub.add_parser("run-button", help="Execute a native Perform Script button on a layout")
    sp_btn.add_argument("layout_id", type=int)
    sp_btn.add_argument("object_id", type=int)
    sp_btn.add_argument("--record-id", type=int)
    sp_btn.add_argument("--expected-mod-id", type=int)
    sp_btn.add_argument("--tx-id")

    # design (native .fmp12 schema / calc / script / layout writes)
    sp_des = sub.add_parser("design", help="Author native .fmp12 schema, calculations, scripts, and layout objects")
    des_sub = sp_des.add_subparsers(dest="design_cmd", required=True)

    d_apply = des_sub.add_parser("apply", help="Apply an atomic multi-operation design transaction (JSON array or @file.json)")
    d_apply.add_argument("operations", help="JSON array of operations (or @file.json)")
    d_apply.add_argument("--expected-generation", type=int)
    d_apply.add_argument("--tx-id")

    d_field = des_sub.add_parser("add-field", help="Add a scalar text/number field to a native table")
    d_field.add_argument("--table-id", type=int, required=True)
    d_field.add_argument("--name", required=True)
    d_field.add_argument("--type", choices=["text", "number"], default="text")
    d_field.add_argument("--index", choices=["none", "minimal", "all"], default="none")
    d_field.add_argument("--required", action="store_true")
    d_field.add_argument("--unique", action="store_true")
    d_field.add_argument("--tx-id")

    d_calc = des_sub.add_parser("add-calc", help="Add an unstored native calculation field (compiled to k4/k5/k6)")
    d_calc.add_argument("--table-id", type=int, required=True)
    d_calc.add_argument("--context-occurrence-id", type=int, required=True)
    d_calc.add_argument("--name", required=True)
    d_calc.add_argument("--formula", required=True)
    d_calc.add_argument("--result-type", choices=["text", "number"], default="text")
    d_calc.add_argument("--tx-id")

    d_script = des_sub.add_parser("add-script", help="Create a native straight-line script")
    d_script.add_argument("--name", required=True)
    d_script.add_argument("--steps", required=True, help="JSON array of supported steps (or @file.json)")
    d_script.add_argument("--tx-id")

    # odata
    sp_od = sub.add_parser("odata", help="Send a direct authenticated OData v4 request")
    sp_od.add_argument("method", choices=["GET", "POST", "PATCH", "DELETE", "get", "post", "patch", "delete"])
    sp_od.add_argument("path", help="OData path relative to /fmi/odata/v4/<database> (e.g. '/$metadata' or '/Parents')")
    sp_od.add_argument("--data", help="JSON request body (or @file.json)")
    sp_od.add_argument("--if-match", help='Optional If-Match ETag header (e.g. \'W/"0"\')')
    sp_od.add_argument("--tx-id", help="Optional X-Transaction-Id header")

    # mcp
    sp_mcp = sub.add_parser("mcp", help="List or invoke MCP tools directly")
    mcp_sub = sp_mcp.add_subparsers(dest="mcp_cmd", required=True)
    mcp_sub.add_parser("tools", help="List available MCP tools for the authenticated account")
    m_call = mcp_sub.add_parser("call", help="Invoke an MCP tool by name")
    m_call.add_argument("tool_name")
    m_call.add_argument("--args", default="{}", help="Tool arguments JSON object (or @file.json)")

    # admin (Server Admin API /fmi/admin/api/v2)
    sp_adm = sub.add_parser("admin", help="Administer a remote or local openFM server (/fmi/admin/api/v2)")
    sp_adm.add_argument("--admin-user", help="Server admin username (env: OPENFM_ADMIN_USER, default: admin)")
    sp_adm.add_argument("--admin-pass", help="Server admin credential (env: OPENFM_ADMIN_PASSWORD)")
    sp_adm.add_argument("--admin-token", help="Pre-authenticated admin JWT token (env: OPENFM_ADMIN_TOKEN)")
    sp_adm.add_argument("--token-file", help="Path to a 0600 file containing a saved admin JWT token")
    adm_sub = sp_adm.add_subparsers(dest="admin_cmd", required=True)

    a_init = adm_sub.add_parser("init", help="Bootstrap or rotate local server admin credentials (0600 scrypt file)")
    a_init.add_argument("--repo", default=".", help="Path to openFM repository checkout (default: .)")
    a_init.add_argument("--config", default="runtime/config.json", help="Path to server config JSON")
    a_init.add_argument("--username", required=True, help="Administrator username")
    a_init.add_argument("--credentials-file", help="Override admin credentials file path")
    a_init.add_argument("--password-stdin", dest="stdin_cred", action="store_true", help="Read admin credential from stdin")

    a_login = adm_sub.add_parser("login", help="Authenticate and obtain a short-lived admin JWT token")
    a_login.add_argument("--save-token", help="Save the issued JWT token to a 0600 file instead of printing it")

    adm_sub.add_parser("logout", help="Revoke an active admin JWT token")
    adm_sub.add_parser("status", help="Inspect server health, uptime, and database counts")

    a_dbs = adm_sub.add_parser("databases", help="List hosted databases or inspect one database")
    a_dbs.add_argument("--name", help="Optional single database name to inspect")

    a_up = adm_sub.add_parser("upload", help="Upload a local .fmp12 file to the server and optionally host it")
    a_up.add_argument("file", help="Path to local .fmp12 file")
    a_up.add_argument("--name", help="Database name on the server (defaults to local filename stem)")
    a_up.add_argument("--file", dest="remote_file", help="Remote filename or <subdir>/<name>.fmp12 in hostingRoot (defaults to local basename)")
    a_up.add_argument("--closed", action="store_true", help="Upload in CLOSED state without opening immediately")
    a_up.add_argument("--read-only", action="store_true", help="Mark the uploaded database read-only")
    a_up.add_argument("--replace", action="store_true", help="Replace an existing database after validating the uploaded file")

    a_reg = adm_sub.add_parser("register", help="Register an .fmp12 file already placed in hostingRoot (e.g. via SSH/rsync)")
    a_reg.add_argument("--name", required=True, help="Database name on the server")
    a_reg.add_argument("--file", dest="remote_file", required=True, help="Relative .fmp12 path (<name>.fmp12 or <subdir>/<name>.fmp12) inside hostingRoot")
    a_reg.add_argument("--closed", action="store_true", help="Register in CLOSED state without opening immediately")
    a_reg.add_argument("--read-only", action="store_true", help="Mark the registered database read-only")

    a_open = adm_sub.add_parser("open", help="Open/host a closed database")
    a_open.add_argument("name", help="Database name")

    a_close = adm_sub.add_parser("close", help="Close/unhost an open database safely")
    a_close.add_argument("name", help="Database name")

    a_ro = adm_sub.add_parser("readonly", help="Toggle per-database read-only mode live")
    a_ro.add_argument("name", help="Database name")
    ro_grp = a_ro.add_mutually_exclusive_group(required=True)
    ro_grp.add_argument("--on", action="store_true", help="Enable read-only mode")
    ro_grp.add_argument("--off", action="store_true", help="Disable read-only mode")

    a_rm = adm_sub.add_parser("remove", help="Remove a database from the server")
    a_rm.add_argument("name", help="Database name")
    a_rm.add_argument("--force", action="store_true", help="Close the database automatically before removing")
    a_rm.add_argument("--keep-file", action="store_true", help="Unregister from config without deleting the .fmp12 file")

    return p


def main(argv: list[str] | None = None) -> int:
    raw = list(sys.argv[1:] if argv is None else argv)
    # Forward `openfm branch ...` directly so leading flags like `--help` / `-h`
    # reach src/server/branch-cli.ts instead of failing argparse.REMAINDER.
    global_val_flags = {"-u", "--url", "-d", "--database", "-a", "--account", "-p", "--password", "--ca"}
    global_bool_flags = {"-k", "--insecure"}
    idx = 0
    while idx < len(raw):
        tok = raw[idx]
        if tok in global_val_flags:
            idx += 2
            continue
        if any(tok.startswith(f + "=") for f in global_val_flags):
            idx += 1
            continue
        if tok in global_bool_flags:
            idx += 1
            continue
        if tok == "branch":
            return _cmd_branch(argparse.Namespace(repo=None, branch_args=raw[idx + 1 :]))
        break

    parser = build_parser()
    args = parser.parse_args(raw)

    if args.command == "serve":
        return _cmd_serve(args)
    if args.command == "new":
        return _cmd_new(args)
    if args.command == "init":
        return _cmd_init(args)
    if args.command == "branch":
        return _cmd_branch(args)
    if args.command == "admin":
        return _cmd_admin(args)

    client = _make_client(args)
    try:
        if args.command == "capabilities":
            _emit(client.mcp_call("get_capabilities"))
        elif args.command == "schema":
            _emit(client.mcp_call("inspect_schema"))
        elif args.command == "layouts":
            if args.describe is not None:
                _emit(client.mcp_call("describe_layout", {"layoutId": args.describe}))
            else:
                _emit(client.mcp_call("list_layouts"))
        elif args.command == "scripts":
            _emit(client.mcp_call("list_scripts"))
        elif args.command == "query":
            qargs: dict[str, Any] = {"layoutId": args.layout_id, "pageSize": args.page_size}
            if args.find:
                qargs["find"] = _parse_json_arg(args.find, "--find")
            if args.sort:
                qargs["sort"] = _parse_json_arg(args.sort, "--sort")
            _emit(client.mcp_call("query_records", qargs))
        elif args.command == "record":
            if args.record_cmd == "create":
                body: dict[str, Any] = {
                    "tableId": args.table_id,
                    "values": _parse_json_arg(args.values, "--values"),
                }
                if args.tx_id:
                    body["transactionId"] = args.tx_id
                _emit(client.mcp_call("create_record", body))
            elif args.record_cmd == "update":
                body = {
                    "tableId": args.table_id,
                    "recordId": args.record_id,
                    "values": _parse_json_arg(args.values, "--values"),
                }
                if args.expected_mod_id is not None:
                    body["expectedModId"] = args.expected_mod_id
                if args.tx_id:
                    body["transactionId"] = args.tx_id
                _emit(client.mcp_call("update_record", body))
            elif args.record_cmd == "delete":
                body = {"tableId": args.table_id, "recordId": args.record_id}
                if args.expected_mod_id is not None:
                    body["expectedModId"] = args.expected_mod_id
                if args.tx_id:
                    body["transactionId"] = args.tx_id
                _emit(client.mcp_call("delete_record", body))
        elif args.command == "run-button":
            _emit(
                client.run_button(
                    args.layout_id,
                    args.object_id,
                    record_id=args.record_id,
                    expected_mod_id=args.expected_mod_id,
                    transaction_id=args.tx_id,
                )
            )
        elif args.command == "design":
            if args.design_cmd == "apply":
                dargs: dict[str, Any] = {"operations": _parse_json_arg(args.operations, "operations")}
                if args.expected_generation is not None:
                    dargs["expectedGeneration"] = args.expected_generation
                if args.tx_id:
                    dargs["transactionId"] = args.tx_id
                _emit(client.mcp_call("apply_design_transaction", dargs))
            elif args.design_cmd == "add-field":
                dargs = {
                    "tableId": args.table_id,
                    "name": args.name,
                    "type": args.type,
                    "index": args.index,
                }
                if args.required:
                    dargs["required"] = True
                if args.unique:
                    dargs["unique"] = True
                if args.tx_id:
                    dargs["transactionId"] = args.tx_id
                _emit(client.mcp_call("add_field", dargs))
            elif args.design_cmd == "add-calc":
                dargs = {
                    "tableId": args.table_id,
                    "contextOccurrenceId": args.context_occurrence_id,
                    "name": args.name,
                    "resultType": args.result_type,
                    "formula": args.formula,
                }
                if args.tx_id:
                    dargs["transactionId"] = args.tx_id
                _emit(client.mcp_call("set_field_calculation", dargs))
            elif args.design_cmd == "add-script":
                dargs = {
                    "name": args.name,
                    "steps": _parse_json_arg(args.steps, "--steps"),
                }
                if args.tx_id:
                    dargs["transactionId"] = args.tx_id
                _emit(client.mcp_call("upsert_script", dargs))
        elif args.command == "odata":
            body = _parse_json_arg(args.data, "--data") if args.data else None
            status, headers, data = client.odata(
                args.method,
                args.path,
                body=body,
                if_match=args.if_match,
                transaction_id=args.tx_id,
            )
            if data is None:
                _emit({"status": status, "etag": headers.get("etag"), "txId": headers.get("x-transaction-id")})
            else:
                _emit(data)
        elif args.command == "mcp":
            if args.mcp_cmd == "tools":
                _emit(client.mcp_tools())
            elif args.mcp_cmd == "call":
                _emit(client.mcp_call(args.tool_name, _parse_json_arg(args.args, "--args")))
    except OpenFMError as err:
        print(f"error: {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
