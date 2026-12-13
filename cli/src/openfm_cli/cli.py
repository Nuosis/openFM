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
from .client import OpenFMClient, OpenFMError


def _parse_json_arg(raw: str, label: str) -> Any:
    if raw.startswith("@"):
        p = Path(raw[1:])
        return json.loads(p.read_text(encoding="utf-8"))
    try:
        return json.loads(raw)
    except json.JSONDecodeError as err:
        raise SystemExit(f"Invalid JSON for {label}: {err}") from None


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
    ca_file = args.ca or os.environ.get("OPENFM_CA")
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


def _cmd_serve(args: argparse.Namespace) -> int:
    repo = Path(args.repo).resolve()
    entry = repo / "src" / "server" / "main.ts"
    build = repo / "ops" / "client" / "build.mjs"
    if not entry.exists():
        raise SystemExit(f"Could not find openFM server at {entry}. Pass --repo <path-to-openFM>.")
    if not args.no_build and build.exists():
        subprocess.run(["node", "--no-warnings", str(build)], cwd=repo, check=True)
    cmd = ["node", "--no-warnings", str(entry), "--config", str(Path(args.config).resolve())]
    return subprocess.call(cmd, cwd=repo)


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
    sp_serve = sub.add_parser("serve", help="Build the PWA client and launch a local openFM server")
    sp_serve.add_argument("--repo", default=".", help="Path to openFM repository checkout (default: .)")
    sp_serve.add_argument("--config", default="runtime/config.json", help="Path to server config JSON")
    sp_serve.add_argument("--no-build", action="store_true", help="Skip rebuilding the browser PWA before starting")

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

    return p


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    if args.command == "serve":
        return _cmd_serve(args)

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
