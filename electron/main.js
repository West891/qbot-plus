const {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  net,
  protocol,
  session,
  shell,
} = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { setupUpdater } = require("./updater");
const telemetry = require("./telemetry");

const ROOT = path.join(__dirname, "..");
const WORLD_ID = 1001;

if (!app.isPackaged) {
  app.commandLine.appendSwitch("remote-debugging-port", "9333");
  app.commandLine.appendSwitch("remote-allow-origins", "http://127.0.0.1:9333");
}
// Партнёрская ссылка Quotex (lid) — открывается при первом запуске и по кнопке «Домой».
const START_URL = "https://broker-qx.pro/?lid=2168373";
// Если зеркало не отвечает — сам Quotex с тем же lid.
const FALLBACK_URL = "https://quotex.com/?lid=2168373";
// Сервер AI-анализа: ключ OpenRouter хранится только там (landing/ai-secret.php).
const AI_URL = process.env.QBOT_AI_URL || "https://ai-tradebot.com/qbotplus/ai.php";
const BROKER_PARTITION = "persist:qbot";

// qxbroker.com и market.qx.trade больше не резолвятся (NXDOMAIN / обрыв TLS).
const DEAD_HOSTS = ["qxbroker.com", "market.qx.trade"];

const BROKER_HOSTS = [
  "quotex.com",
  "market-qx.pro",
  "broker-qx.pro",
  "market-qx.trade",
  "market-qx.info",
];

const CONTENT_SCRIPTS = [
  "css/jquery-3.6.0.min.js",
  "css/jquery-ui.js",
  "main/dom-resolver.js",
  "main/dom-healer.js",
  "main/page-custom.js",
  "main/content.js",
  "main/loadpage.js",
  "main/deal.js",
  "main/buyvip.js",
];

protocol.registerSchemesAsPrivileged([
  {
    scheme: "qbot",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      bypassCSP: true,
    },
  },
]);

function canInjectUrl(rawUrl) {
  try {
    const protocolName = new URL(rawUrl).protocol;
    return protocolName === "http:" || protocolName === "https:";
  } catch (e) {
    return false;
  }
}

function readExtensionFile(relativePath) {
  const full = path.resolve(ROOT, relativePath);
  const relative = path.relative(ROOT, full);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("Путь вне папки расширения");
  }
  return fs.readFileSync(full);
}

function buildChromeShim(cssText) {
  return `
    {
      globalThis.__QBOT_ELECTRON_INJECTED__ = true;

      const runtime = {
        id: "qbot-plus",
        lastError: undefined,
        getURL(resourcePath) {
          const clean = String(resourcePath || "").replace(/^\\/+/, "");
          return "qbot://bundle/" + clean;
        },
        sendMessage(message, callback) {
          const id = Date.now().toString(36) + Math.random().toString(36).slice(2);
          const onResult = (event) => {
            if (!event.detail || event.detail.id !== id) return;
            document.removeEventListener("qbot-capture-result", onResult);
            runtime.lastError = event.detail.error
              ? { message: event.detail.error }
              : undefined;
            if (typeof callback === "function") callback(event.detail.response || {});
            runtime.lastError = undefined;
          };
          document.addEventListener("qbot-capture-result", onResult);
          document.dispatchEvent(new CustomEvent("qbot-capture-request", {
            detail: { id, message }
          }));
        }
      };

      globalThis.chrome = globalThis.chrome || {};
      globalThis.chrome.runtime = runtime;

      const style = document.createElement("style");
      style.id = "qbot-electron-style";
      style.textContent = ${JSON.stringify(cssText)} + \`
        #qbot-header-dock {
          position: fixed !important;
          left: 0 !important;
          top: 0 !important;
          width: 1px !important;
          height: 1px !important;
          overflow: hidden !important;
          opacity: 0 !important;
          pointer-events: none !important;
        }
      \`;
      (document.head || document.documentElement).appendChild(style);

      globalThis.__QBOT_SIDEBAR_API__ = {
        state() {
          const men = document.getElementById("men");
          const storedProfit = localStorage.getItem("qbot_session_profit");
          const profit = document.getElementById("resbalance");
          const log = document.querySelector("#qbot-header-dock .log");
          const running = localStorage.getItem("statusbot") === "work";
          let settings = null;
          try {
            settings = JSON.parse(localStorage.getItem("qbot_settings") || "null");
          } catch (e) {
            settings = null;
          }
          return {
            title: men ? men.textContent.replace(/\\s+/g, " ").trim() : "Q-bot",
            profit: storedProfit != null && storedProfit !== "" ? storedProfit : (profit ? profit.textContent.trim() : "0"),
            log: log ? log.textContent.replace(/\\s+/g, " ").trim() : "",
            running,
            vip: String((settings && settings.PD) || "0") === "1",
            ready: typeof start === "function",
            account: globalThis.__QBOT_ACCOUNT__
              ? {
                  stage: globalThis.__QBOT_ACCOUNT__.stage,
                  id: globalThis.__QBOT_ACCOUNT__.id,
                  vip: globalThis.__QBOT_ACCOUNT__.vip
                }
              : null,
            dom: globalThis.QbotHeal ? globalThis.QbotHeal.summary() : null,
            risk: typeof readRiskLimits === "function" ? riskState() : null
          };
          function riskState() {
            let stop = null;
            try {
              stop = JSON.parse(localStorage.getItem("qbot_stop_reason") || "null");
            } catch (e) {
              stop = null;
            }
            return Object.assign(readRiskLimits(), { stop });
          }
        },
        custom(action, payload) {
          return globalThis.QbotCustom ? globalThis.QbotCustom.api(action, payload) : { ok: false, error: "not-ready" };
        },
        dom(action, key, label, hint) {
          const heal = globalThis.QbotHeal;
          if (!heal) return { ok: false, error: "not-ready" };
          if (action === "report") return { ok: true, items: heal.report() };
          if (action === "pick") return heal.startPicker(key, label, hint);
          if (action === "cancel") return heal.stopPicker();
          if (action === "confirm") return heal.confirm(key, true);
          if (action === "reject") return heal.confirm(key, false);
          if (action === "forget") return heal.forget(key);
          if (action === "highlight") return heal.highlight(key, label);
          return { ok: false, error: "unknown-action" };
        },
        settings() {
          try {
            return JSON.parse(localStorage.getItem("qbot_settings") || "null");
          } catch (e) {
            return null;
          }
        },
        save(patch) {
          const current = JSON.parse(localStorage.getItem("qbot_settings") || "{}");
          const next = Object.assign({}, current, patch || {});
          localStorage.setItem("qbot_settings", JSON.stringify(next));
          if (typeof storage === "object" && storage) Object.assign(storage, next);
          return next;
        },
        start() {
          const hid = document.querySelector("#qbot-header-dock .hid");
          if (hid) hid.style.visibility = "visible";
          localStorage.setItem("statusbot", "work");
          localStorage.setItem("qbot_session_profit", "0");
          localStorage.removeItem("qbot_risk_peak");
          localStorage.removeItem("qbot_stop_reason");
          const profit = document.getElementById("resbalance");
          if (profit) profit.textContent = "0";
          if (typeof start !== "function") {
            return { ok: false, error: "Робот ещё загружается. Подождите пару секунд." };
          }
          (async () => {
            try {
              if (typeof QbotDom.readHeaderBalance === "function") {
                const balance = await QbotDom.readHeaderBalance();
                if (balance > 0) localStorage.setItem("startBalance", String(balance));
              }
            } catch (e) {}
            start();
          })();
          return { ok: true };
        },
        stop() {
          if (typeof stopRobot === "function") return stopRobot();
          localStorage.setItem("statusbot", "notwork");
          const hid = document.querySelector("#qbot-header-dock .hid");
          if (hid) hid.style.visibility = "hidden";
          return { ok: true };
        }
      };
    }
  `;
}

let cachedScripts = null;

function getInjectionScripts() {
  if (cachedScripts) return cachedScripts;
  const css = readExtensionFile("css/style.css").toString("utf8");
  cachedScripts = [
    { name: "shim", code: buildChromeShim(css) + "\n;void 0;" },
    ...CONTENT_SCRIPTS.map((file) => ({
      name: file,
      code:
        readExtensionFile(file).toString("utf8") +
        "\n;void 0;\n//# sourceURL=qbot://bundle/" + file,
    })),
  ];
  return cachedScripts;
}

function isTradeUrl(rawUrl) {
  try {
    return /\/trade|\/demo-trade/i.test(new URL(rawUrl).pathname);
  } catch (e) {
    return false;
  }
}

// Only the challenge page itself carries _cf_chl_opt; the /cdn-cgi/challenge-platform/ script
// also sits on ordinary pages (Cloudflare's bot detection), so it does not mark a challenge.
const CHALLENGE_CHECK = `(() => {
  if (document.querySelector("#challenge-form, #challenge-stage, #cf-challenge-running")) return true;
  return Array.from(document.scripts).some((s) => !s.src && s.textContent.includes("_cf_chl_opt"));
})()`;

// Cloudflare puts one-time __cf_chl_* tokens in the address while it checks the visitor;
// opening such an address again after a restart only starts a new check.
function withoutChallengeToken(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const tokens = [...url.searchParams.keys()].filter((key) => key.startsWith("__cf_chl_"));
    if (!tokens.length) return rawUrl;
    tokens.forEach((key) => url.searchParams.delete(key));
    return url.toString();
  } catch (e) {
    return rawUrl;
  }
}

// Каждый файл запускается отдельным классическим скриптом в одном мире:
// top-level let/const (storage, Utils, QbotDom...) общие, как у content scripts Chrome.
// Injections run one after another: two overlapping runs (an error page, then the fallback
// page) would otherwise load the scripts twice into the same world.
function injectBot(contents) {
  const run = (contents.__qbotInjectChain || Promise.resolve()).then(() => injectNow(contents));
  contents.__qbotInjectChain = run.catch(() => {});
  return run;
}

async function injectNow(contents) {
  const url = contents.getURL();
  if (!canInjectUrl(url) || contents.__qbotLoadFailed) return;
  try {
    const already = await contents.executeJavaScriptInIsolatedWorld(
      WORLD_ID,
      [{ code: "!!globalThis.__QBOT_ELECTRON_INJECTED__" }],
      false
    );
    if (already) return;
    // Cloudflare's check counts every change to its page against the visitor, so the robot
    // waits: once the check passes, Cloudflare loads the real page and the robot goes in then.
    const challenge = await contents.executeJavaScriptInIsolatedWorld(
      WORLD_ID,
      [{ code: CHALLENGE_CHECK }],
      false
    );
    if (challenge) {
      contents.emit("qbot-injected");
      return;
    }
    contents.__qbotInjectedUrl = url;
    contents.emit("qbot-injecting");
    for (const script of getInjectionScripts()) {
      await contents
        .executeJavaScriptInIsolatedWorld(WORLD_ID, [{ code: script.code }], false)
        .catch((error) => console.error("[Q-bot] Ошибка скрипта " + script.name + ":", error));
    }
  } catch (error) {
    console.error("[Q-bot] Не удалось внедрить скрипты:", error);
  }
  contents.emit("qbot-injected");
}

function wireContents(contents) {
  if (contents.__qbotWired) return;
  contents.__qbotWired = true;
  // getURL() of a failed load still returns the https address, but the document is chrome-error.
  contents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) contents.__qbotLoadFailed = false;
  });
  contents.on("did-fail-load", (_event, code, _description, _url, isMainFrame) => {
    if (isMainFrame && code !== -3) contents.__qbotLoadFailed = true;
  });
  contents.on("did-finish-load", () => {
    injectBot(contents);
  });
  contents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
    if (!isMainFrame) return;
    const injectedUrl = contents.__qbotInjectedUrl;
    if (injectedUrl && !isTradeUrl(injectedUrl) && isTradeUrl(url)) {
      contents.__qbotInjectedUrl = null;
      contents.reload();
    }
  });
}

// ——— Ошибки бота → Telegram (через landing/app-stats.php) ———

const DOM_LABELS = {
  balance: "Баланс",
  userMenu: "Меню аккаунта",
  assetAdd: "Кнопка «+» добавления пары",
  pairTabs: "Блок валютных пар",
  openTradesCount: "Счётчик открытых сделок",
  investInput: "Поле суммы сделки",
  tradeUp: "Кнопка «Вверх»",
  tradeDown: "Кнопка «Вниз»",
};
const DOM_MISSING_MS = 20000;
const IMPORTANT_WARNING = /не найден|не удалось|не вижу|не достигнут|нет доступных|ошибк/i;
const ROUTINE_WARNING = /повтор|ждём|отклад/i;
const botStates = new WeakMap();

function brokerPage(contents) {
  try {
    const url = new URL(contents.getURL());
    return url.protocol === "https:" ? url.pathname : "";
  } catch (e) {
    return "";
  }
}

function errorDetails(contents, source) {
  const state = botStates.get(contents);
  return { source, page: brokerPage(contents), vip: !!(state && state.vip) };
}

function watchBotErrors(contents) {
  contents.on("console-message", (event, legacyLevel, legacyMessage, legacyLine, legacySource) => {
    const level = event.level ?? legacyLevel;
    const message = String(event.message ?? legacyMessage ?? "");
    const sourceId = String(event.sourceId ?? legacySource ?? "");
    const line = event.lineNumber ?? legacyLine;
    if (!sourceId.startsWith("qbot://bundle/") || !brokerPage(contents)) return;
    const isError = level === "error" || level === 3;
    const isWarning = level === "warning" || level === 2;
    if (!isError && !(isWarning && IMPORTANT_WARNING.test(message) && !ROUTINE_WARNING.test(message))) return;
    const file = sourceId.replace(/^qbot:\/\/bundle\/(main\/)?/, "");
    telemetry.reportError("script", message.replace(/%c/g, ""), errorDetails(contents, file + ":" + line));
  });

  contents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    let host = "";
    try {
      host = new URL(url).host;
    } catch (e) {}
    telemetry.reportError("page", `${description} (${code}) — ${host || url}`, { page: host });
  });

  contents.on("render-process-gone", (_event, details) => {
    telemetry.reportError("crash", `Страница брокера упала: ${details.reason} (код ${details.exitCode})`, errorDetails(contents, ""));
  });
}

// Called with every sidebar poll: a page element that stays missing for 20 s is reported once.
function trackBotState(contents, state) {
  if (!contents || contents.isDestroyed()) return;
  const previous = botStates.get(contents) || { missingSince: {}, reported: {} };
  const next = { vip: !!(state && state.vip), missingSince: {}, reported: {} };
  botStates.set(contents, next);
  const stage = state && state.account && state.account.stage;
  if (!isTradeUrl(contents.getURL()) || (stage !== "ready" && stage !== "access")) return;
  for (const issue of (state.dom && state.dom.issues) || []) {
    if (issue.state !== "missing") continue;
    const key = issue.key;
    next.missingSince[key] = previous.missingSince[key] || Date.now();
    next.reported[key] = !!previous.reported[key];
    if (next.reported[key] || Date.now() - next.missingSince[key] < DOM_MISSING_MS) continue;
    next.reported[key] = true;
    const label = DOM_LABELS[key] || key;
    telemetry.reportError("dom", `Бот не нашёл на странице: ${label} (${key})`, errorDetails(contents, "dom-healer"));
  }
}

const SIDEBAR_WIDTH = 400;
const TOPBAR_HEIGHT = 44;
const siteViews = new Map();
const splashes = new Map();

function brokerSession() {
  return session.fromPartition(BROKER_PARTITION);
}

function sessionStatePath() {
  return path.join(app.getPath("userData"), "session-state.json");
}

function proxyStatePath() {
  return path.join(app.getPath("userData"), "proxy.json");
}

function readProxyConfig() {
  try {
    const data = JSON.parse(fs.readFileSync(proxyStatePath(), "utf8"));
    if (data && typeof data === "object") return data;
  } catch (e) {
    return null;
  }
  return null;
}

function normalizeProxyConfig(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const scheme = ["http", "https", "socks5", "socks4"].includes(source.scheme)
    ? source.scheme
    : "http";
  const host = String(source.host || "").trim().slice(0, 253);
  const port = Math.round(Number(source.port));
  const username = String(source.username || "").slice(0, 128);
  const password = String(source.password || "").slice(0, 128);
  return {
    enabled: source.enabled === true && !!host && port >= 1 && port <= 65535,
    scheme,
    host,
    port: port >= 1 && port <= 65535 ? port : null,
    username,
    password,
  };
}

function saveProxyConfig(config) {
  fs.mkdirSync(path.dirname(proxyStatePath()), { recursive: true });
  fs.writeFileSync(proxyStatePath(), JSON.stringify(config));
}

function applyProxy(config) {
  if (config.enabled) {
    const rules = config.scheme + "://" + config.host + ":" + config.port;
    brokerSession().setProxy({ proxyRules: rules, proxyBypassRules: "<local>" });
  } else {
    brokerSession().setProxy({ mode: "system" });
  }
  brokerSession().__qbotProxyAuth = config.enabled
    ? { username: config.username, password: config.password }
    : null;
}

function publicProxy(config) {
  return {
    enabled: config.enabled,
    scheme: config.scheme,
    host: config.host,
    port: config.port,
    username: config.username,
    hasPassword: !!config.password,
  };
}

function isDeadHost(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.replace(/^www\./, "");
    return DEAD_HOSTS.some((dead) => host === dead || host.endsWith("." + dead));
  } catch (e) {
    return false;
  }
}

function readSessionState() {
  try {
    const data = JSON.parse(fs.readFileSync(sessionStatePath(), "utf8"));
    if (data && canInjectUrl(data.lastUrl) && !isDeadHost(data.lastUrl)) {
      return { ...data, lastUrl: withoutChallengeToken(data.lastUrl) };
    }
  } catch (e) {
    return null;
  }
  return null;
}

function writeSessionState(url) {
  if (!canInjectUrl(url) || isDeadHost(url)) return;
  try {
    fs.mkdirSync(path.dirname(sessionStatePath()), { recursive: true });
    fs.writeFileSync(
      sessionStatePath(),
      JSON.stringify({ lastUrl: withoutChallengeToken(url), savedAt: Date.now() })
    );
  } catch (error) {
    console.error("[Q-bot] Не удалось сохранить сессию:", error);
  }
}

let flushTimer = null;
function scheduleFlushCookies() {
  clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    brokerSession().cookies.flushStore().catch(() => {});
  }, 800);
}

function rememberSession(url) {
  writeSessionState(url);
  scheduleFlushCookies();
}

function initialUrl() {
  const saved = readSessionState();
  return saved ? saved.lastUrl : START_URL;
}

const DEFAULT_ZOOM = 0.8;

function siteWebPreferences() {
  return {
    partition: BROKER_PARTITION,
    zoomFactor: DEFAULT_ZOOM,
    preload: path.join(__dirname, "preload.js"),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    backgroundThrottling: false,
  };
}

function shellWebPreferences() {
  return {
    preload: path.join(__dirname, "shell-preload.js"),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    backgroundThrottling: false,
  };
}

function layoutSiteView(win) {
  const view = siteViews.get(win.id);
  if (!view) return;
  const [width, height] = win.getContentSize();
  view.setBounds({
    x: 0,
    y: TOPBAR_HEIGHT,
    width: Math.max(480, width - SIDEBAR_WIDTH),
    height: Math.max(200, height - TOPBAR_HEIGHT),
  });
}

function navState(contents) {
  const history = contents.navigationHistory;
  return {
    url: contents.getURL(),
    title: contents.getTitle(),
    canGoBack: history.canGoBack(),
    canGoForward: history.canGoForward(),
    loading: contents.isLoadingMainFrame(),
    zoom: Math.round(contents.getZoomFactor() * 100),
  };
}

function browserAction(win, action) {
  const view = siteViews.get(win.id);
  if (!view) return null;
  const contents = view.webContents;
  const history = contents.navigationHistory;
  const zoomBy = (delta) => {
    const next = Math.min(3, Math.max(0.3, contents.getZoomFactor() + delta));
    contents.setZoomFactor(Math.round(next * 10) / 10);
  };

  if (action === "back" && history.canGoBack()) history.goBack();
  else if (action === "forward" && history.canGoForward()) history.goForward();
  else if (action === "reload") contents.reload();
  else if (action === "hardReload") contents.reloadIgnoringCache();
  else if (action === "stop") contents.stop();
  else if (action === "home") contents.loadURL(START_URL);
  else if (action === "zoomIn") zoomBy(0.1);
  else if (action === "zoomOut") zoomBy(-0.1);
  else if (action === "zoomReset") contents.setZoomFactor(DEFAULT_ZOOM);
  else if (action === "devtools") contents.toggleDevTools();
  else if (action === "fullscreen") win.setFullScreen(!win.isFullScreen());
  else if (action === "quit") app.quit();
  else if (action.startsWith("open:") && BROKER_HOSTS.includes(action.slice(5))) {
    contents.loadURL(`https://${action.slice(5)}/`);
  }

  return navState(contents);
}

function handleShortcut(win, input) {
  if (input.type !== "keyDown") return null;
  const key = input.key;
  const ctrl = input.control || input.meta;
  if (key === "F5" || (ctrl && !input.shift && key.toLowerCase() === "r")) return "reload";
  if (ctrl && input.shift && key.toLowerCase() === "r") return "hardReload";
  if (key === "F12" || (ctrl && input.shift && key.toLowerCase() === "i")) return "devtools";
  if (key === "F11") return "fullscreen";
  if (input.alt && key === "ArrowLeft") return "back";
  if (input.alt && key === "ArrowRight") return "forward";
  if (ctrl && (key === "=" || key === "+")) return "zoomIn";
  if (ctrl && key === "-") return "zoomOut";
  if (ctrl && key === "0") return "zoomReset";
  if (ctrl && key.toLowerCase() === "l") return "focusAddress";
  return null;
}

function bindShortcuts(win, contents) {
  contents.on("before-input-event", (event, input) => {
    const action = handleShortcut(win, input);
    if (!action) return;
    event.preventDefault();
    if (action === "focusAddress") {
      win.webContents.focus();
      win.webContents.send("qbot-focus-address");
    } else {
      const state = browserAction(win, action);
      if (state && !win.isDestroyed()) win.webContents.send("qbot-nav-state", state);
    }
  });
}

function createWindow(targetUrl) {
  const { WebContentsView } = require("electron");
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 680,
    title: "Q-bot PLUS",
    icon: path.join(ROOT, "logo", "icon-512.png"),
    backgroundColor: "#0a0f1c",
    titleBarStyle: "hidden",
    titleBarOverlay: {
      color: "#0a0f1c",
      symbolColor: "#cbd5e1",
      height: TOPBAR_HEIGHT,
    },
    webPreferences: shellWebPreferences(),
  });

  const view = new WebContentsView({
    webPreferences: siteWebPreferences(),
  });
  siteViews.set(win.id, view);
  win.contentView.addChildView(view);
  layoutSiteView(win);
  view.setVisible(false);

  const splash = { shown: false, stage: { stage: "connect" } };
  splashes.set(win.id, splash);
  const sendStage = (stage) => {
    if (splash.shown || win.isDestroyed()) return;
    splash.stage = stage;
    win.webContents.send("qbot-load-stage", stage);
  };
  const splashFallback = setTimeout(() => sendStage({ stage: "ready" }), 25000);
  view.webContents.on("did-start-loading", () => sendStage({ stage: "connect" }));
  view.webContents.on("dom-ready", () => sendStage({ stage: "page" }));
  view.webContents.on("qbot-injecting", () => sendStage({ stage: "robot" }));
  view.webContents.on("qbot-injected", () => {
    clearTimeout(splashFallback);
    sendStage({ stage: "ready" });
  });
  view.webContents.on("did-fail-load", (_event, code, description, failedUrl, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    if (failedUrl === START_URL || isDeadHost(failedUrl)) {
      view.webContents.loadURL(FALLBACK_URL);
      return;
    }
    sendStage({ stage: "error", code, description });
  });
  watchBotErrors(view.webContents);
  view.webContents.setUserAgent(brokerSession().getUserAgent());
  view.webContents.loadURL(targetUrl || initialUrl());

  const sendUrl = (url) => {
    if (!win.isDestroyed()) win.webContents.send("qbot-navigated", url);
  };
  const sendNavState = () => {
    if (win.isDestroyed() || view.webContents.isDestroyed()) return;
    win.webContents.send("qbot-nav-state", navState(view.webContents));
  };
  view.webContents.on("did-navigate", (_event, url) => {
    rememberSession(url);
    sendUrl(url);
    sendNavState();
  });
  view.webContents.on("did-navigate-in-page", (_event, url) => {
    rememberSession(url);
    sendUrl(url);
    sendNavState();
  });
  let mainFrameLoading = false;
  view.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
    if (!isMainFrame || isInPlace) return;
    mainFrameLoading = true;
    sendNavState();
  });
  const stopMainFrame = () => {
    mainFrameLoading = false;
    sendNavState();
  };
  view.webContents.on("did-stop-loading", stopMainFrame);
  view.webContents.on("did-fail-load", (_event, _code, _desc, _url, isMainFrame) => {
    if (isMainFrame) stopMainFrame();
  });
  ["did-navigate", "did-navigate-in-page", "page-title-updated", "zoom-changed"].forEach(
    (name) => view.webContents.on(name, sendNavState)
  );
  view.webContents.isLoadingMainFrame = () => mainFrameLoading;
  bindShortcuts(win, view.webContents);
  bindShortcuts(win, win.webContents);

  win.on("resize", () => layoutSiteView(win));
  win.on("closed", () => {
    clearTimeout(splashFallback);
    siteViews.delete(win.id);
    splashes.delete(win.id);
  });
  win.loadFile(path.join(__dirname, "shell.html"));
  win.webContents.once("did-finish-load", () => layoutSiteView(win));
  return win;
}

function siteContentsFrom(sender) {
  const win = BrowserWindow.fromWebContents(sender);
  return win ? siteViews.get(win.id)?.webContents : null;
}

function runInBot(contents, code) {
  if (!contents || contents.isDestroyed() || contents.isLoadingMainFrame()) {
    return Promise.resolve(null);
  }
  return contents.executeJavaScriptInIsolatedWorld(WORLD_ID, [{ code }], false);
}

function buildMenu() {
  Menu.setApplicationMenu(null);
}

app.whenReady().then(() => {
  const chromeVersion = process.versions.chrome;
  const userAgent = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`;
  session.defaultSession.setUserAgent(userAgent);
  brokerSession().setUserAgent(userAgent);

  const proxyConfig = normalizeProxyConfig(readProxyConfig());
  applyProxy(proxyConfig);
  brokerSession().on("login", (event, _details, authInfo, callback) => {
    const auth = brokerSession().__qbotProxyAuth;
    if (!authInfo.isProxy || !auth || !auth.username) return;
    event.preventDefault();
    callback(auth.username, auth.password);
  });

  const serveBundle = (request) => {
    let pathname = "/";
    try {
      pathname = new URL(request.url).pathname;
    } catch (e) {
      return new Response("bad url", { status: 400 });
    }

    const relativePath = decodeURIComponent(pathname).replace(/^\/+/, "");
    let fullPath;
    try {
      fullPath = path.resolve(ROOT, relativePath);
      const relative = path.relative(ROOT, fullPath);
      if (relative.startsWith("..") || path.isAbsolute(relative)) {
        return new Response("forbidden", { status: 403 });
      }
    } catch (e) {
      return new Response("bad path", { status: 400 });
    }

    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      return new Response("not found", { status: 404 });
    }

    return net.fetch(pathToFileURL(fullPath).toString());
  };
  protocol.handle("qbot", serveBundle);
  brokerSession().protocol.handle("qbot", serveBundle);
  // Service worker мёртвого домена отдаёт из кэша страницу «No connection».
  for (const host of DEAD_HOSTS) {
    brokerSession()
      .clearStorageData({ origin: "https://" + host, storages: ["serviceworkers", "cachestorage"] })
      .catch(() => {});
  }

  function parseHeaderMoney(text) {
    let raw = String(text || "").replace(/\s/g, "").replace(/[^\d,.-]/g, "");
    if (!raw) return null;
    if (raw.includes(",") && raw.includes(".")) {
      raw = raw.lastIndexOf(",") > raw.lastIndexOf(".")
        ? raw.replace(/\./g, "").replace(",", ".")
        : raw.replace(/,/g, "");
    } else if (raw.includes(",")) {
      raw = /,\d{1,2}$/.test(raw) ? raw.replace(",", ".") : raw.replace(/,/g, "");
    }
    const value = Math.round(Number(raw) * 100) / 100;
    return Number.isFinite(value) && value >= 0 ? value : null;
  }

  function moneyFromHtml(html) {
    const match = String(html || "").match(/class="[^"]*\bbalance\b[^"]*"[^>]*>\s*([^<]+)/i);
    if (!match) return null;
    const text = match[1].trim();
    const value = parseHeaderMoney(text);
    return value == null ? null : { text, value };
  }

  async function sendOnPage(contents, method, params) {
    const dbg = contents.debugger;
    try {
      if (!dbg.isAttached()) dbg.attach("1.3");
    } catch (attachError) {
      if (app.isPackaged) throw attachError;
      return sendOnDebugPort(contents, method, params);
    }
    return dbg.sendCommand(method, params || {});
  }

  const debugSockets = new Map();

  function debugSocket(contents) {
    const cached = debugSockets.get(contents.id);
    if (cached) return cached;
    const opening = (async () => {
      const list = await (await fetch("http://127.0.0.1:9333/json/list")).json();
      const pageUrl = contents.getURL();
      const page = list.find((item) => item.type === "page" && item.webSocketDebuggerUrl && item.url === pageUrl)
        || list.find((item) => item.type === "page" && item.webSocketDebuggerUrl && /qxbroker|quotex|market-qx|broker-qx/.test(item.url || ""));
      if (!page) throw new Error("Страница брокера не найдена в отладчике");
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      await new Promise((resolve, reject) => {
        ws.addEventListener("open", resolve, { once: true });
        ws.addEventListener("error", () => reject(new Error("Нет соединения с отладчиком")), { once: true });
      });
      let seq = 0;
      const pending = new Map();
      ws.addEventListener("message", (msg) => {
        const data = JSON.parse(msg.data);
        const done = data.id && pending.get(data.id);
        if (!done) return;
        pending.delete(data.id);
        if (data.error) done.reject(new Error(data.error.message || "cdp"));
        else done.resolve(data.result || {});
      });
      return {
        send(method, params) {
          const id = ++seq;
          return new Promise((resolve, reject) => {
            pending.set(id, { resolve, reject });
            ws.send(JSON.stringify({ id, method, params: params || {} }));
          });
        }
      };
    })();
    debugSockets.set(contents.id, opening);
    opening.catch(() => debugSockets.delete(contents.id));
    contents.once("destroyed", () => debugSockets.delete(contents.id));
    return opening;
  }

  async function sendOnDebugPort(contents, method, params) {
    const socket = await debugSocket(contents);
    return socket.send(method, params);
  }

  let headerBalanceChain = Promise.resolve();

  async function readPaintedHeaderBalance(contents) {
    if (!contents || contents.isDestroyed()) return null;
    const rect = await contents.executeJavaScript(
      `(() => {
        const host = document.querySelector("qx-usermenu-trigger");
        if (!host) return null;
        const r = host.getBoundingClientRect();
        if (r.width < 8 || r.height < 8) return null;
        return { x: r.left, y: r.top, w: r.width, h: r.height };
      })()`,
      true
    );
    if (!rect) return null;
    const send = (method, params) => sendOnPage(contents, method, params);
    await send("DOM.getDocument", { depth: 0, pierce: true });
    const spots = [
      [0.45, 0.72],
      [0.32, 0.74],
      [0.58, 0.68],
      [0.5, 0.55],
      [0.4, 0.5],
    ];
    for (const [fx, fy] of spots) {
      let hit;
      try {
        hit = await send("DOM.getNodeForLocation", {
          x: Math.round(rect.x + rect.w * fx),
          y: Math.round(rect.y + rect.h * fy),
          includeUserAgentShadowDOM: true,
        });
      } catch (e) {
        continue;
      }
      let nodeId = hit && hit.nodeId;
      for (let step = 0; step < 5 && nodeId; step++) {
        let html = "";
        try {
          const outer = await send("DOM.getOuterHTML", { nodeId });
          html = outer.outerHTML || "";
        } catch (e) {
          html = "";
        }
        const found = moneyFromHtml(html);
        if (found && html.length < 2500) return found;
        let described;
        try {
          described = await send("DOM.describeNode", { nodeId });
        } catch (e) {
          break;
        }
        const parentId = described.node && described.node.parentId;
        if (!parentId || parentId === nodeId) break;
        nodeId = parentId;
      }
    }
    return null;
  }

  ipcMain.handle("qbot-header-balance", async (event) => {
    const contents = event.sender;
    const run = headerBalanceChain.then(() => readPaintedHeaderBalance(contents));
    headerBalanceChain = run.catch(() => null);
    try {
      const found = await run;
      if (found) console.log("[Q-bot] Баланс шапки:", found.text);
      return found;
    } catch (e) {
      console.warn("[Q-bot] Баланс шапки не прочитан:", e && e.message ? e.message : e);
      return null;
    }
  });

  ipcMain.handle("qbot-page-settings", async (event) => {
    const contents = event.sender;
    if (contents.isDestroyed()) return null;
    try {
      return await contents.executeJavaScript(
        `(() => {
          const s = window.settings;
          if (!s || typeof s !== "object") return null;
          return {
            id: s.id == null ? null : String(s.id),
            isDemo: !!(s.isDemo || s.isDemoProfile),
            liveBalance: s.liveBalance,
            demoBalance: s.demoBalance
          };
        })()`,
        true
      );
    } catch (e) {
      return null;
    }
  });

  ipcMain.handle("qbot-trusted-click", async (event, point) => {
    const contents = event.sender;
    if (contents.isDestroyed()) return false;
    const zoom = contents.getZoomFactor() || 1;
    const x = Math.round(Number(point && point.x) * zoom);
    const y = Math.round(Number(point && point.y) * zoom);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) return false;
    console.log("[Q-bot] trusted click", x, y);
    contents.focus();
    contents.sendInputEvent({ type: "mouseEnter", x, y });
    contents.sendInputEvent({ type: "mouseMove", x, y });
    contents.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
    await new Promise((resolve) => setTimeout(resolve, 40));
    contents.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
    return true;
  });

  ipcMain.handle("qbot-capture", async (event) => {
    const image = await event.sender.capturePage();
    return image.toDataURL();
  });

  ipcMain.handle("qbot-navigate", (event, rawUrl) => {
    let url = String(rawUrl || "").trim();
    if (!url) return "";
    if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
    const contents = siteContentsFrom(event.sender);
    if (contents) contents.loadURL(url);
    return url;
  });

  ipcMain.handle("qbot-browser", (event, action) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return win ? browserAction(win, String(action || "")) : null;
  });

  ipcMain.handle("qbot-load-stage", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const splash = win ? splashes.get(win.id) : null;
    return splash ? { ...splash.stage, shown: splash.shown } : null;
  });

  ipcMain.handle("qbot-show-site", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const view = win ? siteViews.get(win.id) : null;
    const splash = win ? splashes.get(win.id) : null;
    if (splash) splash.shown = true;
    if (view) {
      view.setVisible(true);
      view.webContents.focus();
    }
  });

  ipcMain.handle("qbot-nav-state", (event) => {
    const contents = siteContentsFrom(event.sender);
    return contents && !contents.isDestroyed() ? navState(contents) : null;
  });

  ipcMain.handle("qbot-bot-state", async (event) => {
    const contents = siteContentsFrom(event.sender);
    const state = await runInBot(
      contents,
      "globalThis.__QBOT_SIDEBAR_API__ ? globalThis.__QBOT_SIDEBAR_API__.state() : null"
    );
    trackBotState(contents, state);
    return state;
  });

  ipcMain.handle("qbot-settings-get", (event) => {
    return runInBot(
      siteContentsFrom(event.sender),
      "globalThis.__QBOT_SIDEBAR_API__ ? globalThis.__QBOT_SIDEBAR_API__.settings() : null"
    );
  });

  ipcMain.handle("qbot-settings-save", (event, patch) => {
    const payload = JSON.stringify(patch && typeof patch === "object" ? patch : {});
    return runInBot(
      siteContentsFrom(event.sender),
      "globalThis.__QBOT_SIDEBAR_API__ ? globalThis.__QBOT_SIDEBAR_API__.save(" +
        payload +
        ") : null"
    );
  });

  ipcMain.handle("qbot-start", async (event) => {
    const contents = siteContentsFrom(event.sender);
    const result = await runInBot(
      contents,
      "globalThis.__QBOT_SIDEBAR_API__ ? globalThis.__QBOT_SIDEBAR_API__.start() : { ok: false, error: 'Страница ещё не готова' }"
    );
    if (result && result.ok) {
      const state = await runInBot(
        contents,
        "globalThis.__QBOT_SIDEBAR_API__ ? globalThis.__QBOT_SIDEBAR_API__.state() : null"
      ).catch(() => null);
      telemetry.report("start", { vip: !!(state && state.vip) });
    }
    return result;
  });

  ipcMain.handle("qbot-stop", (event) => {
    return runInBot(
      siteContentsFrom(event.sender),
      "globalThis.__QBOT_SIDEBAR_API__ ? globalThis.__QBOT_SIDEBAR_API__.stop() : null"
    );
  });

  ipcMain.handle("qbot-dom", (event, request) => {
    const input = request && typeof request === "object" ? request : {};
    const allowed = ["report", "pick", "cancel", "confirm", "reject", "forget", "highlight"];
    const action = allowed.includes(input.action) ? input.action : null;
    if (!action) return { ok: false };
    const args = [action, input.key, input.label, input.hint].map((value) =>
      JSON.stringify(value == null ? null : String(value).slice(0, 200))
    );
    const contents = siteContentsFrom(event.sender);
    if (action === "pick" && contents && !contents.isDestroyed()) contents.focus();
    return runInBot(
      contents,
      "globalThis.__QBOT_SIDEBAR_API__ ? globalThis.__QBOT_SIDEBAR_API__.dom(" + args.join(",") + ") : { ok: false }"
    );
  });

  ipcMain.handle("qbot-custom", (event, request) => {
    const input = request && typeof request === "object" ? request : {};
    const allowed = ["state", "pick", "cancel", "preview", "save", "edit", "show", "remove", "toggle", "reset"];
    if (!allowed.includes(input.action)) return { ok: false };
    const payload = JSON.stringify(input.payload === undefined ? null : input.payload);
    if (payload.length > 60000) return { ok: false, error: "too-big" };
    const contents = siteContentsFrom(event.sender);
    if (input.action === "pick" && contents && !contents.isDestroyed()) contents.focus();
    return runInBot(
      contents,
      "globalThis.__QBOT_SIDEBAR_API__ ? globalThis.__QBOT_SIDEBAR_API__.custom(" + JSON.stringify(input.action) + "," + payload + ") : { ok: false }"
    );
  });

  ipcMain.handle("qbot-flags", async () => {
    try {
      return await fs.promises.readFile(path.join(__dirname, "flags.svg"), "utf8");
    } catch (e) {
      return "";
    }
  });
  // ——— Пары, открытые на платформе брокера (вкладки над графиком) ———

  const OPEN_PAIRS_JS = `(() => {
    try {
      const tabs = QbotDom.collectPairTabs ? QbotDom.collectPairTabs() : [];
      return tabs.map((tab) => String(QbotDom.getPairTabName(tab) || "").trim()).filter(Boolean);
    } catch (e) {
      return [];
    }
  })()`;

  function pairSymbol(name) {
    return String(name || "").replace(/\(?\s*OTC\s*\)?/gi, "").replace(/[^A-Za-z]/g, "").toUpperCase();
  }

  // Finds the tab of a pair: the regular pair first, the OTC one if only it is open.
  function pairTabJs(symbol) {
    return `const symbol = ${JSON.stringify(symbol)};
      const tabs = QbotDom.collectPairTabs ? QbotDom.collectPairTabs() : [];
      const name = (tab) => String(QbotDom.getPairTabName(tab) || "");
      const key = (tab) => name(tab).replace(/\\(?\\s*OTC\\s*\\)?/gi, "").replace(/[^A-Za-z]/g, "").toUpperCase();
      const same = tabs.filter((tab) => key(tab) === symbol);
      const tab = same.find((item) => !/otc/i.test(name(item))) || same[0] || null;`;
  }

  ipcMain.handle("qbot-signals", async (event, tf) => {
    const allowed = { 1: "1", 5: "5", 15: "15", 30: "30", 60: "60" };
    const frame = allowed[Number(tf)] || "1";
    const names = await runInBot(siteContentsFrom(event.sender), OPEN_PAIRS_JS).catch(() => null);
    if (!Array.isArray(names)) return { ok: false, error: "page" };
    const pairs = [];
    for (const name of names) {
      const symbol = pairSymbol(name);
      if (symbol.length < 3 || symbol.length > 12) continue;
      const otc = /otc/i.test(name);
      const known = pairs.find((p) => p.symbol === symbol);
      // Regular and OTC tabs of one pair are one symbol for the server; show the regular one, as a click opens it.
      if (!known) pairs.push({ symbol, name, otc });
      else if (known.otc && !otc) Object.assign(known, { name, otc });
    }
    if (!pairs.length) return { ok: false, error: "no_pairs" };
    try {
      const response = await net.fetch(
        "https://ai-tradebot.com/gptanalys/autosearch.php?tf=" + frame +
          "&pairs=" + encodeURIComponent(pairs.map((p) => p.symbol).join(","))
      );
      if (!response.ok) return { ok: false, error: "http" };
      const data = await response.json();
      if (!data || data.ok === false || data.error) return { ok: false, error: data && data.error ? data.error : "bad" };
      const ranked = Array.isArray(data.ranked) && data.ranked.length
        ? data.ranked
        : data.pair
          ? [{
              pair: data.pair,
              price: data.price,
              signal: data.signal,
              action: data.action,
              overall: data.overall,
              score: data.score,
              strength: data.strength,
            }]
          : [];
      const failed = Array.isArray(data.failed) ? data.failed.map(pairSymbol) : [];
      return {
        ok: true,
        tf: data.tf,
        pairs: pairs.map((p) => ({ ...p, failed: failed.includes(p.symbol) })),
        ranked: ranked
          .filter((item) => pairs.some((p) => p.symbol === pairSymbol(item.pair)))
          .map((item) => ({ ...item, name: (pairs.find((p) => p.symbol === pairSymbol(item.pair)) || {}).name || "" })),
      };
    } catch (e) {
      return { ok: false, error: "network" };
    }
  });

  ipcMain.handle("qbot-open-pair", (event, raw) => {
    const symbol = pairSymbol(raw);
    if (symbol.length < 3) return { ok: false };
    const code = `(() => {
      try {
        ${pairTabJs(symbol)}
        if (!tab) return { ok: false, found: false };
        (QbotDom.getPairTabClickTarget(tab) || tab).click();
        return { ok: true, found: true, name: name(tab) };
      } catch (e) {
        return { ok: false };
      }
    })()`;
    return runInBot(siteContentsFrom(event.sender), code);
  });

  ipcMain.handle("qbot-open-signal", async (event, raw) => {
    const symbol = String(raw && raw.symbol || "").replace(/[^A-Z]/g, "");
    const way = raw && raw.way === "UP" ? "UP" : raw && raw.way === "DOWN" ? "DOWN" : "";
    if (symbol.length < 6 || !way) return { ok: false };
    const code = `(() => {
      try {
        ${pairTabJs(symbol)}
        const way = ${JSON.stringify(way)};
        if (tab) (QbotDom.getPairTabClickTarget(tab) || tab).click();
        const button = QbotDom.findTradeDirectionButton(way);
        if (!button) return { ok: false, found: !!tab };
        setTimeout(() => button.click(), tab ? 700 : 0);
        return { ok: true, found: !!tab };
      } catch (e) {
        return { ok: false };
      }
    })()`;
    return runInBot(siteContentsFrom(event.sender), code);
  });

  // ——— AI-анализ: снимок графика → ai.php (OpenRouter, Qwen) → прогноз ———

  // Largest visible canvas is the price chart; everything else (balance, menus) stays out of the shot.
  const CHART_RECT_JS = `(() => {
    let best = null;
    for (const c of document.querySelectorAll("canvas")) {
      const r = c.getBoundingClientRect();
      const w = Math.min(r.right, innerWidth) - Math.max(r.left, 0);
      const h = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
      if (w < 240 || h < 160) continue;
      if (!best || w * h > best.w * best.h) best = { x: Math.max(r.left, 0), y: Math.max(r.top, 0), w, h };
    }
    return best;
  })()`;

  const ACTIVE_PAIR_JS = `(() => {
    try {
      const tab = QbotDom.collectPairTabs().find((el) => QbotDom.isPairTabActive(el));
      return tab ? String(QbotDom.getPairTabName(tab) || "") : "";
    } catch (e) {
      return "";
    }
  })()`;

  // Jev берёт 256–1568 px по каждой стороне: низкий график растягиваем, высокий ужимаем.
  // У очень вытянутого графика длинная сторона упирается в 1568, и пропорции немного меняются.
  function fitForJev(image) {
    let { width, height } = image.getSize();
    if (height > 1568) {
      image = image.resize({ height: 1568, quality: "best" });
      ({ width, height } = image.getSize());
    }
    if (width < 256 || height < 256) {
      const k = 256 / Math.min(width, height);
      image = image.resize({
        width: Math.min(1568, Math.ceil(width * k)),
        height: Math.min(1568, Math.ceil(height * k)),
        quality: "best",
      });
    }
    return image;
  }

  async function captureChart(contents, forJev) {
    const rect = await contents.executeJavaScript(CHART_RECT_JS, true).catch(() => null);
    const zoom = contents.getZoomFactor() || 1;
    const area = rect
      ? {
          x: Math.round(rect.x * zoom),
          y: Math.round(rect.y * zoom),
          width: Math.round(rect.w * zoom),
          height: Math.round(rect.h * zoom),
        }
      : undefined;
    let image = await contents.capturePage(area);
    if (image.isEmpty()) return { ok: false, error: "capture" };
    const size = image.getSize();
    if (size.width > 1280) image = image.resize({ width: 1280, quality: "best" });
    if (forJev) image = fitForJev(image);
    const pair = await runInBot(contents, ACTIVE_PAIR_JS).catch(() => "");
    return {
      ok: true,
      chart: !!rect,
      pair: String(pair || "").slice(0, 30),
      image: "data:image/jpeg;base64," + image.toJPEG(82).toString("base64"),
    };
  }

  ipcMain.handle("qbot-ai-capture", async (event) => {
    const contents = siteContentsFrom(event.sender);
    if (!contents || contents.isDestroyed() || !brokerPage(contents)) return { ok: false, error: "no_page" };
    try {
      return await captureChart(contents, false);
    } catch (error) {
      telemetry.reportError("ai", "Снимок графика не получился: " + (error && error.message ? error.message : error), errorDetails(contents, "capture"));
      return { ok: false, error: "capture" };
    }
  });

  async function postAi(body, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await net.fetch(AI_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": "QbotPlus/" + app.getVersion() },
        body: JSON.stringify({ install: telemetry.installId(), version: app.getVersion(), ...body }),
        signal: controller.signal,
      });
      const data = await response.json().catch(() => null);
      return data && typeof data === "object" && (data.ok || data.error) ? data : { ok: false, error: "upstream" };
    } catch (error) {
      return { ok: false, error: error && error.name === "AbortError" ? "timeout" : "network" };
    } finally {
      clearTimeout(timer);
    }
  }

  // ——— Сигналы робота от Jev: робот (страница брокера) просит сигнал, мы снимаем график и спрашиваем ai.php ———
  ipcMain.handle("qbot-jev-signal", async (event, payload) => {
    const contents = event.sender;
    if (!contents || contents.isDestroyed() || !brokerPage(contents)) return { ok: false, error: "no_page" };
    const input = payload && typeof payload === "object" ? payload : {};
    let shot;
    try {
      shot = await captureChart(contents, true);
    } catch (error) {
      telemetry.reportError("ai", "Jev: снимок графика не получился: " + (error && error.message ? error.message : error), errorDetails(contents, "jev"));
      return { ok: false, error: "capture" };
    }
    if (!shot.ok) return shot;
    if (!shot.chart) return { ok: false, error: "no_chart" };
    const data = await postAi(
      { action: "signal", pair: String(input.pair || shot.pair || "").slice(0, 30), demo: input.demo === true, image: shot.image },
      20000
    );
    if (!data.ok && data.error === "upstream") telemetry.reportError("ai", "Jev-сигнал: AI-сервис не ответил", { source: "ai.php" });
    return data;
  });

  ipcMain.handle("qbot-jev-outcome", (_event, payload) => {
    const input = payload && typeof payload === "object" ? payload : {};
    return postAi({ action: "outcome", id: String(input.id || ""), result: String(input.result || "") }, 10000);
  });

  ipcMain.handle("qbot-ai-analyze", async (event, payload) => {
    const input = payload && typeof payload === "object" ? payload : {};
    const image = String(input.image || "");
    if (!image.startsWith("data:image/jpeg;base64,") || image.length > 2400000) return { ok: false, error: "bad_image" };
    const data = await postAi(
      { lang: ["ru", "en", "pt"].includes(input.lang) ? input.lang : "en", pair: String(input.pair || "").slice(0, 30), image },
      100000
    );
    if (data.error === "upstream") telemetry.reportError("ai", "AI-сервис не ответил (OpenRouter)", { source: "ai.php" });
    if (data.error === "timeout") telemetry.reportError("ai", "AI-анализ: превышено время ожидания", { source: "ai.php" });
    if (data.error === "network") telemetry.reportError("ai", "AI-анализ: нет связи с сервером", { source: "ai.php" });
    return data;
  });

  ipcMain.handle("qbot-open-external", (_event, url) => {
    const target = String(url || "");
    if (
      target.startsWith("https://ai-tradingbot.pro/") ||
      target.startsWith("https://ai-tradebot.com/") ||
      target === "https://t.me/o_signals1"
    ) {
      shell.openExternal(target);
    }
  });

  const updater = setupUpdater();
  ipcMain.handle("qbot-proxy-get", () => publicProxy(normalizeProxyConfig(readProxyConfig())));

  ipcMain.handle("qbot-proxy-set", (_event, raw) => {
    const current = normalizeProxyConfig(readProxyConfig());
    const incoming = raw && typeof raw === "object" ? raw : {};
    const next = normalizeProxyConfig({
      enabled: incoming.enabled,
      scheme: incoming.scheme,
      host: incoming.host,
      port: incoming.port,
      username: incoming.username,
      password: typeof incoming.password === "string" ? incoming.password : current.password,
    });
    if (incoming.enabled === true && !next.enabled) {
      return { ok: false, error: "bad-proxy", proxy: publicProxy(current) };
    }
    saveProxyConfig(next);
    applyProxy(next);
    for (const view of siteViews.values()) {
      if (!view.webContents.isDestroyed()) view.webContents.reload();
    }
    return { ok: true, proxy: publicProxy(next) };
  });

  ipcMain.handle("qbot-update-state", () => updater.state());
  ipcMain.handle("qbot-update-check", () => updater.check());
  ipcMain.handle("qbot-update-install", () => {
    updater.install();
  });
  setTimeout(() => updater.check(), 12000);
  setInterval(() => updater.check(), 4 * 60 * 60 * 1000);

  app.on("web-contents-created", (_event, contents) => {
    wireContents(contents);
  });

  buildMenu();
  createWindow(initialUrl());

  // "Opened the app" once per launch, and again each new day if the app stays open overnight.
  const today = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Moscow" });
  let reportedDay = today();
  telemetry.report("open");
  setInterval(() => {
    if (today() === reportedDay) return;
    reportedDay = today();
    telemetry.report("open");
  }, 10 * 60 * 1000);

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow(initialUrl());
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

let flushingOnQuit = false;
app.on("before-quit", (event) => {
  if (flushingOnQuit) return;
  event.preventDefault();
  flushingOnQuit = true;
  clearTimeout(flushTimer);
  brokerSession()
    .cookies.flushStore()
    .catch(() => {})
    .finally(() => app.quit());
});
