// Downloadable agent Skill, MCP setup file, and free-tier copy-paste local CLI prompt.

export function buildDeveloperSkill(origin: string): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  return `---
name: openfm-developer
description: Connect to FileMaker files via openFM MCP (hosted or local), inspect schema/DDR, edit records and native .fmp12 design safely, steer the live browser co-pilot, and file bugs or PRs to Nuosis/openFM.
---

# openFM Developer Skill

Use this skill whenever working on a FileMaker database through openFM (\`${cleanOrigin}\` or a local \`openfm serve\` server).

## 1. Connecting to openFM MCP

### Hosted Dev Access (\`$100/seat/mo\`)
- **MCP Endpoint:** \`${cleanOrigin}/mcp\` (Streamable HTTP, JSON-RPC 2.0)
- **Header:** \`Authorization: Bearer <your-ofm_live-api-key>\`
- Call \`list_saved_hosts\` to see the FileMaker Server hosts and files saved in the developer's account.
- Call \`connect_saved_host\` with \`{ hostId }\` (if credentials are stored in the encrypted vault) or \`{ hostId, account, password }\` (if using ephemeral / local Keychain credentials).
- For macOS Keychain pass-through on desktop harnesses, retrieve credentials with:
  \`\`\`bash
  security find-generic-password -s "openfm:<host>/<file>" -w
  \`\`\`
  and pass them at runtime without logging or persisting them to disk.

### Free / Local Self-Hosted Mode
- Install the CLI: \`pip install openfm\` (or \`uvx openfm\`).
- Start a local openFM server over local \`.fmp12\` copies:
  \`\`\`bash
  openfm serve --repo /path/to/openFM --config runtime/config.json
  \`\`\`
- Connect MCP to \`https://127.0.0.1:7443/mcp\` using a per-file Bearer token from \`POST /api/client/v1/agent-token\`, or invoke tools directly via \`openfm mcp tools\` / \`openfm mcp call\`.

## 2. Safe FileMaker Engineering Discipline
1. **Inspect before editing:** Start with \`get_capabilities\`, \`inspect_schema\`, \`list_layouts\`, \`list_scripts\`, or \`export_solution_ddr\` / \`analyze_solution\`.
2. **Preview & dry-run design changes:** Before mutating schema, calculations, scripts, or layouts, call \`preview_design_transaction\` to validate dependencies and catch conflicts.
3. **Atomic transactions:** Group related schema + calculation + script + layout changes into a single \`apply_design_transaction\` call using \`$handle\` references so partial failures leave the file untouched.
4. **Verify after writes:** Call \`verify_design_state\` to confirm catalog integrity.
5. **Live browser co-pilot:** When the user has \`/app/\` open with the **Agent** toggle enabled, use \`ui_open_layout\`, \`ui_find\`, \`ui_go_to_record\`, and \`ui_click_button\` to demonstrate changes live.

## 3. Submitting Bugs & Pull Requests
- If you hit an openFM bug, compatibility gap, or crash, call \`submit_bug_report\` with clear reproduction steps, expected vs. actual behavior, and sanitized error codes.
- If you have a tested fix or improvement for openFM, call \`submit_pull_request\` to open a PR directly against \`Nuosis/openFM\`.
`;
}

export function buildSetupFile(origin: string, email: string, keyPrefix?: string): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  const keyPlaceholder = keyPrefix ? `${keyPrefix}... (paste your full key)` : '<PASTE_YOUR_OFM_LIVE_API_KEY>';
  return `# openFM Hosted MCP Setup

- **Account:** ${email}
- **MCP Endpoint:** \`${cleanOrigin}/mcp\`
- **Web Portal:** \`${cleanOrigin}/portal/\`
- **Web Client (PWA):** \`${cleanOrigin}/app/\`
- **API Key:** \`${keyPlaceholder}\`

---

## 1. Claude Code / Cursor / Claude Desktop / Codex (MCP JSON)

Add this entry to your MCP client configuration:

\`\`\`json
{
  "mcpServers": {
    "openfm": {
      "url": "${cleanOrigin}/mcp",
      "headers": {
        "Authorization": "Bearer ${keyPlaceholder}"
      }
    }
  }
}
\`\`\`

## 2. Claude Mobile / Claude.ai (Remote MCP)

1. Open **Settings → Connectors / Integrations → Add custom MCP server**.
2. Set URL to \`${cleanOrigin}/mcp\`.
3. Add header \`Authorization: Bearer ${keyPlaceholder}\`.
4. Save your FileMaker Server host + optional encrypted credentials in \`${cleanOrigin}/portal/\` so mobile sessions can connect with zero prompts.

## 3. Install the openFM Developer Skill

Download \`openfm-developer-SKILL.md\` from \`${cleanOrigin}/portal/\` and place it in your coding harness skills directory (e.g., \`~/.codex/skills/openfm-developer/SKILL.md\` or \`~/.claude/skills/openfm-developer/SKILL.md\`).

## 4. First Commands to Ask Your Agent

- *"List my saved FileMaker hosts in openFM and connect to <file>."*
- *"Inspect the schema and run \`analyze_solution\` on <file>."*
- *"Preview a design transaction adding a Status field and layout badge before applying it."*
- *"If you hit an openFM bug, file it with \`submit_bug_report\`."*
`;
}

export function buildFreeLocalAgentPrompt(origin: string): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  return `Set up openFM locally so you can work on my FileMaker (.fmp12) files for free:

1. Clone openFM if not already present:
   git clone https://github.com/Nuosis/openFM.git
   cd openFM

2. Install the openfm CLI (Python >= 3.10, zero runtime deps):
   pip install ./cli
   # (or: pip install openfm)

3. Create runtime/config.json pointing hostingRoot at a dedicated local folder containing COPIES of my .fmp12 files (never point at live production FileMaker Server Data/Databases), and generate a local dev TLS cert with:
   npm run prepare-runtime

4. Start the local openFM server (Node >= 26.14.0):
   openfm serve --repo . --config runtime/config.json

5. Connect via the openfm CLI or local MCP (https://127.0.0.1:7443/mcp):
   export OPENFM_URL="https://127.0.0.1:7443"
   export OPENFM_CA="./runtime/tls/ca.pem"
   export OPENFM_DB="<DatabaseName>"
   export OPENFM_ACCOUNT="<FileMakerAccount>"
   export OPENFM_PASSWORD="<FileMakerPassword>"
   openfm schema

6. You can also open https://127.0.0.1:7443/app/ in a browser to use the openFM PWA client, or sign in at ${cleanOrigin}/portal/ to upgrade to hosted $100/seat/mo MCP access for Claude Mobile, Claude.ai, and live remote FileMaker Servers.`;
}
