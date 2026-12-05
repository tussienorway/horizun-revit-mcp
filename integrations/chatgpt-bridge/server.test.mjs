import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createBridgeServer, StdioMcpBridge } from "./server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function createMockMcpBridge() {
  const mockScript = `
    const readline = require("readline");
    const rl = readline.createInterface({ input: process.stdin });
    rl.on("line", (line) => {
      const msg = JSON.parse(line);
      if (msg.id === undefined) return;
      if (msg.method === "initialize") {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocolVersion: "2025-03-26", serverInfo: { name: "horizun-mcp", version: "6.0.0" } }
        }) + "\\n");
      } else if (msg.method === "tools/list") {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { tools: [{ name: "horizun_health" }, { name: "horizun_list_rooms" }] }
        }) + "\\n");
      } else {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { ok: true, echo: msg.method }
        }) + "\\n");
      }
    });
  `;
  return new StdioMcpBridge(process.execPath, ["-e", mockScript], 5000);
}

test("Streamable HTTP + OAuth 2.0 PKCE full flow against stdio MCP", async (t) => {
  const mockBridge = createMockMcpBridge();
  const { server, bridge } = createBridgeServer({
    serverPath: process.execPath,
    bridge: mockBridge,
    pin: "654321",
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(() => {
    bridge.stop();
    server.close();
  });

  // 1. Health check
  const healthRes = await fetch(`${baseUrl}/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.status, "ok");
  assert.equal(health.authEnabled, true);

  // 2. OAuth metadata with forwarded Cloudflare headers
  const metaRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`, {
    headers: {
      "x-forwarded-proto": "https",
      "x-forwarded-host": "revit-test.trycloudflare.com",
    },
  });
  assert.equal(metaRes.status, 200);
  const meta = await metaRes.json();
  assert.equal(meta.issuer, "https://revit-test.trycloudflare.com");
  assert.equal(
    meta.token_endpoint,
    "https://revit-test.trycloudflare.com/token"
  );

  // 3. Unauthenticated /mcp rejected with 401 + WWW-Authenticate
  const unauthRes = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
  });
  assert.equal(unauthRes.status, 401);
  assert.match(
    unauthRes.headers.get("www-authenticate") || "",
    /oauth-protected-resource/
  );

  // 4. Dynamic Client Registration
  const regRes = await fetch(`${baseUrl}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "ChatGPT Test",
      redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
    }),
  });
  assert.equal(regRes.status, 201);
  const reg = await regRes.json();
  assert.ok(reg.client_id.startsWith("horizun_"));

  // 5. PKCE S256 + Authorize (wrong PIN -> 403, right PIN -> 302)
  const verifier = crypto.randomBytes(32).toString("hex");
  const challenge = crypto
    .createHash("sha256")
    .update(verifier)
    .digest("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  const badPinRes = await fetch(`${baseUrl}/authorize`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: reg.client_id,
      redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
      state: "xyz",
      code_challenge: challenge,
      pin: "000000",
    }),
  });
  assert.equal(badPinRes.status, 403);

  const goodPinRes = await fetch(`${baseUrl}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: reg.client_id,
      redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
      state: "xyz",
      code_challenge: challenge,
      pin: "654321",
    }),
  });
  assert.equal(goodPinRes.status, 302);
  const loc = new URL(goodPinRes.headers.get("location"));
  assert.equal(loc.searchParams.get("state"), "xyz");
  const code = loc.searchParams.get("code");
  assert.ok(code);

  // 6. Exchange code for Bearer token
  const tokenRes = await fetch(`${baseUrl}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
      code_verifier: verifier,
    }),
  });
  assert.equal(tokenRes.status, 200);
  const { access_token } = await tokenRes.json();
  assert.ok(access_token);

  // 7. Authenticated MCP initialize + tools/list + notification
  const initRes = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${access_token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 42, method: "initialize" }),
  });
  assert.equal(initRes.status, 200);
  const sessionId = initRes.headers.get("mcp-session-id");
  assert.ok(sessionId);
  const initBody = await initRes.json();
  assert.equal(initBody.id, 42);
  assert.equal(initBody.result.serverInfo.name, "horizun-mcp");

  const notifRes = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${access_token}`,
      "Mcp-Session-Id": sessionId,
    },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  assert.equal(notifRes.status, 202);

  const toolsRes = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${access_token}`,
      "Mcp-Session-Id": sessionId,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list" }),
  });
  assert.equal(toolsRes.status, 200);
  const toolsBody = await toolsRes.json();
  assert.equal(toolsBody.id, 99);
  assert.equal(toolsBody.result.tools.length, 2);

  // 8. DELETE /mcp closes session
  const delRes = await fetch(`${baseUrl}/mcp`, {
    method: "DELETE",
    headers: {
      Authorization: `Bearer ${access_token}`,
      "Mcp-Session-Id": sessionId,
    },
  });
  assert.equal(delRes.status, 200);
});
