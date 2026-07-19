# Browser-Codex Bridge

Browser-Codex Bridge is a local Manifest V3 browser extension plus a token-gated localhost server that gives Codex practical **eyes and hands in your browser**.

![Browser-Codex Bridge logo](extension/icons/icon128.png)

Current release: **0.6.1**.

The goal is to make web workflows direct: Codex can list your open Brave/Chrome tabs, read page text and sanitized HTML, take screenshots that it can inspect, navigate to URLs, click controls, and type into editable fields when you ask it to.

This is useful when a site is logged in, protected by normal browser state, difficult to fetch with plain HTTP, or easier to operate through the real browser UI.

## What It Can Do

- List browser windows and tabs.
- Capture visible text, headings, links, controls, and sanitized HTML from a tab.
- Save a screenshot of the visible tab to disk.
- Navigate a tab to a new URL.
- Duplicate or close tabs and use browser back, forward, and reload operations.
- Click by selector, visible text, or viewport coordinates, with optional trusted input through Chrome DevTools Protocol.
- Type into `input`, `textarea`, or `contenteditable` elements, with optional trusted keyboard input for framework-controlled fields.
- Set local files on an `input[type=file]` without submitting the surrounding form.
- Issue deliberate same-origin requests using the selected tab's authenticated session.
- Capture filtered network metadata and text responses for one selected tab, on demand.
- Arm a bounded one-shot request intercept that records and aborts one matching request.
- Update SAP UI5 date controls and CodeMirror editors through their public component APIs.
- Work with Brave, Chrome, and other Chromium-compatible browsers that support MV3 extensions.

## Architecture

```text
Codex / local scripts
        |
        | HTTP with X-Bridge-Token
        v
127.0.0.1:3010 server.mjs
        |
        | WebSocket with same token
        v
MV3 browser extension
        |
        v
Your browser tabs
```

The bridge is intentionally local:

- The server binds to `127.0.0.1`.
- HTTP and WebSocket calls require a local token.
- The extension does not continuously export page contents.
- HTML and screenshots are captured only when requested through the local API.

## Safety Model

This tool is powerful. It can read and operate pages that your browser can access.

Do not expose the server to a network interface. Do not commit `bridge-config.json` or `extension/bridge_settings.js`. Disable or unload the extension when you are not using it.

The extension requests broad host permissions because the whole point is to let Codex inspect arbitrary pages you choose, and because browser screenshots require broad capture permission in this remote-control flow.

Before sharing logs, screenshots, or captured HTML, review them for secrets, personal data, account information, tokens, wallet addresses, private messages, or other sensitive content.

Trusted clicks, trusted typing, file selection, same-origin requests, and network interception are explicit opt-in operations. Use them only on pages and accounts you are authorized to operate. Network sessions are bounded, held in extension memory, and removed when stopped or when the target tab closes.

The one-shot interceptor deliberately aborts its matching request after capturing the sanitized URL and request body. It is intended for controlled observation before a potentially state-changing request reaches the server.

This project is not affiliated with OpenAI.

## Setup

Install dependencies:

```powershell
cd "browser-codex-bridge"
npm install
```

Create local config files with a random token:

```powershell
$token = -join ((48..57 + 65..90 + 97..122) | Get-Random -Count 48 | ForEach-Object {[char]$_})

$config = Get-Content .\bridge-config.example.json -Raw | ConvertFrom-Json
$config.token = $token
$config | ConvertTo-Json -Depth 8 | Set-Content .\bridge-config.json -Encoding UTF8

"globalThis.BROWSER_CODEX_BRIDGE_HTTP_URL = ""http://127.0.0.1:3010"";`n" +
"globalThis.BROWSER_CODEX_BRIDGE_TOKEN = ""$token"";`n" |
  Set-Content .\extension\bridge_settings.js -Encoding UTF8
```

Start the local server:

```powershell
npm start
```

Load the extension:

1. Open `brave://extensions` or `chrome://extensions`.
2. Enable Developer mode.
3. Choose **Load unpacked**.
4. Select the `extension` folder in this repo.

If you edit files under `extension/`, reload the unpacked extension from the browser extension page.

## Quick API

Create headers:

```powershell
$config = Get-Content .\bridge-config.json -Raw | ConvertFrom-Json
$headers = @{ "X-Bridge-Token" = $config.token }
```

Health:

```powershell
Invoke-RestMethod http://127.0.0.1:3010/health -Headers $headers |
  ConvertTo-Json -Depth 8
```

List tabs:

```powershell
$tabs = Invoke-RestMethod http://127.0.0.1:3010/tabs -Headers $headers
$tabs.tabs | Select-Object clientId,id,title,url
```

Capture text and sanitized HTML from a tab:

```powershell
$tab = $tabs.tabs | Where-Object { $_.url -like "https://example.com/*" } | Select-Object -First 1

Invoke-RestMethod "http://127.0.0.1:3010/tab/$($tab.id)/html?clientId=$($tab.clientId)&maxHtmlChars=500000" -Headers $headers |
  ConvertTo-Json -Depth 12
```

Take a screenshot:

```powershell
$body = @{
  clientId = $tab.clientId
  tabId = $tab.id
  name = "example"
} | ConvertTo-Json

Invoke-RestMethod http://127.0.0.1:3010/screenshot -Method Post -Headers $headers -ContentType "application/json" -Body $body |
  ConvertTo-Json -Depth 8
```

Navigate:

```powershell
$body = @{
  clientId = $tab.clientId
  tabId = $tab.id
  url = "https://example.com/page-2"
} | ConvertTo-Json

Invoke-RestMethod http://127.0.0.1:3010/navigate -Method Post -Headers $headers -ContentType "application/json" -Body $body |
  ConvertTo-Json -Depth 8
```

Click:

```powershell
$body = @{
  clientId = $tab.clientId
  tabId = $tab.id
  text = "Next"
  trusted = $true
  waitMs = 1000
} | ConvertTo-Json

Invoke-RestMethod http://127.0.0.1:3010/click -Method Post -Headers $headers -ContentType "application/json" -Body $body |
  ConvertTo-Json -Depth 8
```

Type:

```powershell
$body = @{
  clientId = $tab.clientId
  tabId = $tab.id
  selector = "textarea"
  text = "Typed by Codex through Browser-Codex Bridge."
  clear = $true
  trusted = $true
} | ConvertTo-Json

Invoke-RestMethod http://127.0.0.1:3010/type -Method Post -Headers $headers -ContentType "application/json" -Body $body |
  ConvertTo-Json -Depth 8
```

Trusted input attaches the Chrome debugger only for the duration of the operation. Leave
`trusted` unset to use ordinary DOM events.

Select a local file without submitting the form:

```powershell
$body = @{
  clientId = $tab.clientId
  tabId = $tab.id
  selector = "input[type=file]"
  files = @("C:\\path\\to\\owned-test-file.png")
} | ConvertTo-Json

Invoke-RestMethod http://127.0.0.1:3010/file-input -Method Post -Headers $headers -ContentType "application/json" -Body $body |
  ConvertTo-Json -Depth 8
```

The paths are resolved on the machine running the browser. The bridge validates that the
selector identifies a file input and does not submit the form.

Issue a same-origin request through the selected tab. Browser-controlled headers such as
`Cookie`, `Origin`, and `Host` are rejected:

```powershell
$body = @{
  clientId = $tab.clientId
  tabId = $tab.id
  url = "https://example.com/api/items/123"
  method = "GET"
  headers = @{ Accept = "application/json" }
} | ConvertTo-Json -Depth 6

Invoke-RestMethod http://127.0.0.1:3010/request -Method Post -Headers $headers -ContentType "application/json" -Body $body |
  ConvertTo-Json -Depth 8
```

Start an opt-in network capture for one tab:

```powershell
$body = @{
  clientId = $tab.clientId
  tabId = $tab.id
  includeBodies = $true
  includeHeaders = $false
  redactSensitive = $true
  urlContains = "example.com"
  maxEvents = 500
} | ConvertTo-Json

Invoke-RestMethod http://127.0.0.1:3010/network/start -Method Post -Headers $headers -ContentType "application/json" -Body $body
Invoke-RestMethod "http://127.0.0.1:3010/network/events?tabId=$($tab.id)&clientId=$($tab.clientId)" -Headers $headers

$body = @{ clientId = $tab.clientId; tabId = $tab.id } | ConvertTo-Json
Invoke-RestMethod http://127.0.0.1:3010/network/stop -Method Post -Headers $headers -ContentType "application/json" -Body $body
```

Network capture is disabled by default, kept in memory, bounded by configurable limits,
and redacts common credential fields unless explicitly disabled. Use it only on systems
you own or are authorized to test.

## Endpoints

- `GET /health`
- `GET /clients`
- `GET /tabs`
- `GET /windows`
- `GET /tab/:tabId/html?clientId=...`
- `GET /tab/:tabId/text?clientId=...`
- `GET /active/html?clientId=...`
- `POST /capture`
- `POST /screenshot`
- `POST /navigate`
- `POST /duplicate`
- `POST /close`
- `POST /back`
- `POST /forward`
- `POST /reload`
- `POST /click`
- `POST /type`
- `POST /file-input`
- `POST /request`
- `POST /ui5/set-date`
- `POST /codemirror/set`
- `POST /network/start`
- `POST /network/stop`
- `GET /network/events?tabId=...&clientId=...`
- `POST /network/clear`
- `POST /network/intercept/arm`
- `GET /network/intercepts?tabId=...&clientId=...`

## Limits

The bridge cannot operate browser-internal pages such as `chrome://` or `brave://`, extension pages, browser settings pages, and pages where Chromium blocks extension scripting.

Some site content may live inside closed shadow roots, cross-origin iframes, PDFs, canvases, video, or media elements. Screenshots can still help with visual inspection, but DOM capture may not expose every internal detail.

Network capture uses Chrome DevTools Protocol and cannot attach while another debugger,
such as DevTools, controls the same tab. Incognito tabs require explicitly enabling the
extension in incognito mode.

## Release Checks

Run the offline release checks before publishing:

```powershell
npm run check
```

This verifies JavaScript syntax, version consistency, ignored local configuration, and
the absence of known private paths, target-specific domains, credentials, and capture artifacts.

## License

MIT
