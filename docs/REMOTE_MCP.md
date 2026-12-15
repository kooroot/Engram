# Engram v3 — Remote Streamable HTTP MCP & Multi-Agent Setup Guide

Engram v3 exposes a unified **Streamable HTTP MCP** endpoint (`/mcp`) alongside **OAuth 2.1** metadata and per-agent scoped credentials (`~/.engram/tokens.yaml`). Local agents keep using `stdio` (`engram mcp`) or local HTTP, while cloud agents connect securely over HTTPS.

---

## 1. Create `~/.engram/tokens.yaml`

Restrict file permissions (`chmod 600 ~/.engram/tokens.yaml`) so tokens are owner-readable only.

```yaml
tokens:
  # Lead agent: full read/write on global rules + project:agent-hub
  - token: "eng_duet_replace_with_random_secret"
    agent_id: "claude-duet"
    role: "lead"
    default_namespace: "project:agent-hub"
    read_scopes: ["global", "project:agent-hub"]
    write_scopes: ["global", "project:agent-hub"]

  # Worker agent: read global rules, write only inside project:agent-hub
  # You can also store a SHA-256 hex hash via `token_sha256` instead of plaintext.
  - token_sha256: "REPLACE_WITH_64_HEX_CHAR_SHA256_OF_TOKEN"
    agent_id: "manus-v2"
    role: "coder"
    default_namespace: "project:agent-hub"
    read_scopes: ["global", "project:agent-hub"]
    write_scopes: ["project:agent-hub"]

oauth_clients:
  # OAuth 2.1 PKCE (S256) client for cloud MCP connectors (e.g. OpenAI Dots / Claude Duet)
  - client_id: "openai-dots"
    redirect_uris:
      - "https://chatgpt.com/connector_platform_oauth_redirect"
    agent_id: "openai-dot"
    role: "researcher"
    default_namespace: "project:agent-hub"
    read_scopes: ["global", "project:agent-hub"]
    write_scopes: ["project:agent-hub"]
```

Generate a strong token + optional SHA-256 digest:

```bash
TOKEN="eng_$(openssl rand -hex 24)"
echo "token:        $TOKEN"
printf "%s" "$TOKEN" | shasum -a 256
```

---

## 2. Start the Engram v3 Server

```bash
export ENGRAM_PUBLIC_URL="https://engram.yourdomain.com"
export ENGRAM_OAUTH_APPROVAL_SECRET="your-operator-approval-secret"
engram serve --host 127.0.0.1 --port 3333
```

For an intentional non-loopback bind, pass `--allowed-hosts engram.yourdomain.com`
or set `ENGRAM_PUBLIC_URL` so DNS-rebinding protection knows the public host.
A port-qualified entry such as `--allowed-hosts 192.168.1.5:3333` permits that host and port. Use brackets for an IPv6 address with a port. On POSIX, restrict the selected `tokens.yaml` to its owner (`chmod 600`). Both the server and `engram doctor` reject group or other access.

For HTTP MCP, send `X-Engram-Namespace: project:hub` on each request for that project. A wildcard grant permits selection of other namespaces but reads only the selected namespace by default. Request an aggregate explicitly with `read_scopes: ["global", "project:hub"]` on supported tools. The server checks each requested scope. When updating a node, select its namespace and include its last observed `expected_version` to guard against concurrent changes.

Endpoints exposed:

| Endpoint | Purpose |
| :--- | :--- |
| `POST / GET / DELETE /mcp` | Streamable HTTP MCP (stateful sessions via `Mcp-Session-Id` + stateless fallback) |
| `GET /.well-known/oauth-protected-resource` | RFC 9728 Protected Resource Metadata |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 Authorization Server Metadata (PKCE `S256`) |
| `GET / POST /authorize` | OAuth 2.1 authorization endpoint (PKCE `S256`; public, non-loopback, and DCR servers require `ENGRAM_OAUTH_APPROVAL_SECRET`) |
| `POST /token` | OAuth 2.1 token exchange (`authorization_code` + PKCE `S256`, single-use rotating `refresh_token`, `client_credentials`); SHA-256 digests persisted in SQLite `oauth_tokens` across restarts |
| `GET /api/health` | Liveness & version check (`auth` exempt) |
| `GET /api/usage` | Per-tool and per-agent (`by_agent`) usage metrics |
| `GET /api/metrics` | Prometheus metrics; requires wildcard read scope when authentication is enabled |
| `POST /api/mutate`, `/api/link`, `/api/log`, `/api/handoff`, `/api/brief`, `/api/pin-rule` | HTTP write & orchestration endpoints (PolicyHook enforced) |

---

## 3. Expose HTTPS Safely (Never Bind Plain HTTP to `0.0.0.0`)

### Option A: Cloudflare Tunnel (Recommended for Custom Domains)

```bash
brew install cloudflared
cloudflared tunnel login
cloudflared tunnel create engram-hub
cloudflared tunnel route dns engram-hub engram.yourdomain.com
cloudflared tunnel run --url http://127.0.0.1:3333 engram-hub
```

When running behind Cloudflare Tunnel, optionally set `ENGRAM_TRUST_PROXY=1` only if you want per-client IP rate limiting from `X-Forwarded-For` (Bearer tokens already rate-limit per SHA-256 token fingerprint regardless of proxy headers).

### Option B: Tailscale Funnel (Zero-Config HTTPS on `*.ts.net`)

```bash
tailscale funnel --bg http://127.0.0.1:3333
# Your public endpoint is https://<machine>.<tailnet>.ts.net/mcp
```

Set `ENGRAM_PUBLIC_URL=https://<machine>.<tailnet>.ts.net` so OAuth 2.1 discovery metadata advertises the exact public origin.

---

## 4. Connect Agents

### Local Claude Code / Codex CLI (`stdio` — unchanged)
```bash
claude mcp add engram -- engram mcp
```

### Local or Remote HTTP MCP Client (Bearer Token)
- **URL:** `https://engram.yourdomain.com/mcp` (or `http://127.0.0.1:3333/mcp`)
- **Transport:** Streamable HTTP
- **Header:** `Authorization: Bearer eng_duet_...`

### Cloud Custom Connectors (OpenAI Dots / Claude Duet / Manus 2.0)
- **MCP Server URL:** `https://engram.yourdomain.com/mcp`
- **Auth:** OAuth 2.1 (auto-discovered via `/.well-known/oauth-protected-resource` → `/.well-known/oauth-authorization-server`) or static Bearer token from `tokens.yaml`.

---

## 5. Verify with `engram doctor --remote`

```bash
engram doctor --remote --url https://engram.yourdomain.com
```

Checks performed:
1. SQLite driver (`bun:sqlite` / `node:sqlite`) + `sqlite-vec` extension status
2. `~/.engram/tokens.yaml` existence, schema validity, and file permissions (`0600`)
3. `cloudflared` / `tailscale` tunnel availability
4. Live `/api/health`, `/.well-known/oauth-authorization-server`, and `/mcp` auth gate (`401 + WWW-Authenticate`)
