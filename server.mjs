import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const config = await loadConfig();
const server = createServer(handleHttp);
const wss = new WebSocketServer({ noServer: true });
const clients = new Map();
const pendingCommands = new Map();

server.on("upgrade", (request, socket, head) => {
  const url = new URL(request.url || "/", `http://${request.headers.host || "127.0.0.1"}`);
  if (url.pathname !== "/ws" || url.searchParams.get("token") !== config.token) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }

  wss.handleUpgrade(request, socket, head, (ws) => {
    wss.emit("connection", ws, request);
  });
});

wss.on("connection", (ws) => {
  const client = {
    id: `pending-${randomUUID()}`,
    ws,
    connectedAt: new Date().toISOString(),
    lastSeenAt: new Date().toISOString(),
    hello: null,
  };
  clients.set(client.id, client);

  ws.on("message", (raw) => {
    let message;
    try {
      message = JSON.parse(raw.toString("utf8"));
    } catch {
      return;
    }
    handleSocketMessage(client, message);
  });

  ws.on("close", () => {
    clients.delete(client.id);
    rejectPendingForClient(client, new Error("Browser extension client disconnected"));
  });

  ws.on("error", () => {
    clients.delete(client.id);
    rejectPendingForClient(client, new Error("Browser extension client errored"));
  });
});

server.listen(config.port, config.host, () => {
  console.log(`Browser-Codex bridge listening on http://${config.host}:${config.port}`);
  if (!config.token || config.token === "replace-with-local-random-token") {
    console.warn("Warning: bridge token is empty or still set to the example value.");
  }
});

async function handleHttp(request, response) {
  const url = new URL(request.url || "/", `http://${request.headers.host || `${config.host}:${config.port}`}`);
  setCorsHeaders(response);

  if (request.method === "OPTIONS") {
    response.writeHead(204);
    response.end();
    return;
  }

  if (!isAuthorized(request)) {
    writeJson(response, 401, { ok: false, error: "Unauthorized: missing or invalid X-Bridge-Token" });
    return;
  }

  try {
    if (request.method === "GET" && url.pathname === "/health") {
      writeJson(response, 200, healthPayload());
      return;
    }

    if (request.method === "GET" && url.pathname === "/clients") {
      writeJson(response, 200, { ok: true, clients: connectedClients().map(publicClientInfo) });
      return;
    }

    if (request.method === "GET" && (url.pathname === "/tabs" || url.pathname === "/windows")) {
      writeJson(response, 200, await browserStatePayload());
      return;
    }

    const tabHtmlMatch = url.pathname.match(/^\/tab\/(\d+)\/html$/);
    if (request.method === "GET" && tabHtmlMatch) {
      const client = resolveClient(url.searchParams.get("clientId"));
      const payload = captureOptionsFromQuery(url, {
        tabId: Number(tabHtmlMatch[1]),
        includeHtml: true,
        includeText: queryBoolean(url, "text", true),
      });
      writeJson(response, 200, await sendCommand(client, "captureTab", payload));
      return;
    }

    const tabTextMatch = url.pathname.match(/^\/tab\/(\d+)\/text$/);
    if (request.method === "GET" && tabTextMatch) {
      const client = resolveClient(url.searchParams.get("clientId"));
      const payload = captureOptionsFromQuery(url, {
        tabId: Number(tabTextMatch[1]),
        includeHtml: false,
        includeText: true,
        includeLinks: queryBoolean(url, "links", false),
        includeControls: queryBoolean(url, "controls", false),
      });
      writeJson(response, 200, await sendCommand(client, "captureTab", payload));
      return;
    }

    if (request.method === "GET" && url.pathname === "/active/html") {
      const client = resolveClient(url.searchParams.get("clientId"));
      const payload = captureOptionsFromQuery(url, {
        includeHtml: true,
        includeText: queryBoolean(url, "text", true),
      });
      writeJson(response, 200, await sendCommand(client, "captureTab", payload));
      return;
    }

    if (request.method === "POST" && url.pathname === "/capture") {
      const body = await readJsonBody(request);
      const client = resolveClient(body.clientId || url.searchParams.get("clientId"));
      const payload = captureOptionsFromBody(body);
      writeJson(response, 200, await sendCommand(client, "captureTab", payload, body.timeoutMs));
      return;
    }

    if (request.method === "POST" && url.pathname === "/navigate") {
      const body = await readJsonBody(request);
      const client = resolveClient(body.clientId || url.searchParams.get("clientId"));
      const payload = actionOptionsFromBody(body);
      if (!payload.url) throw httpError(400, "Missing navigation url");
      writeJson(response, 200, await sendCommand(client, "navigateTab", payload, body.timeoutMs));
      return;
    }

    if (request.method === "POST" && url.pathname === "/duplicate") {
      const body = await readJsonBody(request);
      const client = resolveClient(body.clientId || url.searchParams.get("clientId"));
      const payload = actionOptionsFromBody(body);
      writeJson(response, 200, await sendCommand(client, "duplicateTab", payload, body.timeoutMs));
      return;
    }

    if (request.method === "POST" && url.pathname === "/close") {
      const body = await readJsonBody(request);
      const client = resolveClient(body.clientId || url.searchParams.get("clientId"));
      const payload = actionOptionsFromBody(body);
      writeJson(response, 200, await sendCommand(client, "closeTab", payload, body.timeoutMs));
      return;
    }

    if (request.method === "POST" && url.pathname === "/back") {
      const body = await readJsonBody(request);
      const client = resolveClient(body.clientId || url.searchParams.get("clientId"));
      const payload = actionOptionsFromBody(body);
      writeJson(response, 200, await sendCommand(client, "goBackTab", payload, body.timeoutMs));
      return;
    }

    if (request.method === "POST" && url.pathname === "/forward") {
      const body = await readJsonBody(request);
      const client = resolveClient(body.clientId || url.searchParams.get("clientId"));
      const payload = actionOptionsFromBody(body);
      writeJson(response, 200, await sendCommand(client, "goForwardTab", payload, body.timeoutMs));
      return;
    }

    if (request.method === "POST" && url.pathname === "/reload") {
      const body = await readJsonBody(request);
      const client = resolveClient(body.clientId || url.searchParams.get("clientId"));
      const payload = actionOptionsFromBody(body);
      writeJson(response, 200, await sendCommand(client, "reloadTab", payload, body.timeoutMs));
      return;
    }

    if (request.method === "POST" && url.pathname === "/click") {
      const body = await readJsonBody(request);
      const client = resolveClient(body.clientId || url.searchParams.get("clientId"));
      const payload = actionOptionsFromBody(body);
      if (!payload.selector && !payload.text && (payload.x === undefined || payload.y === undefined)) {
        throw httpError(400, "Click requires selector, text, or x/y coordinates");
      }
      writeJson(response, 200, await sendCommand(client, "clickTab", payload, body.timeoutMs));
      return;
    }

    if (request.method === "POST" && url.pathname === "/type") {
      const body = await readJsonBody(request);
      const client = resolveClient(body.clientId || url.searchParams.get("clientId"));
      const payload = actionOptionsFromBody(body);
      if (!payload.text && !payload.value && !payload.clear && !payload.pressEnter) {
        throw httpError(400, "Type requires text/value, clear=true, or pressEnter=true");
      }
      writeJson(response, 200, await sendCommand(client, "typeTab", payload, body.timeoutMs));
      return;
    }

    if (request.method === "POST" && url.pathname === "/file-input") {
      const body = await readJsonBody(request);
      const client = resolveClient(body.clientId || url.searchParams.get("clientId"));
      const payload = actionOptionsFromBody(body);
      if (!payload.selector) throw httpError(400, "File input requires a selector");
      if (!Array.isArray(payload.files) || payload.files.length < 1 || payload.files.length > 10) {
        throw httpError(400, "File input requires between 1 and 10 file paths");
      }
      writeJson(response, 200, await sendCommand(client, "setFileInput", payload, body.timeoutMs));
      return;
    }

    if (request.method === "POST" && url.pathname === "/request") {
      const body = await readJsonBody(request);
      const client = resolveClient(body.clientId || url.searchParams.get("clientId"));
      const payload = requestOptionsFromBody(body);
      if (payload.tabId === undefined && payload.windowId === undefined) {
        throw httpError(400, "Browser request requires tabId or windowId");
      }
      if (!payload.url) throw httpError(400, "Browser request requires url");
      writeJson(response, 200, await sendCommand(client, "requestTab", payload, body.timeoutMs));
      return;
    }

    if (request.method === "POST" && url.pathname === "/ui5/set-date") {
      const body = await readJsonBody(request);
      const client = resolveClient(body.clientId || url.searchParams.get("clientId"));
      if (body.tabId === undefined && body.windowId === undefined) {
        throw httpError(400, "UI5 date update requires tabId or windowId");
      }
      if (!body.controlId) throw httpError(400, "UI5 date update requires controlId");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(body.date || ""))) {
        throw httpError(400, "UI5 date update requires date in YYYY-MM-DD format");
      }
      writeJson(response, 200, await sendCommand(client, "setUi5Date", {
        tabId: body.tabId,
        windowId: body.windowId,
        controlId: body.controlId,
        date: body.date,
      }, body.timeoutMs));
      return;
    }

    if (request.method === "POST" && url.pathname === "/codemirror/set") {
      const body = await readJsonBody(request);
      const client = resolveClient(body.clientId || url.searchParams.get("clientId"));
      if (body.tabId === undefined && body.windowId === undefined) {
        throw httpError(400, "CodeMirror update requires tabId or windowId");
      }
      if (!body.selector) throw httpError(400, "CodeMirror update requires selector");
      writeJson(response, 200, await sendCommand(client, "setCodeMirrorValue", {
        tabId: body.tabId,
        windowId: body.windowId,
        selector: body.selector,
        text: String(body.text || ""),
      }, body.timeoutMs));
      return;
    }

    if (request.method === "POST" && url.pathname === "/screenshot") {
      const body = await readJsonBody(request);
      const client = resolveClient(body.clientId || url.searchParams.get("clientId"));
      const payload = actionOptionsFromBody(body);
      payload.format = body.format;
      payload.quality = body.quality;
      const result = await sendCommand(client, "screenshotTab", payload, body.timeoutMs);
      const saved = body.save === false ? result : await saveScreenshotResult(result, body.name);
      if (body.includeDataUrl !== true) delete saved.dataUrl;
      writeJson(response, 200, saved);
      return;
    }

    if (request.method === "POST" && url.pathname === "/network/start") {
      const body = await readJsonBody(request);
      const client = resolveClient(body.clientId || url.searchParams.get("clientId"));
      const payload = networkOptionsFromBody(body);
      if (payload.tabId === undefined && payload.windowId === undefined) {
        throw httpError(400, "Network capture requires tabId or windowId");
      }
      writeJson(response, 200, await sendCommand(client, "startNetworkCapture", payload, body.timeoutMs));
      return;
    }

    if (request.method === "POST" && url.pathname === "/network/stop") {
      const body = await readJsonBody(request);
      const client = resolveClient(body.clientId || url.searchParams.get("clientId"));
      const payload = { tabId: body.tabId, reason: body.reason };
      if (payload.tabId === undefined) throw httpError(400, "Stopping network capture requires tabId");
      writeJson(response, 200, await sendCommand(client, "stopNetworkCapture", payload, body.timeoutMs));
      return;
    }

    if (request.method === "GET" && url.pathname === "/network/events") {
      const client = resolveClient(url.searchParams.get("clientId"));
      const tabId = Number(url.searchParams.get("tabId"));
      if (!Number.isInteger(tabId)) throw httpError(400, "Network events require a numeric tabId");
      writeJson(response, 200, await sendCommand(client, "getNetworkEvents", { tabId }));
      return;
    }

    if (request.method === "POST" && url.pathname === "/network/clear") {
      const body = await readJsonBody(request);
      const client = resolveClient(body.clientId || url.searchParams.get("clientId"));
      if (body.tabId === undefined) throw httpError(400, "Clearing network events requires tabId");
      writeJson(response, 200, await sendCommand(client, "clearNetworkEvents", { tabId: body.tabId }, body.timeoutMs));
      return;
    }

    if (request.method === "POST" && url.pathname === "/network/intercept/arm") {
      const body = await readJsonBody(request);
      const client = resolveClient(body.clientId || url.searchParams.get("clientId"));
      if (body.tabId === undefined) throw httpError(400, "Arming an intercept requires tabId");
      if (!body.urlContains) throw httpError(400, "Arming an intercept requires urlContains");
      const payload = {
        tabId: body.tabId,
        method: body.method,
        urlContains: body.urlContains,
        redactSensitive: body.redactSensitive !== false,
      };
      writeJson(response, 200, await sendCommand(client, "armNetworkIntercept", payload, body.timeoutMs));
      return;
    }

    if (request.method === "GET" && url.pathname === "/network/intercepts") {
      const client = resolveClient(url.searchParams.get("clientId"));
      const tabId = Number(url.searchParams.get("tabId"));
      if (!Number.isInteger(tabId)) throw httpError(400, "Network intercepts require a numeric tabId");
      writeJson(response, 200, await sendCommand(client, "getNetworkIntercepts", { tabId }));
      return;
    }

    writeJson(response, 404, {
      ok: false,
      error: "Not found",
      endpoints: [
        "GET /health",
        "GET /clients",
        "GET /tabs",
        "GET /windows",
        "GET /tab/:tabId/html?clientId=...",
        "GET /tab/:tabId/text?clientId=...",
        "GET /active/html?clientId=...",
        "POST /capture",
        "POST /navigate",
        "POST /duplicate",
        "POST /close",
        "POST /back",
        "POST /forward",
        "POST /reload",
        "POST /click",
        "POST /type",
        "POST /file-input",
        "POST /request",
        "POST /ui5/set-date",
        "POST /codemirror/set",
        "POST /screenshot",
        "POST /network/start",
        "POST /network/stop",
        "GET /network/events?tabId=...&clientId=...",
        "POST /network/clear",
        "POST /network/intercept/arm",
        "GET /network/intercepts?tabId=...&clientId=...",
      ],
    });
  } catch (error) {
    writeJson(response, error.statusCode || 500, { ok: false, error: error.message });
  }
}

function handleSocketMessage(client, message) {
  client.lastSeenAt = new Date().toISOString();

  if (message.type === "hello") {
    registerClient(client, message);
    return;
  }

  if (message.type === "status") {
    client.hello = { ...(client.hello || {}), ...message };
    return;
  }

  if (message.type === "commandResult" && message.commandId) {
    const pending = pendingCommands.get(message.commandId);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingCommands.delete(message.commandId);
    if (message.ok) {
      pending.resolve({ ok: true, client: publicClientInfo(pending.client), ...message.payload });
    } else {
      pending.reject(new Error(message.error || "Browser extension command failed"));
    }
  }
}

function registerClient(client, hello) {
  const requestedId = String(hello.clientId || "").trim();
  if (requestedId && requestedId !== client.id) {
    const existing = clients.get(requestedId);
    if (existing && existing !== client) {
      existing.ws.close();
      rejectPendingForClient(existing, new Error("Browser extension client replaced by a newer connection"));
    }
    clients.delete(client.id);
    client.id = requestedId;
    clients.set(client.id, client);
  }

  client.hello = {
    clientId: client.id,
    extensionVersion: hello.extensionVersion || null,
    extensionId: hello.extensionId || null,
    browser: hello.browser || null,
    userAgent: hello.userAgent || null,
  };
}

function sendCommand(client, type, payload = {}, timeoutMs = config.request_timeout_ms) {
  if (!client || client.ws.readyState !== WebSocket.OPEN) {
    throw httpError(503, "No connected browser extension client");
  }

  const commandId = randomUUID();
  const timeout = clampNumber(Number(timeoutMs || config.request_timeout_ms), 1000, 120000);

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingCommands.delete(commandId);
      reject(new Error(`Timed out waiting for browser extension command: ${type}`));
    }, timeout);

    pendingCommands.set(commandId, { client, resolve, reject, timer });
    client.ws.send(JSON.stringify({ type, commandId, payload }), (error) => {
      if (!error) return;
      clearTimeout(timer);
      pendingCommands.delete(commandId);
      reject(error);
    });
  });
}

async function browserStatePayload() {
  const active = connectedClients();
  if (!active.length) {
    return { ok: true, clients: [], windows: [], tabs: [], warning: "No browser extension clients connected" };
  }

  const states = await Promise.all(active.map(async (client) => {
    try {
      return await sendCommand(client, "listTabs");
    } catch (error) {
      return {
        ok: false,
        client: publicClientInfo(client),
        error: error.message,
        windows: [],
      };
    }
  }));

  const windows = [];
  const tabs = [];
  for (const state of states) {
    const clientInfo = state.client || {};
    for (const windowInfo of state.windows || []) {
      const taggedWindow = {
        ...windowInfo,
        clientId: clientInfo.clientId,
        browser: clientInfo.browser,
      };
      windows.push(taggedWindow);
      for (const tab of windowInfo.tabs || []) {
        tabs.push({
          ...tab,
          clientId: clientInfo.clientId,
          browser: clientInfo.browser,
          browserWindowId: windowInfo.id,
        });
      }
    }
  }

  return {
    ok: true,
    clients: states.map((state) => state.client).filter(Boolean),
    windows,
    tabs,
  };
}

function captureOptionsFromQuery(url, defaults = {}) {
  return {
    ...defaults,
    includeHtml: queryBoolean(url, "html", defaults.includeHtml !== false),
    includeRawHtml: queryBoolean(url, "raw", false),
    includeText: queryBoolean(url, "text", defaults.includeText !== false),
    includeLinks: queryBoolean(url, "links", defaults.includeLinks !== false),
    includeControls: queryBoolean(url, "controls", defaults.includeControls !== false),
    keepStyles: queryBoolean(url, "styles", false),
    allFrames: queryBoolean(url, "allFrames", false),
    maxHtmlChars: Number(url.searchParams.get("maxHtmlChars") || config.capture_max_html_chars),
    maxTextChars: Number(url.searchParams.get("maxTextChars") || config.capture_max_text_chars),
    linkLimit: Number(url.searchParams.get("linkLimit") || config.capture_link_limit),
    controlLimit: Number(url.searchParams.get("controlLimit") || config.capture_control_limit),
  };
}

function captureOptionsFromBody(body) {
  return {
    tabId: body.tabId,
    windowId: body.windowId,
    includeHtml: body.includeHtml !== false,
    includeRawHtml: Boolean(body.includeRawHtml),
    includeText: body.includeText !== false,
    includeLinks: body.includeLinks !== false,
    includeControls: body.includeControls !== false,
    keepStyles: Boolean(body.keepStyles),
    allFrames: Boolean(body.allFrames),
    maxHtmlChars: Number(body.maxHtmlChars || config.capture_max_html_chars),
    maxTextChars: Number(body.maxTextChars || config.capture_max_text_chars),
    linkLimit: Number(body.linkLimit || config.capture_link_limit),
    controlLimit: Number(body.controlLimit || config.capture_control_limit),
  };
}

function actionOptionsFromBody(body) {
  return {
    tabId: body.tabId,
    windowId: body.windowId,
    url: body.url,
    selector: body.selector,
    text: body.text,
    value: body.value,
    files: body.files,
    x: body.x,
    y: body.y,
    button: body.button,
    active: body.active,
    activate: body.activate,
    bypassCache: body.bypassCache,
    waitMs: body.waitMs,
    preTypeWaitMs: body.preTypeWaitMs,
    scrollIntoView: body.scrollIntoView,
    clear: body.clear,
    pressEnter: body.pressEnter,
    trusted: body.trusted,
    timeoutMs: body.timeoutMs,
  };
}

function requestOptionsFromBody(body) {
  return {
    tabId: body.tabId,
    windowId: body.windowId,
    url: body.url,
    method: body.method,
    headers: body.headers,
    body: body.body,
    bodyBase64: body.bodyBase64,
    maxResponseChars: body.maxResponseChars,
    timeoutMs: body.timeoutMs,
  };
}

function networkOptionsFromBody(body) {
  return {
    tabId: body.tabId,
    windowId: body.windowId,
    includeBodies: body.includeBodies === true,
    includeHeaders: body.includeHeaders === true,
    redactSensitive: body.redactSensitive !== false,
    maxBodyChars: body.maxBodyChars,
    maxEvents: body.maxEvents,
    urlContains: body.urlContains,
  };
}

async function saveScreenshotResult(result, name) {
  const match = String(result.dataUrl || "").match(/^data:image\/([a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!match) throw new Error("Screenshot result did not contain an image data URL");

  const ext = match[1].toLowerCase() === "jpeg" ? "jpg" : "png";
  const safeName = slugify(name || result.tab?.title || "screenshot");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = path.join(__dirname, "captures", "screenshots");
  const file = path.join(dir, `${stamp}-${safeName}.${ext}`);

  await mkdir(dir, { recursive: true });
  await writeFile(file, Buffer.from(match[2], "base64"));

  return {
    ...result,
    screenshotFile: file,
  };
}

function slugify(value) {
  return String(value || "screenshot")
    .normalize("NFKD")
    .replace(/[^\w.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "screenshot";
}

function resolveClient(clientId) {
  const active = connectedClients();
  if (clientId) {
    const client = clients.get(String(clientId));
    if (!client || client.ws.readyState !== WebSocket.OPEN) {
      throw httpError(404, `Browser extension client not found or disconnected: ${clientId}`);
    }
    return client;
  }

  if (active.length === 1) return active[0];
  if (!active.length) throw httpError(503, "No browser extension clients connected");
  throw httpError(400, "Multiple browser clients are connected; pass clientId from /tabs or /clients");
}

function connectedClients() {
  return [...clients.values()].filter((client) => client.ws.readyState === WebSocket.OPEN && client.hello);
}

function publicClientInfo(client) {
  return {
    clientId: client.id,
    connectedAt: client.connectedAt,
    lastSeenAt: client.lastSeenAt,
    extensionVersion: client.hello?.extensionVersion || null,
    extensionId: client.hello?.extensionId || null,
    browser: client.hello?.browser || null,
    userAgent: client.hello?.userAgent || null,
  };
}

function healthPayload() {
  const active = connectedClients();
  return {
    ok: true,
    server: {
      name: "browser-codex-bridge",
      host: config.host,
      port: config.port,
    },
    extensionConnected: active.length > 0,
    clientCount: active.length,
    clients: active.map(publicClientInfo),
    pendingCommands: pendingCommands.size,
  };
}

function rejectPendingForClient(client, error) {
  for (const [commandId, pending] of pendingCommands) {
    if (pending.client !== client) continue;
    clearTimeout(pending.timer);
    pendingCommands.delete(commandId);
    pending.reject(error);
  }
}

async function loadConfig() {
  const configPath = path.join(__dirname, "bridge-config.json");
  const examplePath = path.join(__dirname, "bridge-config.example.json");
  let raw;
  try {
    raw = await readFile(configPath, "utf8");
  } catch {
    raw = await readFile(examplePath, "utf8");
  }

  const parsed = JSON.parse(raw);
  return {
    host: parsed.host || "127.0.0.1",
    port: Number(parsed.port || 3010),
    token: String(parsed.token || ""),
    request_timeout_ms: Number(parsed.request_timeout_ms || 15000),
    capture_max_html_chars: Number(parsed.capture_max_html_chars || 500000),
    capture_max_text_chars: Number(parsed.capture_max_text_chars || 120000),
    capture_link_limit: Number(parsed.capture_link_limit || 500),
    capture_control_limit: Number(parsed.capture_control_limit || 300),
  };
}

function isAuthorized(request) {
  return request.headers["x-bridge-token"] === config.token;
}

function queryBoolean(url, name, defaultValue) {
  if (!url.searchParams.has(name)) return defaultValue;
  const value = String(url.searchParams.get(name) || "").toLowerCase();
  return ["1", "true", "yes", "on"].includes(value);
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 2_000_000) {
        reject(httpError(413, "Request body too large"));
        request.destroy();
      }
    });
    request.on("end", () => {
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(httpError(400, `Invalid JSON: ${error.message}`));
      }
    });
    request.on("error", reject);
  });
}

function setCorsHeaders(response) {
  response.setHeader("Access-Control-Allow-Origin", "http://127.0.0.1");
  response.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Bridge-Token");
  response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
}

function writeJson(response, statusCode, payload) {
  response.writeHead(statusCode, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(payload, null, 2));
}

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function clampNumber(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(value, min), max);
}
