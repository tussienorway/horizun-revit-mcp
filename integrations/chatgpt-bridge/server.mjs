#!/usr/bin/env node
/**
 * Horizun Revit MCP — Streamable HTTP + OAuth 2.0 Bridge for ChatGPT
 *
 * Wraps the local stdio `horizun-mcp.exe` (or any stdio MCP server) in an
 * MCP Streamable HTTP endpoint (`POST /mcp`, `GET /mcp`, `DELETE /mcp`) with
 * built-in OAuth 2.0 (RFC 9728, RFC 8414, RFC 7591 DCR, PKCE S256) so it can
 * be exposed over Cloudflare Tunnel to ChatGPT Developer Mode.
 *
 * Zero external npm dependencies — uses only Node.js built-in modules.
 */

import http from "node:http";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

export function parseArgs(argv) {
  const opts = {
    port: Number(process.env.HORIZUN_BRIDGE_PORT || 8787),
    host: process.env.HORIZUN_BRIDGE_HOST || "127.0.0.1",
    serverPath: process.env.HORIZUN_MCP_EXE || "",
    serverArgs: [],
    publicUrl: process.env.HORIZUN_PUBLIC_URL || "",
    noAuth: process.env.HORIZUN_NO_AUTH === "1",
    autoApprove: process.env.HORIZUN_AUTO_APPROVE === "1",
    timeoutMs: Number(process.env.HORIZUN_REQUEST_TIMEOUT_MS || 615000),
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--port" && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (arg === "--host" && argv[i + 1]) opts.host = argv[++i];
    else if (arg === "--server" && argv[i + 1]) opts.serverPath = argv[++i];
    else if (arg === "--public-url" && argv[i + 1]) opts.publicUrl = argv[++i];
    else if (arg === "--no-auth") opts.noAuth = true;
    else if (arg === "--auto-approve") opts.autoApprove = true;
    else if (arg === "--") {
      opts.serverArgs = argv.slice(i + 1);
      break;
    }
  }
  return opts;
}

export function resolveDefaultHorizunExe() {
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || "";
    const candidate = path.join(
      localAppData,
      "Programs",
      "Horizun",
      "MCP",
      "server",
      "horizun-mcp.exe"
    );
    if (fs.existsSync(candidate)) return candidate;
  }
  return "";
}

function base64UrlSha256(input) {
  return crypto
    .createHash("sha256")
    .update(input)
    .digest("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function randomToken(bytes = 24) {
  return crypto.randomBytes(bytes).toString("hex");
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getPublicBaseUrl(req, configuredPublicUrl) {
  if (configuredPublicUrl) {
    return configuredPublicUrl.replace(/\/+$/, "");
  }
  const proto =
    (req.headers["x-forwarded-proto"] || "").split(",")[0].trim() || "http";
  const host =
    (req.headers["x-forwarded-host"] || "").split(",")[0].trim() ||
    req.headers.host ||
    "127.0.0.1:8787";
  return `${proto}://${host}`;
}

async function readBody(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

/**
 * Manages a single stdio MCP child process and multiplexes JSON-RPC requests.
 */
export class StdioMcpBridge {
  constructor(command, args = [], timeoutMs = 615000) {
    this.command = command;
    this.args = args;
    this.timeoutMs = timeoutMs;
    this.child = null;
    this.pending = new Map();
    this.nextBridgeId = 1;
    this.sseClients = new Set();
  }

  start() {
    if (this.child && !this.child.killed) return;
    this.child = spawn(this.command, this.args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const rl = readline.createInterface({ input: this.child.stdout });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }

      if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        msg.id = entry.originalId;
        entry.resolve(msg);
      } else {
        // Server-initiated notification -> forward to any open GET /mcp SSE streams
        const payload = `event: message\ndata: ${JSON.stringify(msg)}\n\n`;
        for (const client of this.sseClients) {
          try {
            client.write(payload);
          } catch {
            this.sseClients.delete(client);
          }
        }
      }
    });

    this.child.stderr.on("data", (chunk) => {
      process.stderr.write(`[horizun-mcp] ${chunk}`);
    });

    this.child.on("exit", (code, signal) => {
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(
          new Error(`MCP server exited (code=${code}, signal=${signal})`)
        );
      }
      this.pending.clear();
      this.child = null;
    });
  }

  isAlive() {
    return Boolean(this.child && !this.child.killed);
  }

  sendMessage(jsonRpcMsg) {
    this.start();
    if (!this.child || !this.child.stdin.writable) {
      return Promise.reject(new Error("MCP server stdin is not writable"));
    }

    // Notification (no id)
    if (jsonRpcMsg.id === undefined || jsonRpcMsg.id === null) {
      this.child.stdin.write(JSON.stringify(jsonRpcMsg) + "\n");
      return Promise.resolve(null);
    }

    const originalId = jsonRpcMsg.id;
    const bridgeId = this.nextBridgeId++;
    const forwarded = { ...jsonRpcMsg, id: bridgeId };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(bridgeId);
        reject(new Error(`MCP request timed out after ${this.timeoutMs} ms`));
      }, this.timeoutMs);

      this.pending.set(bridgeId, { originalId, resolve, reject, timer });
      this.child.stdin.write(JSON.stringify(forwarded) + "\n");
    });
  }

  stop() {
    for (const client of this.sseClients) {
      try {
        client.end();
      } catch {}
    }
    this.sseClients.clear();
    if (this.child && !this.child.killed) {
      this.child.kill();
      this.child = null;
    }
  }
}

export function createBridgeServer(options = {}) {
  const serverPath = options.serverPath || resolveDefaultHorizunExe();
  if (!serverPath) {
    throw new Error(
      "Could not find horizun-mcp.exe. Pass --server <path> or set HORIZUN_MCP_EXE."
    );
  }

  const bridge =
    options.bridge ||
    new StdioMcpBridge(serverPath, options.serverArgs || [], options.timeoutMs);

  const pin = options.pin || String(crypto.randomInt(100000, 999999));
  const clients = new Map();
  const authCodes = new Map();
  const accessTokens = new Map();
  const sessions = new Set();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://localhost");
    const pathname = url.pathname;
    const baseUrl = getPublicBaseUrl(req, options.publicUrl);

    // CORS headers for browser/ChatGPT preflight
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader(
      "Access-Control-Allow-Methods",
      "GET, POST, DELETE, OPTIONS"
    );
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version"
    );

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === "GET" && pathname === "/health") {
      sendJson(res, 200, {
        status: "ok",
        bridge: "horizun-chatgpt-bridge",
        childAlive: bridge.isAlive(),
        authEnabled: !options.noAuth,
      });
      return;
    }

    // OAuth 2.0 Protected Resource Metadata (RFC 9728)
    if (
      req.method === "GET" &&
      (pathname === "/.well-known/oauth-protected-resource" ||
        pathname === "/.well-known/oauth-protected-resource/mcp")
    ) {
      sendJson(res, 200, {
        resource: `${baseUrl}/mcp`,
        authorization_servers: [baseUrl],
        bearer_methods_supported: ["header"],
      });
      return;
    }

    // OAuth 2.0 Authorization Server Metadata (RFC 8414)
    if (
      req.method === "GET" &&
      pathname === "/.well-known/oauth-authorization-server"
    ) {
      sendJson(res, 200, {
        issuer: baseUrl,
        authorization_endpoint: `${baseUrl}/authorize`,
        token_endpoint: `${baseUrl}/token`,
        registration_endpoint: `${baseUrl}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      });
      return;
    }

    // Dynamic Client Registration (RFC 7591)
    if (req.method === "POST" && pathname === "/register") {
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        sendJson(res, 400, { error: "invalid_client_metadata" });
        return;
      }
      const clientId = `horizun_${randomToken(12)}`;
      const clientSecret = randomToken(24);
      const record = {
        client_id: clientId,
        client_secret: clientSecret,
        client_name: body.client_name || "ChatGPT MCP Client",
        redirect_uris: Array.isArray(body.redirect_uris)
          ? body.redirect_uris
          : [],
      };
      clients.set(clientId, record);
      sendJson(res, 201, {
        client_id: clientId,
        client_secret: clientSecret,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_secret_expires_at: 0,
        redirect_uris: record.redirect_uris,
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      });
      return;
    }

    // OAuth 2.0 Authorize (GET -> consent HTML, POST -> issue code)
    if (pathname === "/authorize" && req.method === "GET") {
      const clientId = url.searchParams.get("client_id") || "";
      const redirectUri = url.searchParams.get("redirect_uri") || "";
      const state = url.searchParams.get("state") || "";
      const codeChallenge = url.searchParams.get("code_challenge") || "";
      const method = url.searchParams.get("code_challenge_method") || "";

      if (!redirectUri || !codeChallenge || method !== "S256") {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Missing redirect_uri or PKCE S256 code_challenge");
        return;
      }

      if (options.autoApprove) {
        const code = randomToken(24);
        authCodes.set(code, {
          clientId,
          redirectUri,
          codeChallenge,
          expiresAt: Date.now() + 5 * 60 * 1000,
        });
        const target = new URL(redirectUri);
        target.searchParams.set("code", code);
        if (state) target.searchParams.set("state", state);
        res.writeHead(302, { Location: target.toString() });
        res.end();
        return;
      }

      const clientName =
        clients.get(clientId)?.client_name || "ChatGPT MCP Client";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html lang="no">
<head><meta charset="utf-8"><title>Horizun Revit MCP — Godkjenn tilkobling</title>
<style>body{font-family:system-ui,sans-serif;max-width:460px;margin:48px auto;padding:24px;background:#0f172a;color:#e2e8f0;border-radius:12px}
input,button{width:100%;padding:12px;margin-top:12px;border-radius:8px;border:1px solid #334155;font-size:16px;box-sizing:border-box}
input{background:#1e293b;color:#fff}button{background:#0284c7;color:#fff;border:none;cursor:pointer;font-weight:600}
button:hover{background:#0369a1}.muted{color:#94a3b8;font-size:14px}</style></head>
<body>
<h2>Horizun Revit MCP</h2>
<p><strong>${escapeHtml(clientName)}</strong> ber om tilgang til din lokale Autodesk Revit-økt.</p>
<p class="muted">Skriv inn 6-sifret PIN-kode fra PowerShell-vinduet på PC-en din:</p>
<form method="POST" action="/authorize">
  <input type="hidden" name="client_id" value="${escapeHtml(clientId)}" />
  <input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}" />
  <input type="hidden" name="state" value="${escapeHtml(state)}" />
  <input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}" />
  <input type="text" name="pin" placeholder="6-sifret PIN" required autocomplete="off" />
  <button type="submit">Godkjenn tilkobling til Revit</button>
</form>
</body></html>`);
      return;
    }

    if (pathname === "/authorize" && req.method === "POST") {
      const raw = await readBody(req);
      const form = new URLSearchParams(raw);
      const submittedPin = (form.get("pin") || "").trim();
      const clientId = form.get("client_id") || "";
      const redirectUri = form.get("redirect_uri") || "";
      const state = form.get("state") || "";
      const codeChallenge = form.get("code_challenge") || "";

      if (!options.autoApprove && submittedPin !== pin) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Feil PIN-kode. Sjekk terminalvinduet på Windows-PCen.");
        return;
      }

      const code = randomToken(24);
      authCodes.set(code, {
        clientId,
        redirectUri,
        codeChallenge,
        expiresAt: Date.now() + 5 * 60 * 1000,
      });
      const target = new URL(redirectUri);
      target.searchParams.set("code", code);
      if (state) target.searchParams.set("state", state);
      res.writeHead(302, { Location: target.toString() });
      res.end();
      return;
    }

    // OAuth 2.0 Token Endpoint
    if (pathname === "/token" && req.method === "POST") {
      const raw = await readBody(req);
      const contentType = req.headers["content-type"] || "";
      const params = contentType.includes("application/json")
        ? new URLSearchParams(JSON.parse(raw))
        : new URLSearchParams(raw);

      const grantType = params.get("grant_type");
      const code = params.get("code") || "";
      const redirectUri = params.get("redirect_uri") || "";
      const codeVerifier = params.get("code_verifier") || "";

      if (grantType !== "authorization_code") {
        sendJson(res, 400, { error: "unsupported_grant_type" });
        return;
      }

      const entry = authCodes.get(code);
      if (!entry || entry.expiresAt < Date.now()) {
        authCodes.delete(code);
        sendJson(res, 400, { error: "invalid_grant" });
        return;
      }
      if (entry.redirectUri !== redirectUri) {
        sendJson(res, 400, { error: "invalid_grant" });
        return;
      }
      if (base64UrlSha256(codeVerifier) !== entry.codeChallenge) {
        sendJson(res, 400, { error: "invalid_grant" });
        return;
      }

      authCodes.delete(code);
      const accessToken = randomToken(32);
      const expiresIn = 28800; // 8 hours
      accessTokens.set(accessToken, {
        clientId: entry.clientId,
        expiresAt: Date.now() + expiresIn * 1000,
      });

      sendJson(res, 200, {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: expiresIn,
      });
      return;
    }

    // MCP Streamable HTTP endpoint (/mcp)
    if (pathname === "/mcp") {
      if (!options.noAuth) {
        const auth = req.headers.authorization || "";
        const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
        const tokenInfo = accessTokens.get(token);
        if (!tokenInfo || tokenInfo.expiresAt < Date.now()) {
          accessTokens.delete(token);
          sendJson(
            res,
            401,
            { error: "unauthorized" },
            {
              "WWW-Authenticate": `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`,
            }
          );
          return;
        }
      }

      if (req.method === "POST") {
        let payload;
        try {
          payload = JSON.parse(await readBody(req));
        } catch {
          sendJson(res, 400, {
            jsonrpc: "2.0",
            error: { code: -32700, message: "Parse error" },
            id: null,
          });
          return;
        }

        const sessionId =
          req.headers["mcp-session-id"] || `horizun-session-${randomToken(8)}`;
        sessions.add(sessionId);

        try {
          if (Array.isArray(payload)) {
            const results = [];
            for (const item of payload) {
              const reply = await bridge.sendMessage(item);
              if (reply !== null) results.push(reply);
            }
            if (results.length === 0) {
              res.writeHead(202, { "Mcp-Session-Id": sessionId });
              res.end();
            } else {
              sendJson(res, 200, results, { "Mcp-Session-Id": sessionId });
            }
          } else {
            const reply = await bridge.sendMessage(payload);
            if (reply === null) {
              res.writeHead(202, { "Mcp-Session-Id": sessionId });
              res.end();
            } else {
              sendJson(res, 200, reply, { "Mcp-Session-Id": sessionId });
            }
          }
        } catch (err) {
          sendJson(
            res,
            502,
            {
              jsonrpc: "2.0",
              error: {
                code: -32000,
                message: err instanceof Error ? err.message : String(err),
              },
              id: payload?.id ?? null,
            },
            { "Mcp-Session-Id": sessionId }
          );
        }
        return;
      }

      if (req.method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(": connected\n\n");
        bridge.sseClients.add(res);
        const keepalive = setInterval(() => {
          try {
            res.write(": keepalive\n\n");
          } catch {
            clearInterval(keepalive);
          }
        }, 20000);
        req.on("close", () => {
          clearInterval(keepalive);
          bridge.sseClients.delete(res);
        });
        return;
      }

      if (req.method === "DELETE") {
        const sessionId = req.headers["mcp-session-id"];
        if (sessionId) sessions.delete(sessionId);
        res.writeHead(200);
        res.end();
        return;
      }
    }

    sendJson(res, 404, { error: "not_found" });
  });

  return { server, bridge, pin };
}

// CLI entrypoint
const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  const { server, bridge, pin } = createBridgeServer(opts);

  server.listen(opts.port, opts.host, () => {
    console.error("====================================================");
    console.error("  Horizun Revit MCP — ChatGPT Streamable HTTP Bridge");
    console.error("====================================================");
    console.error(`  Lokal URL : http://${opts.host}:${opts.port}/mcp`);
    console.error(`  Auth      : ${opts.noAuth ? "AV (kun lokal test)" : "OAuth 2.0 + PKCE aktiv"}`);
    if (!opts.noAuth && !opts.autoApprove) {
      console.error(`  PIN-kode  : ${pin}  (brukes når ChatGPT ber om godkjenning)`);
    }
    console.error("====================================================");
  });

  const shutdown = () => {
    bridge.stop();
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
