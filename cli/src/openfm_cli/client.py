"""Zero-dependency HTTPS client for openFM (OData v4, Client API v1, and MCP JSON-RPC)."""

from __future__ import annotations

import base64
import json
import ssl
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any


class OpenFMError(RuntimeError):
    """Raised when an openFM HTTPS endpoint returns an error response."""

    def __init__(self, status: int, message: str, payload: Any = None) -> None:
        super().__init__(f"HTTP {status}: {message}")
        self.status = status
        self.payload = payload


def build_ssl_context(ca_file: str | None = None, insecure: bool = False) -> ssl.SSLContext:
    """Builds a TLS context supporting system CAs, custom dev CA PEM files, or explicit --insecure."""
    if insecure:
        ctx = ssl.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
        return ctx
    ctx = ssl.create_default_context(cafile=ca_file)
    # Allow local dev CAs that omit Authority Key Identifier on Python 3.13+ OpenSSL strict mode
    if ca_file and hasattr(ssl, "VERIFY_X509_STRICT"):
        ctx.verify_flags &= ~ssl.VERIFY_X509_STRICT
    return ctx


@dataclass
class OpenFMClient:
    base_url: str
    database: str
    account: str
    password: str
    ca_file: str | None = None
    insecure: bool = False
    timeout: float = 30.0

    def __post_init__(self) -> None:
        self.base_url = self.base_url.rstrip("/")
        self._ssl = build_ssl_context(self.ca_file, self.insecure)
        self._agent_token: str | None = None
        self._session_cookie: str | None = None
        self._csrf_token: str | None = None
        self._db_id: str | None = None
        self._rpc_id = 0

    def _raw(
        self,
        method: str,
        path: str,
        headers: dict[str, str] | None = None,
        body: Any = None,
    ) -> tuple[int, dict[str, str], Any]:
        url = f"{self.base_url}{path}"
        req_headers = {"Accept": "application/json", **(headers or {})}
        data: bytes | None = None
        if body is not None:
            if isinstance(body, (bytes, bytearray)):
                data = bytes(body)
            elif isinstance(body, str):
                data = body.encode("utf-8")
            else:
                req_headers.setdefault("Content-Type", "application/json")
                data = json.dumps(body).encode("utf-8")

        req = urllib.request.Request(url, data=data, method=method, headers=req_headers)
        try:
            with urllib.request.urlopen(req, context=self._ssl, timeout=self.timeout) as resp:
                raw = resp.read()
                resp_headers = {k.lower(): v for k, v in resp.headers.items()}
                return resp.status, resp_headers, _decode_body(raw, resp_headers.get("content-type", ""))
        except urllib.error.HTTPError as err:
            raw = err.read()
            resp_headers = {k.lower(): v for k, v in err.headers.items()}
            payload = _decode_body(raw, resp_headers.get("content-type", ""))
            msg = _extract_error(payload) or err.reason
            raise OpenFMError(err.code, msg, payload) from None

    # ---- MCP channel (Bearer agent token) ----

    def _ensure_agent_token(self) -> str:
        if self._agent_token:
            return self._agent_token
        _, _, data = self._raw(
            "POST",
            "/api/client/v1/agent-token",
            body={
                "database": self.database,
                "account": self.account,
                "password": self.password,
            },
        )
        token = (data or {}).get("data", {}).get("accessToken")
        if not token:
            raise OpenFMError(401, "Server did not return an access token", data)
        self._agent_token = token
        return token

    def mcp_request(self, method: str, params: dict[str, Any] | None = None) -> Any:
        token = self._ensure_agent_token()
        self._rpc_id += 1
        _, _, payload = self._raw(
            "POST",
            "/mcp",
            headers={"Authorization": f"Bearer {token}"},
            body={"jsonrpc": "2.0", "id": self._rpc_id, "method": method, "params": params or {}},
        )
        if isinstance(payload, dict) and "error" in payload:
            err = payload["error"]
            raise OpenFMError(400, f"MCP {err.get('code')}: {err.get('message')}", payload)
        return (payload or {}).get("result")

    def mcp_tools(self) -> list[dict[str, Any]]:
        res = self.mcp_request("tools/list", {})
        return list((res or {}).get("tools", []))

    def mcp_call(self, tool_name: str, arguments: dict[str, Any] | None = None) -> Any:
        res = self.mcp_request("tools/call", {"name": tool_name, "arguments": arguments or {}})
        sc = (res or {}).get("structuredContent")
        if (res or {}).get("isError"):
            err = (sc or {}).get("error", {})
            raise OpenFMError(int(err.get("status", 400)), err.get("message", "Tool call failed"), sc or res)
        return sc.get("data") if isinstance(sc, dict) and "data" in sc else res

    # ---- Client API v1 session channel (for browser-parity routes like /scripts/run-button) ----

    def _ensure_session(self) -> tuple[str, str, str]:
        if self._session_cookie and self._csrf_token and self._db_id:
            return self._session_cookie, self._csrf_token, self._db_id
        _, headers, data = self._raw(
            "POST",
            "/api/client/v1/session",
            headers={"Origin": self.base_url},
            body={
                "database": self.database,
                "account": self.account,
                "password": self.password,
            },
        )
        set_cookie = headers.get("set-cookie", "")
        cookie = set_cookie.split(";", 1)[0].strip()
        csrf = (data or {}).get("data", {}).get("csrfToken", "")
        db_id = (data or {}).get("data", {}).get("database", {}).get("id", "")
        if not cookie or not csrf or not db_id:
            raise OpenFMError(401, "Session sign-in failed", data)
        self._session_cookie = cookie
        self._csrf_token = csrf
        self._db_id = db_id
        return cookie, csrf, db_id

    def run_button(
        self,
        layout_id: int,
        object_id: int,
        record_id: int | None = None,
        expected_mod_id: int | None = None,
        transaction_id: str | None = None,
    ) -> Any:
        cookie, csrf, db_id = self._ensure_session()
        body: dict[str, Any] = {"layoutId": layout_id, "objectId": object_id}
        if record_id is not None:
            body["recordId"] = record_id
        if expected_mod_id is not None:
            body["expectedModId"] = expected_mod_id
        if transaction_id is not None:
            body["transactionId"] = transaction_id
        _, _, payload = self._raw(
            "POST",
            f"/api/client/v1/databases/{urllib.parse.quote(db_id, safe='')}/scripts/run-button",
            headers={"Cookie": cookie, "Origin": self.base_url, "X-CSRF-Token": csrf},
            body=body,
        )
        return (payload or {}).get("data", payload)

    # ---- OData v4 channel (Basic auth) ----

    def odata(
        self,
        method: str,
        subpath: str,
        body: Any = None,
        if_match: str | None = None,
        transaction_id: str | None = None,
    ) -> tuple[int, dict[str, str], Any]:
        token = base64.b64encode(f"{self.account}:{self.password}".encode("utf-8")).decode("ascii")
        headers: dict[str, str] = {"Authorization": f"Basic {token}"}
        if if_match:
            headers["If-Match"] = if_match
        if transaction_id:
            headers["X-Transaction-Id"] = transaction_id
        clean = subpath if subpath.startswith("/") else f"/{subpath}"
        db_enc = urllib.parse.quote(self.database, safe="")
        return self._raw(method.upper(), f"/fmi/odata/v4/{db_enc}{clean}", headers=headers, body=body)


def _decode_body(raw: bytes, content_type: str) -> Any:
    if not raw:
        return None
    text = raw.decode("utf-8", errors="replace")
    if "json" in content_type.lower() or text.lstrip().startswith(("{", "[")):
        try:
            return json.loads(text)
        except json.JSONDecodeError:
            return text
    return text


def _extract_error(payload: Any) -> str | None:
    if isinstance(payload, dict):
        err = payload.get("error")
        if isinstance(err, dict):
            code = err.get("code")
            msg = err.get("message")
            return f"[{code}] {msg}" if code else str(msg)
        if isinstance(err, str):
            return err
    return None
