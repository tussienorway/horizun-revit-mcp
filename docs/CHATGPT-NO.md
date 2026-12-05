# Koble Horizun Revit MCP til ChatGPT (Windows 11-guide for arkitekter)

Denne guiden lar deg koble **Autodesk Revit (2023–2027)** direkte til **ChatGPT (Developer Mode)** på din Windows 11-PC ved hjelp av en sikker **OAuth 2.0-beskyttet Streamable HTTP-bridge** og **Cloudflare Tunnel**.

Du trenger **ikke** OpenAI Enterprise `tunnel-client`, og **alle endringer i Revit-modellen** går fortsatt gjennom Horizuns innebygde **rehearsal + bekreftelsestoken** med full **Ctrl+Z (Undo)**-støtte.

---

## 1. Installer Horizun Revit MCP på Windows 11

1. Lukk Autodesk Revit.
2. Last ned og kjør den offisielle Windows-installeren (`horizun-mcp-<versjon>-setup.exe`) fra [Horizun Releases](https://github.com/HorizunGroup/horizun-revit-mcp/releases/latest).
3. Start Revit og åpne prosjektet ditt (klikk **Always Load** hvis Revit spør om å laste inn tillegget).

---

## 2. Start ChatGPT-tunnelen (1-klikk i PowerShell)

Klon eller last ned dette repoet (`tussienorway/horizun-revit-mcp`), åpne PowerShell i mappen og kjør:

```powershell
.\scripts\chatgpt-quick-tunnel.ps1
```

Skriptet gjør alt automatisk:
- Finner `horizun-mcp.exe` på PC-en din.
- Sjekker/installerer **Node.js LTS** og **Cloudflare Tunnel (`cloudflared`)** via `winget` hvis de mangler.
- Starter lokal Streamable HTTP + OAuth 2.0-bridge på `127.0.0.1:8787`.
- Åpner en kryptert Cloudflare Quick Tunnel og skriver ut:
  - **`MCP Server URL`** (f.eks. `https://eksempel-navn.trycloudflare.com/mcp`)
  - **`PIN-kode`** (6 sifre)

> **Tips (fast URL):** Hvis du har eget domene i Cloudflare og ikke vil lime inn ny URL ved omstart, kan du kjøre:
> ```powershell
> .\scripts\chatgpt-quick-tunnel.ps1 -TunnelToken "<din-cloudflare-tunnel-token>"
> ```

---

## 3. Legg inn i ChatGPT (Developer Mode)

1. Åpne **ChatGPT** (Web eller App) → **Settings → Connectors** (aktiver **Developer Mode** hvis den ikke er på).
2. Klikk **Create / Add MCP Server**.
3. Lim inn `MCP Server URL` fra PowerShell (husk `/mcp` på slutten).
4. Velg **OAuth** som autentisering og klikk **Connect**.
5. Når nettleservinduet ber om godkjenning, skriv inn den **6-sifrede PIN-koden** fra PowerShell-vinduet.
6. Test i en ny ChatGPT-samtale:
   - *«Kjør `horizun_health` og fortell meg hvilken Revit-modell som er åpen.»*
   - *«List ut alle rom på Plan 1 med areal og romnummer.»*
   - *«Sjekk modellen for dører uten Mark, navnløse views eller manglende romareal.»*

---

## Sikkerhet for arkitektmodellen

- **OAuth 2.0 + PKCE (S256) + PIN:** Ingen uvedkommende kan kalle Revit-verktøyene selv om de finner tunnel-URL-en.
- **To-stegs bekreftelse:** Skriveoperasjoner i Horizun kjøres som *rehearsal* først og krever bekreftelsestoken før noe endres i Revit.
- **Lukk tunnelen når du er ferdig:** Trykk `Ctrl+C` i PowerShell-vinduet når arbeidsøkten er over.
