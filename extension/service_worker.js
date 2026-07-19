try {
  importScripts("bridge_settings.js");
} catch {
  // Local settings are optional; copy bridge_settings.example.js for a real setup.
}

const BRIDGE_HTTP_URL = globalThis.BROWSER_CODEX_BRIDGE_HTTP_URL || "http://127.0.0.1:3010";
const BRIDGE_TOKEN = globalThis.BROWSER_CODEX_BRIDGE_TOKEN || "";
const EXTENSION_VERSION = "0.6.1";

const NETWORK_MAX_EVENTS = 1000;
const NETWORK_MAX_BODY_CHARS = 200000;

let socket = null;
let reconnectTimer = null;
let reconnectDelayMs = 500;
let pingTimer = null;
let clientIdPromise = null;
const networkSessions = new Map();

chrome.debugger.onEvent.addListener(handleDebuggerEvent);
chrome.debugger.onDetach.addListener(handleDebuggerDetach);

connect();

chrome.runtime.onStartup?.addListener(connect);
chrome.runtime.onInstalled?.addListener(connect);
chrome.tabs.onUpdated?.addListener(sendTabEvent);
chrome.tabs.onRemoved?.addListener((tabId, removeInfo) => {
  sendToServer({ type: "tabRemoved", tabId, windowId: removeInfo.windowId });
  void stopNetworkCapture({ tabId, reason: "tabRemoved" });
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

    if (message.type === "duplicateTab") {
      await sendCommandResult(message.commandId, await duplicateTab(message.payload || {}));
      return;
    }

    if (message.type === "closeTab") {
      await sendCommandResult(message.commandId, await closeTab(message.payload || {}));
      return;
    }

    if (message.type === "goBackTab") {
      await sendCommandResult(message.commandId, await moveHistoryTab(message.payload || {}, "back"));
      return;
    }

    if (message.type === "goForwardTab") {
      await sendCommandResult(message.commandId, await moveHistoryTab(message.payload || {}, "forward"));
      return;
    }

    if (message.type === "reloadTab") {
      await sendCommandResult(message.commandId, await reloadTab(message.payload || {}));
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

    if (message.type === "setFileInput") {
      await sendCommandResult(message.commandId, await setFileInput(message.payload || {}));
      return;
    }


    if (message.type === "requestTab") {
      await sendCommandResult(message.commandId, await requestTab(message.payload || {}));
      return;
    }

    if (message.type === "setUi5Date") {
      await sendCommandResult(message.commandId, await setUi5Date(message.payload || {}));
      return;
    }

    if (message.type === "setCodeMirrorValue") {
      await sendCommandResult(message.commandId, await setCodeMirrorValue(message.payload || {}));
      return;
    }

    if (message.type === "screenshotTab") {
      await sendCommandResult(message.commandId, await screenshotTab(message.payload || {}));
      return;
    }

    if (message.type === "startNetworkCapture") {
      await sendCommandResult(message.commandId, await startNetworkCapture(message.payload || {}));
      return;
    }

    if (message.type === "stopNetworkCapture") {
      await sendCommandResult(message.commandId, await stopNetworkCapture(message.payload || {}));
      return;
    }

    if (message.type === "getNetworkEvents") {
      await sendCommandResult(message.commandId, await getNetworkEvents(message.payload || {}));
      return;
    }

    if (message.type === "clearNetworkEvents") {
      await sendCommandResult(message.commandId, await clearNetworkEvents(message.payload || {}));
      return;
    }

    if (message.type === "armNetworkIntercept") {
      await sendCommandResult(message.commandId, await armNetworkIntercept(message.payload || {}));
      return;
    }

    if (message.type === "getNetworkIntercepts") {
      await sendCommandResult(message.commandId, await getNetworkIntercepts(message.payload || {}));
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

async function duplicateTab(options) {
  const tab = await resolveTab(options);
  if (!tab?.id) throw new Error("Could not resolve target tab");

  const duplicated = await chrome.tabs.duplicate(tab.id);
  if (!duplicated?.id) throw new Error("Could not duplicate target tab");

  if (options.active === false) {
    await chrome.tabs.update(duplicated.id, { active: false });
  }
  const updated = await waitForTabComplete(duplicated.id, options.timeoutMs ?? 30000);
  return {
    sourceTabId: tab.id,
    tab: summarizeTab(updated),
    duplicatedAt: new Date().toISOString(),
  };
}

async function closeTab(options) {
  const tab = await resolveTab(options);
  if (!tab?.id) throw new Error("Could not resolve target tab");

  await chrome.tabs.remove(tab.id);
  return {
    tabId: tab.id,
    closedAt: new Date().toISOString(),
  };
}

async function moveHistoryTab(options, direction) {
  const tab = await resolveTab(options);
  if (!tab?.id) throw new Error("Could not resolve target tab");

  const target = { tabId: tab.id };
  let attachedHere = false;
  try {
    try {
      await chrome.debugger.attach(target, "1.3");
      attachedHere = true;
    } catch (error) {
      if (!String(error?.message || error).toLowerCase().includes("already attached")) throw error;
    }

    const history = await chrome.debugger.sendCommand(target, "Page.getNavigationHistory");
    const offset = direction === "back" ? -1 : 1;
    const nextIndex = Number(history.currentIndex) + offset;
    const entries = Array.isArray(history.entries) ? history.entries : [];
    const nextEntry = entries[nextIndex];
    if (!nextEntry?.id) {
      throw new Error(`Cannot go ${direction}: no adjacent page in history`);
    }

    await chrome.debugger.sendCommand(target, "Page.navigateToHistoryEntry", {
      entryId: nextEntry.id,
    });
    const updated = await waitForTabComplete(tab.id, options.timeoutMs ?? 30000);
    return {
      direction,
      tab: summarizeTab(updated),
      navigatedAt: new Date().toISOString(),
    };
  } finally {
    if (attachedHere) await chrome.debugger.detach(target).catch(() => {});
  }
}

async function reloadTab(options) {
  const tab = await resolveTab(options);
  if (!tab?.id) throw new Error("Could not resolve target tab");

  await chrome.tabs.reload(tab.id, { bypassCache: Boolean(options.bypassCache) });
  const updated = await waitForTabComplete(tab.id, options.timeoutMs ?? 30000);
  return {
    bypassCache: Boolean(options.bypassCache),
    tab: summarizeTab(updated),
    reloadedAt: new Date().toISOString(),
  };
}

async function clickTab(options) {
  const tab = await resolveTab(options);
  if (!tab?.id) throw new Error("Could not resolve target tab");
  if (!canCaptureUrl(tab.url)) {
    throw new Error(`Cannot click this URL with extension scripting: ${tab.url || "unknown"}`);
  }

  if (options.trusted === true) {
    return clickTabWithDebugger(tab, options);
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

async function clickTabWithDebugger(tab, options) {
  await activateTab(tab);
  await sleep(clampNumber(Number(options.preClickWaitMs ?? 200), 0, 5000));

  const located = await chrome.scripting.executeScript({
    target: { tabId: tab.id, frameIds: [0] },
    world: "MAIN",
    func: locateClickableForTrustedInput,
    args: [{
      selector: options.selector || null,
      text: options.text || null,
      x: options.x ?? null,
      y: options.y ?? null,
      scrollIntoView: options.scrollIntoView !== false,
    }],
  });
  if (located[0]?.error) throw new Error(located[0].error.message || String(located[0].error));

  const point = located[0]?.result;
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    throw new Error("Could not resolve trusted click coordinates");
  }

  const target = { tabId: tab.id };
  let attachedHere = false;
  try {
    try {
      await chrome.debugger.attach(target, "1.3");
      attachedHere = true;
    } catch (error) {
      if (!String(error?.message || error).toLowerCase().includes("already attached")) throw error;
    }

    const button = options.button === "middle" ? "middle" : options.button === "right" ? "right" : "left";
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: point.x,
      y: point.y,
      button: "none",
    });
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: point.x,
      y: point.y,
      button,
      clickCount: 1,
    });
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: point.x,
      y: point.y,
      button,
      clickCount: 1,
    });
  } finally {
    if (attachedHere) await chrome.debugger.detach(target).catch(() => {});
  }

  const waitMs = clampNumber(Number(options.waitMs ?? 500), 0, 15000);
  if (waitMs) await sleep(waitMs);
  return {
    tab: summarizeTab(await chrome.tabs.get(tab.id)),
    clickedAt: new Date().toISOString(),
    result: {
      clicked: true,
      trusted: true,
      element: point.element,
    },
  };
}

function locateClickableForTrustedInput(options) {
  let target = null;
  if (options.selector) {
    target = document.querySelector(options.selector);
    if (!target) throw new Error(`No element matches selector: ${options.selector}`);
  } else if (options.text) {
    const needle = normalize(options.text);
    const candidates = [...document.querySelectorAll("button,a[href],[role='button'],[role='link'],[role='menuitem'],[role='option'],summary,[tabindex]")]
      .filter((element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
      })
      .map((element) => ({ element, text: normalize(element.innerText || element.textContent || element.getAttribute("aria-label") || "") }))
      .filter((candidate) => candidate.text.includes(needle));
    candidates.sort((a, b) => {
      const ar = a.element.getBoundingClientRect();
      const br = b.element.getBoundingClientRect();
      return (ar.width * ar.height) - (br.width * br.height);
    });
    target = candidates[0]?.element || null;
    if (!target) throw new Error(`No clickable element contains text: ${options.text}`);
  } else if (Number.isFinite(Number(options.x)) && Number.isFinite(Number(options.y))) {
    target = document.elementFromPoint(Number(options.x), Number(options.y));
    if (!target) throw new Error(`No element at point ${options.x},${options.y}`);
  } else {
    throw new Error("Trusted click requires selector, text, or x/y coordinates");
  }

  const clickable = target.closest?.("button,a,[role='button'],[role='link'],[role='menuitem'],[role='option'],summary,[tabindex]") || target;
  if (options.scrollIntoView && clickable.scrollIntoView) {
    clickable.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  }
  const rect = clickable.getBoundingClientRect();
  return {
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height / 2,
    element: {
      tag: clickable.tagName,
      id: clickable.id || null,
      type: clickable.getAttribute("type") || null,
      role: clickable.getAttribute("role") || null,
      text: normalize(clickable.innerText || clickable.textContent || "").slice(0, 200),
    },
  };

  function normalize(value) {
    return String(value || "").replace(/\s+/g, " ").trim().toLowerCase();
  }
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

  if (options.trusted === true) {
    return typeTabWithDebugger(tab, options);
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

async function typeTabWithDebugger(tab, options) {
  const action = {
    selector: options.selector || null,
    x: options.x ?? null,
    y: options.y ?? null,
    text: String(options.text ?? options.value ?? ""),
    clear: Boolean(options.clear),
    pressEnter: Boolean(options.pressEnter),
    scrollIntoView: options.scrollIntoView !== false,
  };

  const focused = await chrome.scripting.executeScript({
    target: { tabId: tab.id, frameIds: [0] },
    world: "MAIN",
    func: focusEditableForTrustedInput,
    args: [action],
  });
  if (focused[0]?.error) throw new Error(focused[0].error.message || String(focused[0].error));

  const target = { tabId: tab.id };
  let attachedHere = false;
  try {
    try {
      await chrome.debugger.attach(target, "1.3");
      attachedHere = true;
    } catch (error) {
      if (!String(error?.message || error).toLowerCase().includes("already attached")) throw error;
    }

    if (action.clear) {
      await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", {
        type: "keyDown",
        modifiers: 2,
        key: "a",
        code: "KeyA",
        windowsVirtualKeyCode: 65,
        nativeVirtualKeyCode: 65,
      });
      await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", {
        type: "keyUp",
        modifiers: 2,
        key: "a",
        code: "KeyA",
        windowsVirtualKeyCode: 65,
        nativeVirtualKeyCode: 65,
      });
      await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Backspace",
        code: "Backspace",
        windowsVirtualKeyCode: 8,
        nativeVirtualKeyCode: 8,
      });
      await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Backspace",
        code: "Backspace",
        windowsVirtualKeyCode: 8,
        nativeVirtualKeyCode: 8,
      });
    }

    if (action.text) {
      await chrome.debugger.sendCommand(target, "Input.insertText", { text: action.text });
    }

    if (action.pressEnter) {
      await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      });
      await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      });
    }
  } finally {
    if (attachedHere) await chrome.debugger.detach(target).catch(() => {});
  }

  const waitMs = clampNumber(Number(options.waitMs ?? 300), 0, 15000);
  if (waitMs) await sleep(waitMs);
  return {
    tab: summarizeTab(await chrome.tabs.get(tab.id)),
    typedAt: new Date().toISOString(),
    result: {
      trusted: true,
      textLength: action.text.length,
      element: focused[0]?.result || null,
    },
  };
}

function focusEditableForTrustedInput(options) {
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

  const editable = target?.matches?.("textarea, input:not([type='hidden']), [contenteditable='true'], [role='textbox']")
    ? target
    : target?.querySelector?.("textarea, input:not([type='hidden']), [contenteditable='true'], [role='textbox']")
      || target?.closest?.("textarea, input:not([type='hidden']), [contenteditable='true'], [role='textbox']");
  if (!editable) throw new Error("Target is not editable and no editable child was found");

  if (options.scrollIntoView && editable.scrollIntoView) {
    editable.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  }
  editable.focus();
  editable.click();
  return {
    tag: editable.tagName,
    id: editable.id || null,
    name: editable.getAttribute("name") || null,
    type: editable.getAttribute("type") || null,
  };
}

async function setFileInput(options) {
  const tab = await resolveTab(options);
  if (!tab?.id) throw new Error("Could not resolve target tab");
  if (!canCaptureUrl(tab.url)) {
    throw new Error(`Cannot set a file input on this URL: ${tab.url || "unknown"}`);
  }

  const selector = String(options.selector || "").trim();
  const files = Array.isArray(options.files)
    ? options.files.map((file) => String(file || "").trim()).filter(Boolean)
    : [];
  if (!selector) throw new Error("File input requires a selector");
  if (files.length < 1 || files.length > 10) {
    throw new Error("File input requires between 1 and 10 file paths");
  }
  if (files.some((file) => !isAbsoluteFilePath(file))) {
    throw new Error("File input paths must be absolute paths on the browser machine");
  }

  if (options.activate !== false) {
    await activateTab(tab);
    await sleep(clampNumber(Number(options.preTypeWaitMs ?? 250), 0, 5000));
  }

  const target = { tabId: tab.id };
  let attachedHere = false;
  try {
    try {
      await chrome.debugger.attach(target, "1.3");
      attachedHere = true;
    } catch (error) {
      if (!String(error?.message || error).toLowerCase().includes("already attached")) throw error;
    }

    const document = await chrome.debugger.sendCommand(target, "DOM.getDocument", {
      depth: -1,
      pierce: true,
    });
    const match = await chrome.debugger.sendCommand(target, "DOM.querySelector", {
      nodeId: document.root.nodeId,
      selector,
    });
    if (!match?.nodeId) throw new Error(`No element matches selector: ${selector}`);

    const description = await chrome.debugger.sendCommand(target, "DOM.describeNode", {
      nodeId: match.nodeId,
    });
    const node = description?.node || {};
    const attributes = Array.isArray(node.attributes) ? node.attributes : [];
    const attributeMap = {};
    for (let index = 0; index < attributes.length; index += 2) {
      attributeMap[String(attributes[index]).toLowerCase()] = String(attributes[index + 1] || "");
    }
    if (String(node.nodeName || "").toLowerCase() !== "input" || attributeMap.type.toLowerCase() !== "file") {
      throw new Error(`Selector does not identify an input[type=file]: ${selector}`);
    }

    await chrome.debugger.sendCommand(target, "DOM.setFileInputFiles", {
      nodeId: match.nodeId,
      files,
    });

    const frames = await chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [0] },
      world: "MAIN",
      func: dispatchFileInputEvents,
      args: [selector],
    });
    if (frames[0]?.error) throw new Error(frames[0].error.message || String(frames[0].error));

    return {
      tab: summarizeTab(await chrome.tabs.get(tab.id)),
      selector,
      files: files.map((file) => file.split(/[\\/]/).pop()),
      result: frames[0]?.result || null,
      setAt: new Date().toISOString(),
    };
  } finally {
    if (attachedHere) await chrome.debugger.detach(target).catch(() => {});
  }
}

function isAbsoluteFilePath(value) {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value);
}

function dispatchFileInputEvents(selector) {
  const input = document.querySelector(selector);
  if (!input || input.tagName !== "INPUT" || input.type !== "file") {
    throw new Error(`Selector does not identify an input[type=file]: ${selector}`);
  }
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
  return {
    selectedCount: input.files?.length || 0,
    names: Array.from(input.files || [], (file) => file.name),
  };
}

async function requestTab(options) {
  const tab = await resolveTab(options);
  if (!tab?.id) throw new Error("Could not resolve target tab");
  if (!canCaptureUrl(tab.url)) {
    throw new Error(`Cannot issue a browser request from this URL: ${tab.url || "unknown"}`);
  }

  const requestOptions = {
    url: String(options.url || "").trim(),
    method: String(options.method || "GET").toUpperCase(),
    headers: options.headers && typeof options.headers === "object" ? options.headers : {},
    body: options.body === undefined || options.body === null ? null : String(options.body),
    bodyBase64: options.bodyBase64 === undefined || options.bodyBase64 === null ? null : String(options.bodyBase64),
    maxResponseChars: clampNumber(Number(options.maxResponseChars ?? 200000), 1000, 2000000),
  };

  const frames = await chrome.scripting.executeScript({
    target: { tabId: tab.id, frameIds: [0] },
    world: "MAIN",
    func: performSameOriginRequest,
    args: [requestOptions],
  });
  if (frames[0]?.error) throw new Error(frames[0].error.message || String(frames[0].error));

  return {
    tab: summarizeTab(await chrome.tabs.get(tab.id)),
    requestedAt: new Date().toISOString(),
    result: frames[0]?.result || null,
  };
}

async function setUi5Date(options) {
  const tab = await resolveTab(options);
  if (!tab?.id) throw new Error("Could not resolve target tab");
  if (!canCaptureUrl(tab.url)) {
    throw new Error(`Cannot update a UI5 control on this URL: ${tab.url || "unknown"}`);
  }

  const action = {
    controlId: String(options.controlId || "").trim(),
    date: String(options.date || "").trim(),
  };
  if (!action.controlId) throw new Error("UI5 date update requires controlId");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(action.date)) {
    throw new Error("UI5 date update requires date in YYYY-MM-DD format");
  }

  const frames = await chrome.scripting.executeScript({
    target: { tabId: tab.id, frameIds: [0] },
    world: "MAIN",
    func: performUi5DateUpdate,
    args: [action],
  });
  if (frames[0]?.error) throw new Error(frames[0].error.message || String(frames[0].error));

  return {
    tab: summarizeTab(await chrome.tabs.get(tab.id)),
    updatedAt: new Date().toISOString(),
    result: frames[0]?.result || null,
  };
}

function performUi5DateUpdate(options) {
  const core = globalThis.sap?.ui?.getCore?.();
  if (!core) throw new Error("SAP UI5 core is not available on this page");

  const control = core.byId(String(options.controlId || ""));
  if (!control) throw new Error(`SAP UI5 control not found: ${options.controlId}`);
  if (typeof control.setDateValue !== "function") {
    throw new Error(`SAP UI5 control does not support setDateValue: ${options.controlId}`);
  }

  const date = new Date(`${options.date}T12:00:00`);
  if (Number.isNaN(date.getTime())) throw new Error("Invalid date");

  control.setDateValue(date);
  if (typeof control.fireChange === "function") {
    control.fireChange({ value: control.getValue?.() || "", valid: true });
  }

  return {
    controlId: options.controlId,
    valueLength: String(control.getValue?.() || "").length,
    dateSet: Boolean(control.getDateValue?.()),
  };
}

async function setCodeMirrorValue(options) {
  const tab = await resolveTab(options);
  if (!tab?.id) throw new Error("Could not resolve target tab");
  if (!canCaptureUrl(tab.url)) {
    throw new Error(`Cannot update CodeMirror on this URL: ${tab.url || "unknown"}`);
  }

  const action = {
    selector: String(options.selector || "").trim(),
    text: String(options.text || ""),
  };
  if (!action.selector) throw new Error("CodeMirror update requires selector");

  const frames = await chrome.scripting.executeScript({
    target: { tabId: tab.id, frameIds: [0] },
    world: "MAIN",
    func: performCodeMirrorUpdate,
    args: [action],
  });
  if (frames[0]?.error) throw new Error(frames[0].error.message || String(frames[0].error));

  return {
    tab: summarizeTab(await chrome.tabs.get(tab.id)),
    updatedAt: new Date().toISOString(),
    result: frames[0]?.result || null,
  };
}

function performCodeMirrorUpdate(options) {
  const target = document.querySelector(options.selector);
  if (!target) throw new Error(`No element matches selector: ${options.selector}`);

  const container = target.classList?.contains("CodeMirror")
    ? target
    : target.closest?.(".CodeMirror") || target.querySelector?.(".CodeMirror");
  const editor = container?.CodeMirror;
  if (!editor || typeof editor.setValue !== "function") {
    throw new Error(`CodeMirror instance not found for selector: ${options.selector}`);
  }

  editor.setValue(options.text);
  const lastLine = Math.max(0, Number(editor.lastLine?.() || 0));
  editor.setSelection?.(
    { line: 0, ch: 0 },
    { line: lastLine, ch: String(editor.getLine?.(lastLine) || "").length },
  );
  editor.focus?.();
  editor.save?.();
  editor.refresh?.();

  const textarea = editor.getTextArea?.();
  textarea?.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: null }));
  textarea?.dispatchEvent(new Event("change", { bubbles: true }));

  return {
    selector: options.selector,
    valueLength: String(editor.getValue?.() || "").length,
    lineCount: Number(editor.lineCount?.() || 0),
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

async function startNetworkCapture(options) {
  const tab = await resolveTab(options);
  if (!tab?.id) throw new Error("Could not resolve target tab");
  if (!canCaptureUrl(tab.url)) {
    throw new Error(`Cannot capture network traffic for this URL: ${tab.url || "unknown"}`);
  }

  if (networkSessions.has(tab.id)) {
    throw new Error(`Network capture is already active for tab ${tab.id}`);
  }

  const session = {
    tabId: tab.id,
    windowId: tab.windowId,
    startedAt: new Date().toISOString(),
    includeBodies: Boolean(options.includeBodies),
    includeHeaders: Boolean(options.includeHeaders),
    redactSensitive: options.redactSensitive !== false,
    maxBodyChars: clampNumber(Number(options.maxBodyChars ?? NETWORK_MAX_BODY_CHARS), 1000, NETWORK_MAX_BODY_CHARS),
    maxEvents: clampNumber(Number(options.maxEvents ?? NETWORK_MAX_EVENTS), 1, NETWORK_MAX_EVENTS),
    urlContains: String(options.urlContains || "").trim(),
    events: [],
    requests: new Map(),
    sequence: 0,
    detached: false,
  };

  try {
    await chrome.debugger.attach({ tabId: tab.id }, "1.3");
    await chrome.debugger.sendCommand({ tabId: tab.id }, "Network.enable", {
      maxTotalBufferSize: 10_000_000,
      maxResourceBufferSize: 1_000_000,
    });
  } catch (error) {
    await chrome.debugger.detach({ tabId: tab.id }).catch(() => {});
    throw new Error(`Could not start network capture: ${error.message}`);
  }

  networkSessions.set(tab.id, session);
  return networkSessionSummary(session, tab);
}

async function stopNetworkCapture(options) {
  const tabId = Number(options.tabId);
  if (!Number.isInteger(tabId)) throw new Error("Network capture requires tabId");

  const session = networkSessions.get(tabId);
  if (!session) return { stopped: false, tabId, reason: "not-active" };
  networkSessions.delete(tabId);

  await chrome.debugger.sendCommand({ tabId }, "Fetch.disable").catch(() => {});
  await chrome.debugger.detach({ tabId }).catch(() => {});

  return {
    stopped: true,
    tabId,
    reason: options.reason || "requested",
    eventCount: session.events.length,
    startedAt: session.startedAt,
    stoppedAt: new Date().toISOString(),
  };
}

async function getNetworkEvents(options) {
  const tabId = Number(options.tabId);
  if (!Number.isInteger(tabId)) throw new Error("Network events require tabId");

  const session = networkSessions.get(tabId);
  if (!session) return { active: false, tabId, events: [] };

  return {
    active: true,
    tabId,
    startedAt: session.startedAt,
    options: {
      includeBodies: session.includeBodies,
      includeHeaders: session.includeHeaders,
      redactSensitive: session.redactSensitive,
      urlContains: session.urlContains || null,
    },
    events: session.events,
  };
}

async function clearNetworkEvents(options) {
  const tabId = Number(options.tabId);
  if (!Number.isInteger(tabId)) throw new Error("Clearing network events requires tabId");

  const session = networkSessions.get(tabId);
  if (!session) return { cleared: false, tabId, reason: "not-active" };
  session.events = [];
  session.requests.clear();
  session.sequence = 0;
  return { cleared: true, tabId, clearedAt: new Date().toISOString() };
}

async function armNetworkIntercept(options) {
  const tabId = Number(options.tabId);
  if (!Number.isInteger(tabId)) throw new Error("Arming an intercept requires tabId");

  const session = networkSessions.get(tabId);
  if (!session) throw new Error("Network capture must be active before arming an intercept");
  if (session.intercept?.armed) throw new Error("A one-shot network intercept is already armed");

  session.intercept = {
    armed: true,
    method: String(options.method || "POST").toUpperCase(),
    urlContains: String(options.urlContains || "").trim(),
    redactSensitive: options.redactSensitive !== false,
    armedAt: new Date().toISOString(),
    captures: [],
  };
  if (!session.intercept.urlContains) throw new Error("Arming an intercept requires urlContains");

  await chrome.debugger.sendCommand({ tabId }, "Fetch.enable", {
    patterns: [{ urlPattern: "*", requestStage: "Request" }],
  });

  return {
    armed: true,
    tabId,
    method: session.intercept.method,
    urlContains: session.intercept.urlContains,
    armedAt: session.intercept.armedAt,
  };
}

async function getNetworkIntercepts(options) {
  const tabId = Number(options.tabId);
  if (!Number.isInteger(tabId)) throw new Error("Network intercepts require tabId");
  const intercept = networkSessions.get(tabId)?.intercept;
  return {
    active: Boolean(intercept?.armed),
    tabId,
    captures: intercept?.captures || [],
  };
}

function handleDebuggerEvent(source, method, params = {}) {
  const session = networkSessions.get(source.tabId);
  if (!session) return;

  if (method === "Fetch.requestPaused") {
    void handlePausedRequest(source, session, params);
    return;
  }

  if (method === "Network.requestWillBeSent") {
    if (!shouldCaptureNetworkUrl(session, params.request?.url)) return;
    const event = {
      sequence: ++session.sequence,
      requestId: String(params.requestId || ""),
      timestamp: new Date().toISOString(),
      url: sanitizeUrl(params.request?.url, session.redactSensitive),
      resourceType: params.type || null,
      request: {
        method: params.request?.method || null,
        headers: session.includeHeaders ? sanitizeHeaders(params.request?.headers, session.redactSensitive) : undefined,
        postData: session.includeBodies
          ? sanitizeBody(params.request?.postData, session).slice(0, session.maxBodyChars)
          : undefined,
      },
      response: null,
      body: null,
      error: null,
    };

    session.requests.set(String(params.requestId), event);
    appendNetworkEvent(session, event);
    return;
  }

  const event = session.requests.get(String(params.requestId));
  if (!event) return;

  if (method === "Network.responseReceived") {
    event.response = {
      status: params.response?.status ?? null,
      statusText: params.response?.statusText || null,
      mimeType: params.response?.mimeType || null,
      protocol: params.response?.protocol || null,
      headers: session.includeHeaders ? sanitizeHeaders(params.response?.headers, session.redactSensitive) : undefined,
    };
    return;
  }

  if (method === "Network.loadingFailed") {
    event.error = {
      errorText: params.errorText || null,
      canceled: Boolean(params.canceled),
    };
    return;
  }

  if (method === "Network.loadingFinished" && session.includeBodies && shouldReadResponseBody(event)) {
    void readResponseBody(source, session, event);
  }
}

async function handlePausedRequest(source, session, params) {
  const intercept = session.intercept;
  const request = params.request || {};
  const matches = Boolean(
    intercept?.armed
    && String(request.method || "").toUpperCase() === intercept.method
    && String(request.url || "").includes(intercept.urlContains)
  );

  if (!matches) {
    await chrome.debugger.sendCommand(source, "Fetch.continueRequest", { requestId: params.requestId });
    return;
  }

  intercept.armed = false;
  intercept.captures.push({
    capturedAt: new Date().toISOString(),
    method: request.method || null,
    url: sanitizeUrl(request.url, intercept.redactSensitive),
    postData: (intercept.redactSensitive
      ? sanitizeBody(request.postData || "", session)
      : String(request.postData || "")).slice(0, session.maxBodyChars),
    blocked: true,
  });

  await chrome.debugger.sendCommand(source, "Fetch.failRequest", {
    requestId: params.requestId,
    errorReason: "Aborted",
  });
  await chrome.debugger.sendCommand(source, "Fetch.disable").catch(() => {});
}

function handleDebuggerDetach(source, reason) {
  const session = networkSessions.get(source.tabId);
  if (!session) return;
  session.detached = true;
  networkSessions.delete(source.tabId);
  for (const event of session.events) {
    if (!event.error) event.error = { errorText: `Debugger detached: ${reason || "unknown reason"}`, canceled: false };
  }
}

async function readResponseBody(source, session, event) {
  try {
    const result = await chrome.debugger.sendCommand(source, "Network.getResponseBody", { requestId: event.requestId });
    if (!result) {
      event.body = { captured: false, reason: "binary-or-base64-response" };
      return;
    }

    const rawBody = result.base64Encoded ? decodeBase64Text(result.body) : String(result.body || "");
    if (rawBody === null) {
      event.body = { captured: false, reason: "binary-or-base64-response" };
      return;
    }

    const body = sanitizeBody(rawBody, session);
    event.body = {
      captured: true,
      truncated: body.length > session.maxBodyChars,
      text: body.slice(0, session.maxBodyChars),
    };
  } catch (error) {
    event.body = { captured: false, reason: error.message };
  }
}

function decodeBase64Text(value) {
  try {
    const binary = atob(String(value || ""));
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    return new TextDecoder("utf-8").decode(bytes);
  } catch {
    return null;
  }
}

function shouldCaptureNetworkUrl(session, url) {
  if (!/^https?:\/\//i.test(String(url || ""))) return false;
  return !session.urlContains || String(url).toLowerCase().includes(session.urlContains.toLowerCase());
}

function shouldReadResponseBody(event) {
  const mimeType = String(event.response?.mimeType || "").toLowerCase();
  return mimeType.includes("json") || mimeType.includes("text") || mimeType.includes("javascript") || mimeType.includes("xml") || mimeType.includes("multipart");
}

function sanitizeUrl(value, redactSensitive) {
  const raw = String(value || "");
  if (!redactSensitive) return raw;

  try {
    const url = new URL(raw);
    for (const [name] of url.searchParams) {
      if (isSensitiveName(name)) url.searchParams.set(name, "[REDACTED]");
    }
    return url.toString();
  } catch {
    return raw;
  }
}

function isSensitiveName(name) {
  return /authorization|cookie|token|secret|password|passwd|api[_-]?key|session/i.test(String(name || ""));
}

function appendNetworkEvent(session, event) {
  session.events.push(event);
  while (session.events.length > session.maxEvents) {
    const removed = session.events.shift();
    if (removed?.requestId) session.requests.delete(removed.requestId);
  }
}

function networkSessionSummary(session, tab) {
  return {
    started: true,
    tab: summarizeTab(tab),
    startedAt: session.startedAt,
    options: {
      includeBodies: session.includeBodies,
      includeHeaders: session.includeHeaders,
      redactSensitive: session.redactSensitive,
      maxBodyChars: session.maxBodyChars,
      maxEvents: session.maxEvents,
      urlContains: session.urlContains || null,
    },
  };
}

function sanitizeHeaders(headers, redactSensitive) {
  if (!headers || typeof headers !== "object") return {};
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [
    name,
    redactSensitive && isSensitiveName(name) ? "[REDACTED]" : String(value),
  ]));
}

function sanitizeBody(value, session) {
  let body = String(value ?? "");
  if (session.redactSensitive) {
    body = body.replace(/(bearer\s+)[^\s"']+/gi, "$1[REDACTED]");
    body = body.replace(/(["']?(?:password|passwd|secret|token|access_token|refresh_token|id_token|api[_-]?key|authorization|cookie)["']?\s*[:=]\s*["'])([^"']*)(["'])/gi, "$1[REDACTED]$3");
  }
  return body;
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

async function performSameOriginRequest(options) {
  const target = new URL(options.url, location.href);
  if (target.origin !== location.origin) {
    throw new Error(`Request must stay on the tab origin: ${location.origin}`);
  }

  const method = String(options.method || "GET").toUpperCase();
  const allowedMethods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "MERGE", "DELETE"]);
  if (!allowedMethods.has(method)) throw new Error(`Unsupported request method: ${method}`);

  const forbiddenHeader = /^(?:cookie|host|origin|referer|content-length|connection|proxy-|sec-)/i;
  const headers = new Headers();
  for (const [name, value] of Object.entries(options.headers || {})) {
    if (forbiddenHeader.test(name)) throw new Error(`Browser-controlled header is not allowed: ${name}`);
    headers.set(name, String(value));
  }

  let requestBody = options.body;
  if (options.bodyBase64 !== null && options.bodyBase64 !== undefined) {
    const binary = atob(options.bodyBase64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    requestBody = bytes;
  }

  const response = await fetch(target.href, {
    method,
    headers,
    body: method === "GET" || method === "HEAD" ? undefined : requestBody,
    credentials: "include",
    redirect: "manual",
    cache: "no-store",
  });

  const responseHeaders = {};
  for (const [name, value] of response.headers.entries()) responseHeaders[name] = value;
  const contentType = response.headers.get("content-type") || "";
  const textLike = /(?:json|xml|text|javascript|x-www-form-urlencoded|multipart\/mixed)/i.test(contentType);
  const responseText = method === "HEAD" || !textLike ? null : await response.text();
  const max = options.maxResponseChars;

  return {
    ok: response.ok,
    status: response.status,
    statusText: response.statusText,
    url: response.url || target.href,
    redirected: response.redirected,
    headers: responseHeaders,
    body: responseText === null ? null : responseText.slice(0, max),
    bodyTruncated: responseText !== null && responseText.length > max,
  };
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

  for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
    clickable.dispatchEvent(new MouseEvent(type, eventInit));
  }
  // HTMLElement.click() runs the element's activation behavior, including form
  // submission. A synthetic `click` dispatched with dispatchEvent does not do so
  // consistently across Chromium applications.
  clickable.click();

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
