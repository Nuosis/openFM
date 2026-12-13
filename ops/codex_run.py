#!/usr/bin/env python3
"""Run a Codex child (planner/assessor) through the Vault sidecar, synchronously.

Usage: codex_run.py OUT_DIR MODEL EFFORT CWD PROMPT_FILE [--resume SESSION_ID]
Writes OUT_DIR/run.log and OUT_DIR/last.md (final message). Launch from a
background shell so the coordinator is notified on exit.
"""
import subprocess, sys
from pathlib import Path
sys.path.insert(0, str(Path.home() / ".codex/skills/functional-assessment/scripts"))
from vault_codex_args import resolve_codex_vault, record_native_session_route  # noqa

out, model, effort, cwd, prompt_file = sys.argv[1:6]
resume = sys.argv[7] if len(sys.argv) > 7 and sys.argv[6] == "--resume" else ""
outp = Path(out); outp.mkdir(parents=True, exist_ok=True)
cfg = resolve_codex_vault(str(outp), model=model, effort=effort, resume_id=resume)
base = ["codex", "exec"] + (["resume", resume] if resume else [])
cmd = base + cfg["codex_args"] + ["-m", cfg["model"], "-c", f'model_reasoning_effort="{cfg["effort"]}"',
       "--dangerously-bypass-approvals-and-sandbox", "--skip-git-repo-check",
       "-o", str(outp / "last.md"), "-"]
prompt = Path(prompt_file).read_text()
with open(outp / "run.log", "ab") as log:
    rc = subprocess.run(cmd, cwd=cwd, input=prompt.encode(), stdout=log, stderr=subprocess.STDOUT).returncode
import json as _j, re as _re
_m=_re.findall(r"session id: ([0-9a-f-]{36})", (outp/"run.log").read_text(errors="ignore"))
_rp=outp/".vault_route.json"
if _m and _rp.exists():
    record_native_session_route(_m[-1], _j.loads(_rp.read_text()), out_dir=str(outp))
print(f"session={_m[-1] if _m else None}")
print(f"rc={rc} model={cfg['model']} effort={cfg['effort']} out={outp}")
sys.exit(rc)
