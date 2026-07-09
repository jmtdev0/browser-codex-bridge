try {
  importScripts("bridge_settings.js");
} catch {
  // Local settings are optional; copy bridge_settings.example.js for a real setup.
}

const BRIDGE_HTTP_URL = globalThis.BROWSER_CODEX_BRIDGE_HTTP_URL || "http://127.0.0.1:3010";
const BRIDGE_TOKEN = globalThis.BROWSER_CODEX_BRIDGE_TOKEN || "";
const EXTENSION_VERSION = "0.3.1";

let socket = null;
let reconnectTimer = null;
let reconnectDelayMs = 500;
let pingTimer = null;
let clientIdPromise = null;

connect();

chrome.runtime.onStartup?.addListener(connect);
chrome.runtime.onInstalled?.addListener(connect);
chrome.tabs.onUpdated?.addListener(sendTabEvent);
chrome.tabs.onRemoved?.addListener((tabId, removeInfo) => {
  sendToServer({ type: "tabRemoved", tabId, windowId: removeInfo.windowId });
});
chrome.tabs.onActivated?.addListener((activeInfo) => {
  sendToServer({ type: "tabActivated", tabId: activeInfo.tabId, windowId: activeInfo.windowId });
});
chrome.windows.onFocusChanged?.addListener((windowId) => {
  sendToServer({ type: "windowFocusChanged", windowId });
});

async function connect() {
  if (socket && [WebSocket.CONNECTING, WebSocket.OPEN].includes(socket.readyState)) return;
  clearTimeout(reconnectTimer);

  const wsUrl = `${BRIDGE_HTTP_URL.replace(/^http/, "ws")}/ws?token=${encodeURIComponent(BRIDGE_TOKEN)}`;
  socket = new WebSocket(wsUrl);

  socket.addEventListener("open", async () => {
    reconnectDelayMs = 500;
    sendToServer({
      type: "hello",
      clientId: await getClientId(),
      extensionVersion: EXTENSION_VERSION,
      extensionId: chrome.runtime.id,
      browser: detectBrowser(),
      userAgent: navigator.userAgent,
    });
    startPing();
  });

  socket.addEventListener("message", async (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    await handleServerMessage(message);
  });

  socket.addEventListener("close", scheduleReconnect);
  socket.addEventListener("error", scheduleReconnect);
}

function scheduleReconnect() {
  stopPing();
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, reconnectDelayMs);
  reconnectDelayMs = Math.min(Math.round(reconnectDelayMs * 1.8), 8000);
}

function startPing() {
  stopPing();
  pingTimer = setInterval(async () => {
    sendToServer({
      type: "status",
      clientId: await getClientId(),
      extensionVersion: EXTENSION_VERSION,
      at: new Date().toISOString(),
    });
  }, 25000);
}

function stopPing() {
  if (pingTimer) clearInterval(pingTimer);
  pingTimer = null;
}

async function handleServerMessage(message) {
  if (!message?.commandId) return;

  try {
    if (message.type === "ping") {
      await sendCommandResult(message.commandId, { pong: true, at: new Date().toISOString() });
      return;
    }

    if (message.type === "listTabs") {
      await sendCommandResult(message.commandId, await listBrowserState());
      return;
    }

    if (message.type === "captureTab") {
      await sendCommandResult(message.commandId, await captureTab(message.payload || {}));
      return;
    }

    if (message.type === "navigateTab") {
      await sendCommandResult(message.commandId, await navigateTab(message.payload || {}));
      return;
    }

    if (message.type === "clickTab") {
      await sendCommandResult(message.commandId, await clickTab(message.payload || {}));
      return;
    }

    if (message.type === "typeTab") {
      await sendCommandResult(message.commandId, await typeTab(message.payload || {}));
      return;
    }

    if (message.type === "screenshotTab") {
      await sendCommandResult(message.commandId, await screenshotTab(message.payload || {}));
      return;
    }

    throw new Error(`Unknown command type: ${message.type || "missing"}`);
  } catch (error) {
    await sendCommandResult(message.commandId, null, error);
  }
}

async function sendCommandResult(commandId, payload, error = null) {
  sendToServer({
    type: "commandResult",
    commandId,
    ok: !error,
    error: error ? error.message : null,
    payload,
  });
}

async function listBrowserState() {
  const windows = await chrome.windows.getAll({ populate: true, windowTypes: ["normal"] });
  return {
    client: {
      clientId: await getClientId(),
      extensionVersion: EXTENSION_VERSION,
      extensionId: chrome.runtime.id,
      browser: detectBrowser(),
      userAgent: navigator.userAgent,
    },
    windows: windows.map((windowInfo) => ({
      id: windowInfo.id,
      focused: Boolean(windowInfo.focused),
      incognito: Boolean(windowInfo.incognito),
      state: windowInfo.state || null,
      type: windowInfo.type || null,
      left: windowInfo.left ?? null,
      top: windowInfo.top ?? null,
      width: windowInfo.width ?? null,
      height: windowInfo.height ?? null,
      tabs: (windowInfo.tabs || []).map(summarizeTab),
    })),
  };
}

async function captureTab(options) {
  const tab = await resolveTab(options);
  if (!tab?.id) throw new Error("Could not resolve target tab");
  if (!canCaptureUrl(tab.url)) {
    throw new Error(`Cannot capture this URL with extension scripting: ${tab.url || "unknown"}`);
  }

  const captureOptions = {
    includeHtml: options.includeHtml !== false,
    includeRawHtml: Boolean(options.includeRawHtml),
    includeText: options.includeText !== false,
    includeLinks: options.includeLinks !== false,
    includeControls: options.includeControls !== false,
    keepStyles: Boolean(options.keepStyles),
    maxHtmlChars: clampNumber(Number(options.maxHtmlChars ?? 500000), 1000, 5000000),
    maxTextChars: clampNumber(Number(options.maxTextChars ?? 120000), 1000, 2000000),
    linkLimit: clampNumber(Number(options.linkLimit ?? 500), 0, 5000),
    controlLimit: clampNumber(Number(options.controlLimit ?? 300), 0, 3000),
  };

  const frames = await chrome.scripting.executeScript({
    target: { tabId: tab.id, allFrames: Boolean(options.allFrames) },
    func: capturePage,
    args: [captureOptions],
  });

  return {
    tab: summarizeTab(tab),
    capturedAt: new Date().toISOString(),
    frames: frames.map((frame) => ({
      frameId: frame.frameId,
      documentId: frame.documentId || null,
      result: frame.result || null,
    })),
  };
}

async function navigateTab(options) {
  const tab = await resolveTab(options);
  const url = String(options.url || "").trim();
  if (!tab?.id) throw new Error("Could not resolve target tab");
  if (!/^https?:\/\//i.test(url)) throw new Error("Navigation URL must be http(s)");

  await chrome.tabs.update(tab.id, { url, active: options.active !== false });
  const updated = await waitForTabComplete(tab.id, options.timeoutMs ?? 30000);
  return {
    tab: summarizeTab(updated),
    navigatedAt: new Date().toISOString(),
  };
}

async function clickTab(options) {
  const tab = await resolveTab(options);
  if (!tab?.id) throw new Error("Could not resolve target tab");
  if (!canCaptureUrl(tab.url)) {
    throw new Error(`Cannot click this URL with extension scripting: ${tab.url || "unknown"}`);
  }

  const clickOptions = {
    selector: options.selector || null,
    text: options.text || null,
    x: options.x ?? null,
    y: options.y ?? null,
    button: options.button || "left",
    scrollIntoView: options.scrollIntoView !== false,
  };

  const frames = await chrome.scripting.executeScript({
    target: { tabId: tab.id, frameIds: [0] },
    func: performClick,
    args: [clickOptions],
  });

  const waitMs = clampNumber(Number(options.waitMs ?? 500), 0, 15000);
  if (waitMs) await sleep(waitMs);
  const updated = await chrome.tabs.get(tab.id);

  return {
    tab: summarizeTab(updated),
    clickedAt: new Date().toISOString(),
    result: frames[0]?.result || null,
  };
}

async function typeTab(options) {
  const tab = await resolveTab(options);
  if (!tab?.id) throw new Error("Could not resolve target tab");
  if (!canCaptureUrl(tab.url)) {
    throw new Error(`Cannot type into this URL with extension scripting: ${tab.url || "unknown"}`);
  }

  if (options.activate !== false) {
    await activateTab(tab);
    await sleep(clampNumber(Number(options.preTypeWaitMs ?? 250), 0, 5000));
  }

  const typeOptions = {
    selector: options.selector || null,
    x: options.x ?? null,
    y: options.y ?? null,
    text: String(options.text ?? options.value ?? ""),
    clear: Boolean(options.clear),
    pressEnter: Boolean(options.pressEnter),
    scrollIntoView: options.scrollIntoView !== false,
  };

  const frames = await chrome.scripting.executeScript({
    target: { tabId: tab.id, frameIds: [0] },
    func: performType,
    args: [typeOptions],
  });

  const waitMs = clampNumber(Number(options.waitMs ?? 300), 0, 15000);
  if (waitMs) await sleep(waitMs);
  const updated = await chrome.tabs.get(tab.id);

  return {
    tab: summarizeTab(updated),
    typedAt: new Date().toISOString(),
    result: frames[0]?.result || null,
  };
}

async function screenshotTab(options) {
  const tab = await resolveTab(options);
  if (!tab?.id) throw new Error("Could not resolve target tab");

  await activateTab(tab);
  await sleep(clampNumber(Number(options.waitMs ?? 300), 0, 10000));

  const format = options.format === "jpeg" ? "jpeg" : "png";
  const captureOptions = { format };
  if (format === "jpeg") {
    captureOptions.quality = clampNumber(Number(options.quality ?? 90), 1, 100);
  }

  const updated = await chrome.tabs.get(tab.id);
  const dataUrl = await chrome.tabs.captureVisibleTab(updated.windowId, captureOptions);

  return {
    tab: summarizeTab(updated),
    capturedAt: new Date().toISOString(),
    format,
    dataUrl,
  };
}

async function activateTab(tab) {
  if (tab.windowId !== undefined) {
    await chrome.windows.update(tab.windowId, { focused: true });
  }
  if (tab.id !== undefined) {
    await chrome.tabs.update(tab.id, { active: true });
  }
}

async function resolveTab(options) {
  if (options.tabId !== undefined && options.tabId !== null && options.tabId !== "") {
    return chrome.tabs.get(Number(options.tabId));
  }

  if (options.windowId !== undefined && options.windowId !== null && options.windowId !== "") {
    const tabs = await chrome.tabs.query({ windowId: Number(options.windowId), active: true });
    if (tabs[0]) return tabs[0];
  }

  const focused = await chrome.windows.getLastFocused({ populate: true }).catch(() => null);
  const active = focused?.tabs?.find((tab) => tab.active);
  if (active) return active;

  const tabs = await chrome.tabs.query({ active: true });
  if (tabs[0]) return tabs[0];
  throw new Error("No active tab found");
}

function waitForTabComplete(tabId, timeoutMs) {
  const timeout = clampNumber(Number(timeoutMs || 30000), 1000, 120000);
  const startedAt = Date.now();

  return new Promise((resolve, reject) => {
    const finish = async () => {
      cleanup();
      try {
        resolve(await chrome.tabs.get(tabId));
      } catch (error) {
        reject(error);
      }
    };

    const cleanup = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
    };

    const onUpdated = (updatedTabId, changeInfo, tab) => {
      if (updatedTabId === tabId && changeInfo.status === "complete") {
        cleanup();
        resolve(tab);
      }
    };

    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for tab ${tabId} to finish loading`));
    }, timeout);

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId).then((tab) => {
      if (tab.status === "complete" && Date.now() - startedAt < timeout) finish();
    }, reject);
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sendTabEvent(tabId, changeInfo, tab) {
  if (!tabId || !changeInfo) return;
  if (!("url" in changeInfo) && !("title" in changeInfo) && !("status" in changeInfo)) return;
  sendToServer({
    type: "tabUpdated",
    tab: summarizeTab(tab),
    changeInfo: {
      status: changeInfo.status || null,
      title: changeInfo.title || null,
      url: changeInfo.url || null,
    },
  });
}

function summarizeTab(tab) {
  return {
    id: tab.id,
    windowId: tab.windowId,
    index: tab.index,
    active: Boolean(tab.active),
    highlighted: Boolean(tab.highlighted),
    pinned: Boolean(tab.pinned),
    audible: Boolean(tab.audible),
    muted: Boolean(tab.mutedInfo?.muted),
    incognito: Boolean(tab.incognito),
    status: tab.status || null,
    title: tab.title || "",
    url: tab.url || "",
    favIconUrl: tab.favIconUrl || null,
    canCapture: canCaptureUrl(tab.url),
  };
}

function canCaptureUrl(url) {
  return /^https?:\/\//i.test(String(url || ""));
}

async function getClientId() {
  if (!clientIdPromise) {
    clientIdPromise = (async () => {
      const stored = await chrome.storage.local.get(["browserCodexBridgeClientId"]);
      if (stored.browserCodexBridgeClientId) return stored.browserCodexBridgeClientId;
      const bytes = new Uint32Array(4);
      crypto.getRandomValues(bytes);
      const clientId = [...bytes].map((value) => value.toString(16).padStart(8, "0")).join("");
      await chrome.storage.local.set({ browserCodexBridgeClientId: clientId });
      return clientId;
    })();
  }
  return clientIdPromise;
}

function detectBrowser() {
  const brands = navigator.userAgentData?.brands?.map((brand) => brand.brand).join(", ") || "";
  const userAgent = navigator.userAgent;
  if (/Edg\//i.test(userAgent)) return "Edge";
  if (/OPR\//i.test(userAgent)) return "Opera";
  if (/Brave/i.test(brands)) return "Brave";
  if (/Chrome\//i.test(userAgent)) return "Chrome-or-Brave";
  return "Chromium-compatible";
}

function sendToServer(payload) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(payload));
  return true;
}

function clampNumber(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(value, min), max);
}

function capturePage(options) {
  const capturedAt = new Date().toISOString();
  const text = options.includeText
    ? cleanText(document.body?.innerText || document.documentElement?.innerText || "").slice(0, options.maxTextChars)
    : undefined;

  const result = {
    url: location.href,
    title: document.title,
    capturedAt,
    readyState: document.readyState,
    contentType: document.contentType || null,
    characterSet: document.characterSet || null,
    language: document.documentElement?.lang || null,
    viewport: {
      width: window.innerWidth,
      height: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio,
      scrollX: window.scrollX,
      scrollY: window.scrollY,
    },
    meta: collectMeta(),
    headings: collectHeadings(),
    selection: String(window.getSelection?.() || "").slice(0, 20000),
    text,
  };

  if (options.includeLinks) {
    result.links = collectLinks(options.linkLimit);
  }

  if (options.includeControls) {
    result.controls = collectControls(options.controlLimit);
  }

  if (options.includeHtml) {
    result.html = buildSanitizedHtml(options).slice(0, options.maxHtmlChars);
  }

  if (options.includeRawHtml) {
    result.rawHtml = document.documentElement.outerHTML.slice(0, options.maxHtmlChars);
  }

  return result;

  function collectMeta() {
    return [...document.querySelectorAll("meta")]
      .map((element) => ({
        name: element.getAttribute("name") || element.getAttribute("property") || element.getAttribute("http-equiv") || "",
        content: element.getAttribute("content") || "",
      }))
      .filter((item) => item.name || item.content)
      .slice(0, 200);
  }

  function collectHeadings() {
    return [...document.querySelectorAll("h1,h2,h3,h4,h5,h6")]
      .filter(isVisible)
      .map((element) => ({
        level: Number(element.tagName.slice(1)),
        text: cleanText(element.innerText || element.textContent || "").slice(0, 500),
        selector: cssPath(element),
      }))
      .filter((item) => item.text)
      .slice(0, 300);
  }

  function collectLinks(limit) {
    return [...document.querySelectorAll("a[href]")]
      .filter(isVisible)
      .map((element) => ({
        text: cleanText(element.innerText || element.textContent || "").slice(0, 500),
        href: element.href,
        title: element.getAttribute("title") || null,
        selector: cssPath(element),
      }))
      .filter((item) => item.text || item.href)
      .slice(0, limit);
  }

  function collectControls(limit) {
    const selector = [
      "button",
      "input",
      "textarea",
      "select",
      "summary",
      "[role='button']",
      "[role='link']",
      "[role='menuitem']",
      "[role='option']",
      "[aria-label]",
      "[title]",
      "[contenteditable='true']",
    ].join(",");

    const seen = new Set();
    return [...document.querySelectorAll(selector)]
      .filter(isVisible)
      .map(clickableAncestor)
      .filter((element) => {
        if (seen.has(element)) return false;
        seen.add(element);
        return true;
      })
      .map((element) => {
        const rect = element.getBoundingClientRect();
        return {
          tag: element.tagName,
          role: element.getAttribute("role") || null,
          type: element.getAttribute("type") || null,
          text: cleanText(element.innerText || element.textContent || "").slice(0, 300),
          ariaLabel: element.getAttribute("aria-label") || null,
          title: element.getAttribute("title") || null,
          name: element.getAttribute("name") || null,
          id: element.getAttribute("id") || null,
          placeholder: element.getAttribute("placeholder") || null,
          disabled: Boolean(element.disabled || element.getAttribute("aria-disabled") === "true"),
          selector: cssPath(element),
          rect: {
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
        };
      })
      .filter((item) => item.text || item.ariaLabel || item.title || item.name || item.id || item.placeholder)
      .slice(0, limit);
  }

  function buildSanitizedHtml(captureOptions) {
    const clone = document.documentElement.cloneNode(true);

    for (const element of [...clone.querySelectorAll("script, noscript, template, iframe, object, embed, canvas, video, audio, source")]) {
      element.remove();
    }

    if (!captureOptions.keepStyles) {
      for (const element of [...clone.querySelectorAll("style, link[rel~='stylesheet']")]) {
        element.remove();
      }
    }

    for (const element of [clone, ...clone.querySelectorAll("*")]) {
      if (element.tagName === "INPUT") {
        const type = String(element.getAttribute("type") || "").toLowerCase();
        if (!["checkbox", "radio", "submit", "button", "reset"].includes(type)) {
          element.removeAttribute("value");
        }
      }

      if (element.tagName === "TEXTAREA") {
        element.textContent = "";
      }

      for (const attr of [...element.attributes]) {
        const name = attr.name.toLowerCase();
        if (name.startsWith("on") || name === "srcdoc") {
          element.removeAttribute(attr.name);
        }
      }
    }

    return clone.outerHTML;
  }

  function clickableAncestor(element) {
    return element.closest("button,a,[role='button'],[role='link'],[role='menuitem'],[role='option'],summary,[tabindex]") || element;
  }

  function isVisible(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
    const rect = element.getBoundingClientRect();
    const style = window.getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
  }

  function cleanText(value) {
    return String(value || "")
      .replace(/\u00a0/g, " ")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{4,}/g, "\n\n\n")
      .trim();
  }

  function cssPath(element) {
    const parts = [];
    let current = element;

    while (current && current.nodeType === Node.ELEMENT_NODE && current !== document.documentElement) {
      let part = current.tagName.toLowerCase();
      const id = current.getAttribute("id");
      if (id && id.length <= 80) {
        part += `#${cssEscape(id)}`;
        parts.unshift(part);
        break;
      }

      const stableAttr = ["data-testid", "data-test-id", "aria-label", "name", "role"]
        .map((name) => [name, current.getAttribute(name)])
        .find(([, value]) => value && String(value).length <= 80);
      if (stableAttr) {
        part += `[${stableAttr[0]}="${cssAttrEscape(stableAttr[1])}"]`;
      } else {
        const parent = current.parentElement;
        if (parent) {
          const siblings = [...parent.children].filter((child) => child.tagName === current.tagName);
          if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(current) + 1})`;
        }
      }

      parts.unshift(part);
      current = current.parentElement;
      if (parts.length >= 8) break;
    }

    return parts.join(" > ");
  }

  function cssEscape(value) {
    return String(value).replace(/[^a-zA-Z0-9_-]/g, "\\$&");
  }

  function cssAttrEscape(value) {
    return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  }
}

function performClick(options) {
  let target = null;

  if (options.selector) {
    target = document.querySelector(options.selector);
    if (!target) throw new Error(`No element matches selector: ${options.selector}`);
  } else if (options.text) {
    target = findClickableByText(options.text);
    if (!target) throw new Error(`No clickable element contains text: ${options.text}`);
  } else if (Number.isFinite(Number(options.x)) && Number.isFinite(Number(options.y))) {
    target = document.elementFromPoint(Number(options.x), Number(options.y));
    if (!target) throw new Error(`No element at point ${options.x},${options.y}`);
  } else {
    throw new Error("Click requires selector, text, or x/y coordinates");
  }

  const clickable = clickableAncestor(target);
  if (options.scrollIntoView) {
    clickable.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  }

  const rect = clickable.getBoundingClientRect();
  const x = Number.isFinite(Number(options.x)) ? Number(options.x) : rect.left + rect.width / 2;
  const y = Number.isFinite(Number(options.y)) ? Number(options.y) : rect.top + rect.height / 2;
  const eventInit = {
    bubbles: true,
    cancelable: true,
    view: window,
    clientX: x,
    clientY: y,
    button: options.button === "middle" ? 1 : options.button === "right" ? 2 : 0,
  };

  for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
    clickable.dispatchEvent(new MouseEvent(type, eventInit));
  }

  return {
    clicked: true,
    url: location.href,
    title: document.title,
    element: elementSummary(clickable),
  };

  function findClickableByText(text) {
    const needle = normalizeText(text);
    const selector = [
      "button",
      "a[href]",
      "[role='button']",
      "[role='link']",
      "[role='menuitem']",
      "[role='option']",
      "summary",
      "[tabindex]",
    ].join(",");

    const matches = [...document.querySelectorAll(selector)]
      .filter(isVisible)
      .map((element) => ({ element, text: normalizeText(element.innerText || element.textContent || element.getAttribute("aria-label") || "") }))
      .filter((candidate) => candidate.text.includes(needle));

    if (!matches.length) return null;
    matches.sort((a, b) => {
      const ar = a.element.getBoundingClientRect();
      const br = b.element.getBoundingClientRect();
      return (ar.width * ar.height) - (br.width * br.height);
    });
    return matches[0].element;
  }

  function clickableAncestor(element) {
    return element.closest("button,a,[role='button'],[role='link'],[role='menuitem'],[role='option'],summary,[tabindex]") || element;
  }

  function elementSummary(element) {
    const rect = element.getBoundingClientRect();
    return {
      tag: element.tagName,
      role: element.getAttribute("role") || null,
      type: element.getAttribute("type") || null,
      text: cleanText(element.innerText || element.textContent || "").slice(0, 300),
      ariaLabel: element.getAttribute("aria-label") || null,
      title: element.getAttribute("title") || null,
      href: element.href || null,
      selector: cssPath(element),
      rect: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
    };
  }

  function isVisible(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
    const rect = element.getBoundingClientRect();
    const style = window.getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
  }

  function cleanText(value) {
    return String(value || "")
      .replace(/\u00a0/g, " ")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{4,}/g, "\n\n\n")
      .trim();
  }

  function normalizeText(value) {
    return cleanText(value)
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();
  }

  function cssPath(element) {
    const parts = [];
    let current = element;

    while (current && current.nodeType === Node.ELEMENT_NODE && current !== document.documentElement) {
      let part = current.tagName.toLowerCase();
      const id = current.getAttribute("id");
      if (id && id.length <= 80) {
        part += `#${cssEscape(id)}`;
        parts.unshift(part);
        break;
      }

      const stableAttr = ["data-testid", "data-test-id", "aria-label", "name", "role"]
        .map((name) => [name, current.getAttribute(name)])
        .find(([, value]) => value && String(value).length <= 80);
      if (stableAttr) {
        part += `[${stableAttr[0]}="${cssAttrEscape(stableAttr[1])}"]`;
      } else {
        const parent = current.parentElement;
        if (parent) {
          const siblings = [...parent.children].filter((child) => child.tagName === current.tagName);
          if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(current) + 1})`;
        }
      }

      parts.unshift(part);
      current = current.parentElement;
      if (parts.length >= 8) break;
    }

    return parts.join(" > ");
  }

  function cssEscape(value) {
    return String(value).replace(/[^a-zA-Z0-9_-]/g, "\\$&");
  }

  function cssAttrEscape(value) {
    return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  }
}

function performType(options) {
  const text = String(options.text ?? "");
  if (!text && !options.clear && !options.pressEnter) {
    throw new Error("Type requires non-empty text, clear=true, or pressEnter=true");
  }

  let target = null;
  if (options.selector) {
    target = document.querySelector(options.selector);
    if (!target) throw new Error(`No element matches selector: ${options.selector}`);
  } else if (Number.isFinite(Number(options.x)) && Number.isFinite(Number(options.y))) {
    target = document.elementFromPoint(Number(options.x), Number(options.y));
    if (!target) throw new Error(`No element at point ${options.x},${options.y}`);
  } else {
    target = document.activeElement;
  }

  if (options.scrollIntoView && target?.scrollIntoView) {
    target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  }

  dispatchClick(target, options);

  let editable = findEditable(target) || findEditable(document.activeElement);
  if (!editable) {
    throw new Error("Target is not editable and no editable child/active element was found");
  }

  editable.focus?.();
  if (editable.matches?.("input, textarea")) {
    writeToInput(editable, text, Boolean(options.clear));
  } else if (isContentEditable(editable)) {
    writeToContentEditable(editable, text, Boolean(options.clear));
  } else {
    throw new Error(`Unsupported editable target: ${editable.tagName}`);
  }

  if (options.pressEnter) {
    dispatchKeyboard(editable, "Enter");
  }

  return {
    typed: true,
    url: location.href,
    title: document.title,
    textLength: text.length,
    element: elementSummary(editable),
    valuePreview: readEditableValue(editable).slice(0, 500),
  };

  function findEditable(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return null;
    if (element.matches("textarea, input:not([type='hidden']), [contenteditable='true'], [role='textbox']")) {
      return element;
    }
    const inside = element.querySelector?.("textarea, input:not([type='hidden']), [contenteditable='true'], [role='textbox']");
    if (inside) return inside;
    return element.closest?.("textarea, input:not([type='hidden']), [contenteditable='true'], [role='textbox']") || null;
  }

  function writeToInput(element, value, clear) {
    const current = String(element.value ?? "");
    let next;
    let cursor;
    if (clear) {
      next = value;
      cursor = value.length;
    } else {
      const start = Number.isFinite(element.selectionStart) ? element.selectionStart : current.length;
      const end = Number.isFinite(element.selectionEnd) ? element.selectionEnd : start;
      next = current.slice(0, start) + value + current.slice(end);
      cursor = start + value.length;
    }

    element.value = next;
    element.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: value }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    element.setSelectionRange?.(cursor, cursor);
  }

  function writeToContentEditable(element, value, clear) {
    if (clear) {
      element.textContent = "";
      element.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, inputType: "deleteContent" }));
    }

    const selection = window.getSelection();
    if (!selection.rangeCount || !element.contains(selection.anchorNode)) {
      const range = document.createRange();
      range.selectNodeContents(element);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    }

    const inserted = document.execCommand?.("insertText", false, value);
    if (!inserted && value) {
      const range = selection.getRangeAt(0);
      range.deleteContents();
      range.insertNode(document.createTextNode(value));
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    }

    element.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: value }));
  }

  function dispatchClick(element, clickOptions) {
    if (!element || !Number.isFinite(Number(clickOptions.x)) || !Number.isFinite(Number(clickOptions.y))) {
      element?.click?.();
      return;
    }

    const eventInit = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: Number(clickOptions.x),
      clientY: Number(clickOptions.y),
      button: 0,
    };

    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
      element.dispatchEvent(new MouseEvent(type, eventInit));
    }
  }

  function dispatchKeyboard(element, key) {
    for (const type of ["keydown", "keypress", "keyup"]) {
      element.dispatchEvent(new KeyboardEvent(type, {
        key,
        code: key,
        bubbles: true,
        cancelable: true,
      }));
    }
  }

  function isContentEditable(element) {
    return element?.isContentEditable || element?.getAttribute?.("contenteditable") === "true" || element?.getAttribute?.("role") === "textbox";
  }

  function readEditableValue(element) {
    if (element.matches?.("input, textarea")) return String(element.value ?? "");
    return cleanText(element.innerText || element.textContent || "");
  }

  function elementSummary(element) {
    const rect = element.getBoundingClientRect();
    return {
      tag: element.tagName,
      role: element.getAttribute("role") || null,
      type: element.getAttribute("type") || null,
      text: cleanText(element.innerText || element.textContent || "").slice(0, 300),
      ariaLabel: element.getAttribute("aria-label") || null,
      title: element.getAttribute("title") || null,
      id: element.getAttribute("id") || null,
      name: element.getAttribute("name") || null,
      placeholder: element.getAttribute("placeholder") || null,
      selector: cssPath(element),
      rect: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
    };
  }

  function cleanText(value) {
    return String(value || "")
      .replace(/\u00a0/g, " ")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{4,}/g, "\n\n\n")
      .trim();
  }

  function cssPath(element) {
    const parts = [];
    let current = element;

    while (current && current.nodeType === Node.ELEMENT_NODE && current !== document.documentElement) {
      let part = current.tagName.toLowerCase();
      const id = current.getAttribute("id");
      if (id && id.length <= 80) {
        part += `#${cssEscape(id)}`;
        parts.unshift(part);
        break;
      }

      const stableAttr = ["data-testid", "data-test-id", "aria-label", "name", "role", "placeholder"]
        .map((name) => [name, current.getAttribute(name)])
        .find(([, value]) => value && String(value).length <= 80);
      if (stableAttr) {
        part += `[${stableAttr[0]}="${cssAttrEscape(stableAttr[1])}"]`;
      } else {
        const parent = current.parentElement;
        if (parent) {
          const siblings = [...parent.children].filter((child) => child.tagName === current.tagName);
          if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(current) + 1})`;
        }
      }

      parts.unshift(part);
      current = current.parentElement;
      if (parts.length >= 8) break;
    }

    return parts.join(" > ");
  }

  function cssEscape(value) {
    return String(value).replace(/[^a-zA-Z0-9_-]/g, "\\$&");
  }

  function cssAttrEscape(value) {
    return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  }
}
