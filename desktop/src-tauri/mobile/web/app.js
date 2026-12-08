/*
 * 手机页的界面逻辑。与 core.js 一起被服务端内联进同一个页面（整站一次请求）。
 * 结构：状态 → 接口 → 渲染工具 → 各页面 → 轮询 → 启动。
 *
 * 三条底线：
 * - 远端来的文字（会话名、转录、状态说明）一律经 textContent 进文档，不拼 HTML；
 * - 轮询只在页面可见时排一次 setTimeout，成功失败都续排；不可见即停；
 * - 每次轮询后先比内容指纹，没变就不动文档——免得把用户正要点的按钮换掉。
 */
(function () {
  "use strict";

  var C = window.CCB;
  var root = document.getElementById("app");
  /** 底部输入条的容器（在 `#app` 之外，见 index.html）。 */
  var composeRoot = document.getElementById("compose");
  /** 状态轮询间隔（毫秒）。与桌面端「状态 5s」的口径一致。 */
  var POLL_MS = 5000;
  /**
   * 画面的轮询间隔，分四档（见 `terminalPollGap`）。
   *
   * 🔴 **这条路的上限是网络，不是定时器。** 实测经 Cloudflare 快隧道，单个请求要
   * 0.9–3.1 秒（本机回环同一接口 3 毫秒），所以「拉得多快」根本决定不了「看起来多快」；
   * 拉得太快只会把隧道塞满、让每条请求排队到几秒。现在改成：
   * 手指刚动过（滚轮响应本身带回一帧，这里只是兜底）或刚变过 → 750ms；
   * 连续几拍没变化 → 10 秒（没人在看的时候不该一直占着隧道）。
   */
  var TERMINAL_POLL_MS = 2000;
  /** 静止够久就退到这一档：隧道上每条请求近一秒，2 秒一拉等于一直把它占满。 */
  var TERMINAL_IDLE_MS = 10000;
  /** 连续这么多拍都没变化，就当没人在看画面。 */
  var QUIET_POLLS = 3;
  /** 刚发过滚轮：这段时间内按「跟手档」拉帧。 */
  var POLL_WHEEL_WINDOW_MS = 2500;
  var POLL_WHEEL_MS = 750;
  /** 刚收到过变化：还要盯着看，按「盯屏档」。 */
  var POLL_CHANGE_WINDOW_MS = 2000;
  var POLL_CHANGE_MS = 750;
  /** 「画面翻页」偏好存在这个浏览器的哪个键里（`swipe` / `bar`，见设置页）。 */
  var PAN_KEY = "ccBridge.mobilePanMode";
  var APPEARANCE_KEY = "ccBridge.mobileAppearance";
  /** 竖滑每移动这么多像素算一格滚轮。太密会把一次轻滑变成十几格。 */
  var SWIPE_STEP = 28;
  /** 方向判定阈值：小于这个距离的位移既不算横也不算竖（多半是点击时的手抖）。 */
  var SWIPE_SLOP = 10;
  /** 竖滑要明显压过横滑才归竖：否则想横滑看长行时会被判成翻页。 */
  var SWIPE_RATIO = 1.2;
  /** 一个请求最多合并几格，与 Rust `clamp(1, 8)` 一致。 */
  var WHEEL_MAX_STEPS = 8;
  /**
   * 本地预测最多领先几行。
   *
   * 领先多少就得在边缘露出一片「还没回来的内容」的空白。3 行 ≈ 45px，是能被当成
   * 「正在加载」的上限；再多就不是丝滑，而是画面破了。
   */
  var LEAD_MAX = 3;

  var state = {
    token: "", sessionEpoch: 0, frameRequest: 0, composing: false, commandsOpen: false, commandSearch: "", commandPending: null, commandScrollTop: 0, digits: false,
    writeQueues: {}, readBusy: {}, drafts: Object.create(null),
    computer: "",
    device: null,
    /** 手里这枚令牌是为哪个入口发的：`tunnel`（外网）或 `lan`（局域网直连）。 */
    entry: "",
    /** 电脑的局域网地址；只有经外网入口连着、且电脑开了直连时才有。 */
    lan: null,
    sessions: [],
    offline: false,
    /** 「切换到直连」没成功时的原因；成功与否都只影响那张卡片。 */
    handoffError: "", handoffPending: null,
    /** 正在看着的会话（`sessions` 里的 id）；空 = 不在会话页上。 */
    sessionId: "",
    /**
     * 审批卡的状态：`status` 空 / `submitting` / `done` / `error`。
     * 只对当前会话有效——换会话时清掉（见 `openSession`）。
     */
    approval: { status: "", action: "", error: "" },
    /** 会话页手里那份记录。 */
    transcript: freshTranscript(),
    /** 会话页手里那份终端画面（`CCB.emptyTerminal()` 同构，由帧增量并起来）。 */
    terminal: C.emptyTerminal(),
    /** 画面的轮询定时器：只在「屏幕」这一页上跑，间隔按下面 `terminalPollGap()` 分三档。 */
    terminalTimer: 0,
    /** 上一次向外发滚轮的时刻（`Date.now()`）。刚滑过就按「跟手档」拉帧。 */
    lastWheelAt: 0,
    /** 上一次画面真的变了（`Date.now()`）。刚变过就按「盯屏档」拉帧。 */
    lastFrameAt: 0, lastTerminalRequestAt: 0,
    /** 有一条滚轮请求在途。同一时刻只放一条：并发会把隧道上的每条都拖到两三秒。 */
    wheelInFlight: false,
    /** 连续几拍拉到的都是「没变化」。够多就认为没人在看画面，轮询退到最慢那档。 */
    quietPolls: 0,
    /** 手指是不是按在画面上。按着的时候，轮询来的帧不拿它归零预测位移。 */
    touching: false,
    /**
     * 底部输入条的状态。`text` 是唯一真源——DOM 里的 `value` 只是它的投影，
     * 所以任何一次重画之后都能把用户打了一半的字还原回去。
     */
    input: freshInput(),
    /**
     * 按键板的状态。`open` 是面板展开与否（只影响界面，不影响能不能按）；
     * `error` 是上一次按键被拒的原因，几秒后自己消失——键是瞬时的，留着一句旧错误
     * 会让人以为界面卡住了。
     *
     * 🔴 这里**没有** `sending`：键按下即发，不等回执也不禁用面板。连按 ↑↑↑ 要跟手，
     * 锁一个 `sending` 就等于把「连按」废掉（电脑端那边键类也不串行，见 `Execution::serial`）。
     */
    keys: { open: false, error: "", errorTimer: 0 },
    timer: 0,
    view: "",
    /** 当前页面最后一次画出来时的内容指纹。 */
    painted: "",
    /** 用户驱动的页面关系变化才入场；轮询更新不重复播放整页动画。 */
    motionKey: "",
    search: "", filter: "all", pane: "screen", unread: false, scrollOffsets: {},
    /** 「画面翻页」：`swipe`（默认，上下滑动）或 `bar`（画面下方的按钮条）。 */
    panMode: loadPanMode(),
    /**
     * 「看历史」：电脑端在 Claude Code 擦掉已保存行之前抢下的那几十屏。
     * `active` 时「画面」页整个换成历史浏览；`stack` 是已看过的更晚的屏
     * （客户端缓存，「更晚」往回走不再请求——隧道一次往返 0.5–1.2 秒）。
     */
    history: {
      active: false,
      view: C.emptyTerminal(),
      n: 0,
      stack: [],
      more: false,
      loading: false,
      error: "",
      empty: false
    },
    appearance: loadAppearance()
  };
  var searchState = freshSearch();
  var searchRevision = 0;
  var selectionDeferred = false;
  var activeViewTransition = null;
  var motionRevision = 0;
  var terminalTabNavigation = false;
  var tabletSidebar = null;
  var tabletSidebarCollapsed = false;
  var tabletWindowKnown = false;
  var sessionRowsHost = null, sessionRowsPrint = "";
  var routeDepth = 0, restoringRoute = false, overlaySequence = 0, activeOverlay = "";
  var overlayRoutes = Object.create(null);
  var afterOverlayDismiss = null;
  var notificationTarget = new URLSearchParams(window.location.hash.slice(1)).get("session") || "";
  var notificationNotice = "";
  var notificationStateReady = false;

  function freshInput() {
    return { text: "", revision: 0, sending: false, error: "", sent: "", operationId: "", action: "" };
  }

  /** 空的一份记录：还没读过。 */
  function freshTranscript() {
    return {
      /** 版本号里的会话编号。换了说明远端开了新会话，手里的旧轮次不再接续。 */
      sessionKey: "",
      /** 手里这份的版本号；下次带着它来问，没变就不重传。 */
      rev: "",
      turns: [],
      /** 更早的记录没有带来。 */
      truncated: false,
      source: "",
      loading: true,
      /** 这个终端暂时给不出记录的原因（`no-cwd` / `not-found`）。 */
      missing: "",
      /** 这一轮没读成的原因；空 = 正常。读不成时手里的旧内容照旧显示。 */
      error: "",
      detail: ""
    };
  }

  var api = C.createApi({
    fetchFn: function (path, init) {
      return window.fetch(path, init);
    },
    getToken: function () {
      return state.token;
    }
  });
  var p1 = window.CCBP1({
    state: state, el: el, api: api, operationId: newOperationId, errorText: C.errorText,
    currentSession: currentSession, render: paint, openSession: openSession, closeSession: backToSessions,
    disconnected: disconnected, syncCompose: syncCompose, measureCompose: measureCompose, copy: copyOperation,
    refreshSessions: refreshSessions,
    openOverlay: openOverlay, dismissOverlay: dismissOverlay,
    focusCompose: function () { if (compose) compose.input.focus(); },
    fillPath: function (path) {
      if (writeReason(false) || state.input.sending) return false;
      var quoted = "'" + path.replace(/'/g, "'\"'\"'") + "'";
      state.input.text += (state.input.text && !/\s$/.test(state.input.text) ? " " : "") + quoted;
      state.input.revision++; state.input.operationId = ""; state.input.error = ""; state.input.sent = "";
      syncCompose(); if (compose) { compose.input.value = state.input.text; compose.input.focus(); }
      return true;
    }
  });
  var p2 = window.CCBP2({
    state: state, el: el, icon: icon, refreshSessions: refreshSessions, disconnected: disconnected, openSession: openSession,
    openOverlay: openOverlay, dismissOverlay: dismissOverlay,
    openApproval: function (id) { openSession(id, false, true); }, openNotification: queueNotification
  });
  var stateReadSequence = 0, stateAppliedSequence = 0;
  function readState() {
    var sequence = ++stateReadSequence, auth = state.token;
    return api.state(p2.cursor()).then(function (data) {
      if (state.token !== auth || sequence < stateAppliedSequence) throw writeError("aborted", "状态请求已失效");
      stateAppliedSequence = sequence; return data;
    }, function (error) {
      if (state.token !== auth || sequence < stateAppliedSequence) throw writeError("aborted", "状态请求已失效");
      throw error;
    });
  }
  function refreshSessions() {
    return readState().then(function (data) { applyState(data); paint(); });
  }
  function queueNotification(id) {
    if (typeof id !== "string" || !id || id.length > 128 || /[\x00-\x1f\x7f]/.test(id)) return;
    notificationTarget = id;
    if (state.token) refreshSessions().catch(function (error) { if (error.status === 401) disconnected(); });
  }
  function consumeNotification() {
    if (!notificationTarget || !notificationStateReady || !state.token || !state.device) return;
    var id = notificationTarget; notificationTarget = "";
    var hash = new URLSearchParams(window.location.hash.slice(1)); hash.delete("session");
    window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search + (hash.size ? "#" + hash.toString() : ""));
    if (id.length <= 128 && state.sessions.some(function (session) { return session.id === id; })) openSession(id);
    else { notificationNotice = "通知关联的会话已关闭或不可访问，请从列表选择其他会话。"; viewApp(); }
  }

  function sessionQueue(id) {
    if (!state.writeQueues[id]) state.writeQueues[id] = C.createWriteQueue();
    return state.writeQueues[id];
  }
  function writeReason(input) {
    var session = currentSession();
    if (!session || !state.token || !session.connected) return "终端已断开";
    if (state.offline) return "离线，等待重连";
    if ((state.device || {}).permission !== "approve") return "此设备只有查看权限";
    if (sessionQueue(session.id).blocked()) return "写入结果未知，请先核对画面";
    return input ? C.inputBlockedReason(session.agent) : "";
  }
  function writeError(code, message) { var error = new Error(message); error.code = code; return error; }
  function abandonReads() { state.sessionEpoch++; state.readBusy = {}; api.cancelReads(); }
  function liveRequest(id, epoch) { return !!state.token && state.sessionId === id && state.sessionEpoch === epoch; }
  function loadAppearance() {
    try {
      var value = JSON.parse(localStorage.getItem(APPEARANCE_KEY) || "null");
      return { material: value && value.material === "classic" ? "classic" : "glass", mode: value && ["light", "dark", "auto"].indexOf(value.mode) >= 0 ? value.mode : "auto" };
    } catch (err) { return { material: "glass", mode: "auto" }; }
  }
  function applyAppearance() {
    document.documentElement.setAttribute("data-mobile-material", state.appearance.material);
    document.documentElement.setAttribute("data-mobile-mode", state.appearance.mode);
  }
  function saveAppearance(material, mode) {
    if (material) state.appearance.material = material;
    if (mode) state.appearance.mode = mode;
    applyAppearance();
    try { localStorage.setItem(APPEARANCE_KEY, JSON.stringify(state.appearance)); } catch (err) { /* only this tab */ }
    paint();
  }
  function rememberRoute(push, view) {
    if (restoringRoute) return;
    if (!window.history || typeof window.history.replaceState !== "function") return;
    var route = {
      ccBridgeMobile: true, view: view || (state.view === "device" ? "device" : state.sessionId ? "session" : "app"), sessionId: state.sessionId || "", pane: state.pane,
      depth: push ? routeDepth + 1 : routeDepth, overlay: activeOverlay,
      panel: state.commandsOpen ? "commands" : state.keys.open ? "keys" : state.history.active ? "history" : ""
    };
    try { window.history[push ? "pushState" : "replaceState"](route, "", window.location.href); routeDepth = route.depth; } catch (err) { /* sandboxed webview may block history state */ }
  }
  function openOverlay(reopen) {
    if (restoringRoute || !state.token) return;
    rememberRoute(false);
    var baseDepth = activeOverlay && overlayRoutes[activeOverlay] ? overlayRoutes[activeOverlay].baseDepth : routeDepth;
    activeOverlay = String(++overlaySequence);
    overlayRoutes[activeOverlay] = { reopen: reopen, token: state.token, sessionId: state.sessionId, baseDepth: baseDepth };
    // Keep forward navigation useful without retaining unbounded detached dialog closures.
    delete overlayRoutes[String(overlaySequence - 64)];
    rememberRoute(true);
  }
  function dismissOverlay(all, after) {
    if (activeOverlay && routeDepth > 0) {
      var overlay = overlayRoutes[activeOverlay];
      if (typeof after === "function") afterOverlayDismiss = { token: state.token, run: after };
      window.history.go(all === true && overlay ? overlay.baseDepth - routeDepth : -1); return;
    }
    p1.close(); p2.close(); closeExit(); activeOverlay = ""; rememberRoute(false);
    if (typeof after === "function") after();
  }
  function backToSessions() {
    if (routeDepth > 0) window.history.go(-routeDepth);
    else closeSession();
  }

  // ── 令牌存储 ─────────────────────────────────────────────
  // 无痕模式下浏览器可能不让写存储：那就只放内存里，本次打开期间仍然可用。
  function loadToken() {
    try {
      return localStorage.getItem(C.STORAGE_KEY) || "";
    } catch (err) {
      return "";
    }
  }
  function saveToken(token) {
    state.token = token;
    try {
      localStorage.setItem(C.STORAGE_KEY, token);
    } catch (err) {
      /* 只留在内存里 */
    }
  }
  function forgetToken() {
    sessionRowsHost = null; sessionRowsPrint = "";
    notificationStateReady = false;
    afterOverlayDismiss = null;
    activeOverlay = ""; overlayRoutes = Object.create(null);
    if (p1) p1.clear();
    if (p2) p2.clear();
    state.token = "";
    // 草稿只属于这次连接，退出或撤销后不能被浏览器后退或迟到回包恢复。
    searchState = freshSearch(); searchRevision++;
    state.drafts = Object.create(null);
    state.input = freshInput();
    if (compose) compose.input.value = "";
    try {
      localStorage.removeItem(C.STORAGE_KEY);
    } catch (err) {
      /* 本来就没存上 */
    }
  }

  // ── 翻页偏好 ─────────────────────────────────────────────
  // 与令牌一样处理无痕模式：写不进去就只在这次打开期间生效。
  function loadPanMode() {
    try {
      return C.normalizePanMode(localStorage.getItem(PAN_KEY));
    } catch (err) {
      return "swipe";
    }
  }
  function savePanMode(mode) {
    var next = C.normalizePanMode(mode);
    if (state.panMode === next) return;
    state.panMode = next;
    try {
      localStorage.setItem(PAN_KEY, next);
    } catch (err) {
      /* 只留在内存里 */
    }
    // 会话页的指纹里没有 `panMode`：切换只发生在「当前连接」页，回到画面必然经过
    // 一次页面名变化（`show` 会整体重画）。将来若把切换入口搬进画面页，这一行就
    // 不够了——那时要么改指纹，要么在这里把 `state.painted` 清掉。
    paint();
  }

  // ── 渲染工具 ─────────────────────────────────────────────
  function el(tag, props, children) {
    var node = document.createElement(tag);
    Object.keys(props || {}).forEach(function (key) {
      var value = props[key];
      if (value === undefined || value === null || value === false) return;
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = value;
      else if (key === "disabled") node.disabled = true;
      // 事件名区分大小写：`onClick` 对应的是 `click`，不转小写就永远等不到。
      else if (key.slice(0, 2) === "on") node.addEventListener(key.slice(2).toLowerCase(), value);
      else node.setAttribute(key, value === true ? "" : value);
    });
    (children || []).forEach(function (child) {
      if (child === undefined || child === null || child === false) return;
      node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
    });
    return node;
  }

  // Paths are the same SVG geometry used by the desktop Icon component.
  var paths = {
    chevronLeft: "M15 18l-6-6 6-6", chevronRight: "M9 6l6 6-6 6",
    monitor: "M2 3h20v14H2zM8 21h8M12 17v4",
    terminal: "M4 17l6-6-6-6M12 19h8", search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM21 21l-4.35-4.35",
    shield: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z",
    check: "M20 6 9 17l-5-5", close: "M18 6 6 18M6 6l12 12", lock: "M5 11h14v9H5zM7 11V7a5 5 0 0 1 10 0v4",
    power: "M18.36 6.64a9 9 0 1 1-12.73 0M12 2v10",
    message: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z",
    copy: "M9 9h11v13H7V9zM5 15H2V2h13v3",
    alert: "M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0zM12 9v4M12 17h.01",
    arrowDown: "M12 5v14M5 12l7 7 7-7",
    arrowUp: "M12 19V5M5 12l7-7 7 7",
    // 键区开关。一个键盘轮廓 + 一排键位点：在 32px 里比「⌨」字符更稳定（不挑字体）。
    keyboard: "M2 6h20v12H2zM6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10",
    bell: "M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"
  };
  function icon(name, size) {
    var node = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    var path = document.createElementNS(node.namespaceURI, "path");
    var attrs = { width: size || 18, height: size || 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "1.8", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", class: "icon" };
    Object.keys(attrs).forEach(function (key) { node.setAttribute(key, attrs[key]); });
    path.setAttribute("d", paths[name] || paths.monitor); node.appendChild(path); return node;
  }
  function symbol(name) { return el("span", { class: "symbol" }, [icon(name, 25)]); }

  /** Preserve the content-list position and focus when a poll changes the current page. */
  function show(node, view, fingerprint, afterCommit) {
    if (state.view === view && fingerprint && state.painted === fingerprint) return;
    var renderRevision = ++motionRevision;
    if (activeViewTransition && typeof activeViewTransition.skipTransition === "function") activeViewTransition.skipTransition();
    activeViewTransition = null;
    var sameView = state.view === view;
    var previousMotion = state.motionKey ? state.motionKey.split("|") : [];
    var wasOffline = !!root.querySelector(".offline-banner:not([hidden])");
    var nextMotionKey = [view, state.sessionId, state.pane, state.commandsOpen, state.history.active].join("|");
    if (view === "session" && state.view === view && nextMotionKey === state.motionKey && contentSelection()) {
      selectionDeferred = true;
      syncCompose();
      return;
    }
    var animate = nextMotionKey !== state.motionKey;
    var motionDirection = "forward";
    if (previousMotion.length) {
      if (previousMotion[0] === view && previousMotion[3] !== String(state.commandsOpen)) {
        motionDirection = state.commandsOpen ? "forward" : "back";
      } else if ((previousMotion[0] === "session" && view === "app") ||
        (previousMotion[0] === "device" && (view === "session" || view === "app"))) {
        motionDirection = "back";
      } else if (previousMotion[0] === view && previousMotion[4] !== String(state.history.active)) {
        motionDirection = state.history.active ? "forward" : "back";
      } else if (previousMotion[0] === view && previousMotion[2] !== state.pane) {
        motionDirection = "crossfade";
      }
    }
    var reduceMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    var canTransition = animate && node && root.querySelector(".screen") && !reduceMotion && typeof document.startViewTransition === "function";
    // `.terminal-frame` 也在里面：外层重建（切页、状态轮询）时它会被搬进新树，
    // 滚动位置不带过去就会跳回顶部。帧更新本身不走这里（见 `paintTerminal`）。
    var oldList = root.querySelector(".message-list,.session-list,.approval-detail-list,.terminal-frame,.commands-list");
    if (oldList) state.scrollOffsets[oldList.className] = oldList.scrollTop;
    var focused = document.activeElement;
    var focusKey = sameView && root.contains(focused) ? focused.getAttribute("data-focus") : "";
    if (view !== "device") state.handoffPending = null;
    state.view = view; state.painted = fingerprint || ""; state.motionKey = nextMotionKey;
    if (animate && node && node.classList) {
      node.classList.add("motion-enter");
      node.setAttribute("data-motion-direction", motionDirection);
    }
    function commitScreen() {
      if (renderRevision !== motionRevision) return;
      var previousHeading = root.querySelector("#approval-title, #commands-title");
      var heading = node.querySelector("#approval-title, #commands-title");
      var previousPanel = root.querySelector(".commands-panel");
      var nextPanel = node.querySelector(".commands-panel");
      if (previousPanel && nextPanel && sameView && previousMotion[1] === state.sessionId) {
        // A status update must leave the search field connected so an active IME keeps its session.
        root.querySelector(".top").replaceWith(node.querySelector(".top"));
        var oldConversation = root.querySelector(".conversation");
        Array.prototype.slice.call(oldConversation.children).forEach(function (child) {
          if (child !== previousPanel) child.remove();
        });
        Array.prototype.slice.call(nextPanel.parentElement.children).forEach(function (child) {
          if (child !== nextPanel) oldConversation.insertBefore(child, previousPanel);
        });
        heading = previousHeading;
      } else {
        root.replaceChildren(node);
      }
      // View transitions commit asynchronously; populate lists only after their new DOM exists.
      if (view === "app") updateSessionList();
      var offline = root.querySelector(".offline-banner:not([hidden])");
      if (offline && !wasOffline) offline.classList.add("motion-state-enter");
      var connectionStatus = root.querySelector(".connection-status");
      if (connectionStatus && wasOffline && !state.offline) connectionStatus.classList.add("motion-state-enter");
      var list = root.querySelector(".message-list,.session-list,.approval-detail-list,.terminal-frame,.commands-list");
      if (list) list.scrollTop = state.scrollOffsets[list.className] || 0;
      if (heading && (!previousHeading || heading.id !== previousHeading.id)) {
        heading.focus({ preventScroll: true });
      } else if (focusKey && !root.contains(document.activeElement)) {
        var targets = root.querySelectorAll("[data-focus]");
        for (var i = 0; i < targets.length; i++) if (targets[i].getAttribute("data-focus") === focusKey) targets[i].focus({ preventScroll: true });
      }
      // 输入条在 `#app` 之外，`replaceChildren` 管不到它：页面换了要跟着显示/收起。
      // 这里是**所有页面渲染的唯一出口**，所以放这一处就够（`state.view` 在上一行已更新）。
      syncCompose();
      if (afterCommit) afterCommit();
    }
    if (canTransition) {
      root.classList.add("view-transition-active");
      document.documentElement.setAttribute("data-mobile-motion-direction", motionDirection);
      try {
        var transition = document.startViewTransition(commitScreen);
        if (transition.ready) transition.ready.catch(function () { /* A superseded transition may skip its snapshot. */ });
        activeViewTransition = transition;
        function finishViewTransition() {
          if (activeViewTransition !== transition) return;
          activeViewTransition = null;
          root.classList.remove("view-transition-active");
          document.documentElement.removeAttribute("data-mobile-motion-direction");
        }
        transition.finished.then(finishViewTransition, finishViewTransition);
      } catch (_error) {
        root.classList.remove("view-transition-active");
        document.documentElement.removeAttribute("data-mobile-motion-direction");
        commitScreen();
      }
    } else {
      root.classList.remove("view-transition-active");
      document.documentElement.removeAttribute("data-mobile-motion-direction");
      commitScreen();
    }
  }
  function screen(children) {
    return el("div", { class: "screen" }, [children[0], el("main", { class: "content" }, children.slice(1))]);
  }
  function top(options) {
    options = options || {};
    return el("header", { class: "top" }, [
      el("div", { class: "who" }, [
        el("button", { type: "button", class: "tablet-toggle", "aria-label": "切换会话侧栏", "aria-expanded": tabletSidebarCollapsed ? "false" : "true", "aria-controls": "tablet-sessions", onClick: function () {
          tabletSidebarCollapsed = !tabletSidebarCollapsed; syncTabletWorkspace(); measureCompose();
        } }, [icon("terminal", 20)]),
        options.back ? el("button", { type: "button", class: "back", "aria-label": options.backLabel || "返回", "data-focus": "back", onClick: options.back }, [icon("chevronLeft", 22)]) : null,
        el("img", { class: "brand", src: document.querySelector('link[rel="icon"]').getAttribute("href"), width: 32, height: 32, alt: "CC Bridge" }),
        el("b", { title: options.title || "CC Bridge", text: options.title || "CC Bridge" })
      ]),
      options.status === false ? null : el("div", { class: "p2-top-actions" }, [p2.trigger(), el("button", { type: "button", class: "connection-status " + (state.offline ? "warn" : "ok"), "aria-label": "查看当前连接", "data-focus": "connection", onClick: openDevice }, [
        el("span", { class: "connection-label", text: state.offline ? "离线" : state.entry === "lan" ? "直连" : "已连接" }), icon("chevronRight", 13)
      ])])
    ]);
  }
  function offlineBanner() {
    return el("div", { class: "offline-banner", role: "status", hidden: !state.offline }, [icon("alert", 16), el("span", { text: "离线 · 显示上次记录" }), el("button", { type: "button", text: "重试连接", "data-focus": "retry", onClick: poll })]);
  }
  function kv(label, value) { return el("div", {}, [el("dt", { text: label }), el("dd", { text: value || "未知" })]); }


  function viewLoading() {
    show(screen([top({ status: false }), el("div", { class: "state-screen", role: "status" }, [symbol("monitor"), el("p", { class: "muted", text: "正在连接电脑…" })])]), "loading");
  }
  function viewNeedScan() {
    viewState("请从电脑扫码打开", "在电脑侧栏「手机连接」扫描二维码。");
  }
  function viewState(title, body, actionLabel, action) {
    closeExit();
    show(screen([top({ status: false }), el("div", { class: "state-screen" }, [
      symbol("monitor"), el("h1", { text: title }), el("p", { class: "muted", text: body }),
      action ? el("button", { type: "button", class: "btn outline", text: actionLabel, onClick: action }) : null
    ])]), "state");
  }
  function viewOffline(err) { viewState("联系不上电脑", C.errorText(err), "重试", boot); }


  // ── 配对 ────────────────────────────────────────────────
  function startConfirm(code) {
    viewLoading();
    api.pairInfo(code).then(
      function (info) {
        viewConfirm(info, code, "");
      },
      viewOffline
    );
  }

  function viewConfirm(info, code, errorMessage) {
    var approve = info.defaultPermission !== "read";
    // 电脑只对拿着有效码的人报主机名；码过期或不对时是空串，别让页面上出现一行空白。
    var computerName = info.computerName || "这台电脑";
    show(screen([top({ status: false }), el("div", { class: "confirm-page" }, [
      el("div", { class: "confirm-intro" }, [symbol("monitor"), el("h1", { text: "连接到这台电脑" }), el("div", { class: "computer" }, [el("b", { title: computerName, text: computerName }), el("small", { text: "CC Bridge" })])]),
      el("div", { class: "permissions" }, [el("h2", { text: "手机访问权限" }), el("span", {}, [icon("check"), "浏览、预览与下载 SSH 账号可访问的文件"]), el("span", {}, [icon("check"), "查看终端画面与会话记录"]), el("span", {}, [icon(approve ? "check" : "lock"), approve ? "输入、按键、审批、管理会话与上传文件" : "只读，不允许写入或管理会话"]), el("p", { class: "security" }, [icon("shield", 16), "密钥留在电脑，可随时撤销访问。"])]),
      el("div", { class: "confirm-actions" }, [errorMessage ? el("p", { class: "msg bad", role: "alert", text: errorMessage }) : null, el("button", { type: "button", class: "btn primary", text: "确认连接", onClick: function (event) { confirmPair(code, event.currentTarget); } })])
    ])]), "confirm");
  }


  function confirmPair(code, button) {
    button.disabled = true;
    button.textContent = "正在连接…";
    api.pair(code).then(
      function (res) {
        saveToken(res.token);
        state.computer = res.computerName || "";
        state.device = res.device;
        state.offline = false;
        // 抹掉地址栏里的配对码：它已经用过，留在历史记录里没有意义。
        window.history.replaceState(null, "", window.location.pathname);
        state.entry = res.entry || "";
        viewApp();
        poll();
      },
      function (err) {
        if (err.code === "expired" || err.code === "invalid") {
          // 码已作废：再试也还是失败，直接说明怎么办。
          viewState("无法配对", C.errorText(err));
          return;
        }
        viewState("没有连上", C.errorText(err), "重试", function () {
          startConfirm(code);
        });
      }
    );
  }

  // ── 已配对 ──────────────────────────────────────────────
  function applyState(data) {
    notificationStateReady = true;
    var previous = currentSession();
    state.computer = data.computerName || state.computer;
    state.device = data.device; state.sessions = data.sessions || []; state.entry = data.entry || state.entry;
    state.lan = state.entry === "tunnel" && Array.isArray(data.lan) ? data.lan : null;
    p2.receive(data.activity);
    if (notificationTarget && ["app", "session", "device"].indexOf(state.view) >= 0) consumeNotification();
    var current = currentSession();
    if (current && awaitingPermission(current)) {
      var id = (current.agent || {}).approvalId || "";
      if (state.approval.approvalId !== id || state.approval.sessionId !== current.id ||
          (!id && state.approval.status === "done" && (!previous || !awaitingPermission(previous) || current.agent.msg !== state.approval.operation))) {
        state.approval = { status: "", action: "", error: "", sessionId: current.id, approvalId: id };
      }
    }
    if (current && previous && previous.connected !== current.connected) {
      if (!current.connected) {
        stopTerminalPoll(); abandonReads(); resetWheelState();
        state.terminal = C.emptyTerminal(); state.history.active = false; state.history.stack = []; state.history.view = C.emptyTerminal();
      } else if (state.view === "session" && state.pane === "screen" && !state.history.active) {
        startTerminalPoll();
      }
    }
  }

  /**
   * 列表第一行：机器名缩成胶囊前缀，对话名当主。
   *
   * 对话名来自终端进程自己上报的 OSC 0/2 标题——和电脑端标签页「公司 ▸ ✳ 对话名」
   * 是同一份数据。没有标题（纯 shell、还没跑 Claude Code）时退回标签名当主标题，
   * 此时不画胶囊：一个「公司」孤零零挂在前面比没有更让人困惑。
   */
  function sessionHeading(session) {
    if (!session.title) return el("b", { text: session.label });
    return el("span", { class: "session-head" }, [
      el("span", { class: "session-tag", text: session.label }), el("b", { text: session.title })
    ]);
  }
  function sessionRow(session) {
    var info = C.sessionState(session);
    // 标签名通常就是机器名（同机多开时才是「公司 2」），再写一遍机器名只剩噪音。
    var machine = session.server && session.label.indexOf(session.server) !== 0 ? el("small", { text: session.server }) : null;
    return el("button", { type: "button", class: "session", "aria-current": session.id === state.sessionId ? "true" : null, "data-focus": "session:" + session.id, onClick: function () { openSession(session.id, false, state.filter === "pending"); } }, [
      el("span", { class: "session-symbol" }, [icon("terminal", 21)]), el("span", { class: "grow" }, [
        sessionHeading(session), machine, session.cwd ? el("code", { text: session.cwd }) : null,
        info.text ? el("span", { class: "state " + info.tone, text: info.text }) : null
      ]), icon("chevronRight", 16)
    ]);
  }
  function visibleSessions() {
    var query = state.search.trim().toLocaleLowerCase();
    return state.sessions.filter(function (session) {
      // 对话名要能搜：用户记得的是「重构导出模块」，不是「公司」。
      var matches = [session.label, session.title || "", session.server, session.cwd || ""].join(" ").toLocaleLowerCase().indexOf(query) >= 0;
      var pending = awaitingPermission(session);
      return matches && (state.filter === "all" || (state.filter === "pending" ? pending : session.connected && session.agent && session.agent.state === "working"));
    });
  }
  function updateSessionList() {
    var host = sessionListHost();
    var list = host && host.querySelector(".session-list");
    if (!list) return;
    var visible = visibleSessions(), fingerprint = JSON.stringify([visible, state.sessionId, !!state.sessions.length]);
    // Replacing a pressed button between pointerdown and click cancels activation.
    if (sessionRowsHost !== list || sessionRowsPrint !== fingerprint) {
      var focused = document.activeElement;
      var focusKey = list.contains(focused) ? focused.getAttribute("data-focus") : "";
      var top = list.scrollTop;
      var rows = visible.map(sessionRow);
      if (!rows.length) rows.push(el("div", { class: "empty" }, [symbol(state.sessions.length ? "search" : "terminal"), el("h2", { text: state.sessions.length ? "没有匹配的会话" : "暂无会话" }), el("p", { text: state.sessions.length ? "换个搜索词或筛选条件试试。" : "在电脑端打开终端会话后，即可在此查看。" })]));
      list.replaceChildren.apply(list, rows); list.scrollTop = top;
      sessionRowsHost = list; sessionRowsPrint = fingerprint;
      if (focusKey) {
        var targets = list.querySelectorAll("[data-focus]");
        for (var j = 0; j < targets.length; j++) if (targets[j].getAttribute("data-focus") === focusKey) targets[j].focus({ preventScroll: true });
      }
    }
    var count = host.querySelector(".session-count");
    count.textContent = (state.computer || "我的电脑") + " · " + state.sessions.length + " 个";
    var create = host.querySelector(".p1-create");
    if (create) create.disabled = state.offline || (state.device || {}).permission !== "approve";
    var filters = host.querySelectorAll(".session-filters button");
    var totals = [state.sessions.length, state.sessions.filter(awaitingPermission).length, state.sessions.filter(function (session) { return session.connected && session.agent && session.agent.state === "working"; }).length];
    for (var i = 0; i < filters.length; i++) {
      filters[i].setAttribute("aria-pressed", filters[i].dataset.filter === state.filter ? "true" : "false");
      filters[i].querySelector("span").textContent = totals[i];
    }
  }
  function handoffCard() {
    if (state.entry !== "tunnel" || !state.lan || !state.lan.length) return null;
    return el("section", { class: "handoff" }, [
      state.handoffError ? el("p", { class: "msg warn", role: "alert", text: state.handoffError }) : null,
      el("div", { class: state.handoffError ? "handoff-actions" : "" }, [
        el("button", { type: "button", class: "btn outline", text: state.handoffPending ? "正在切换…" : state.handoffError ? "重试直连" : "切换为同一网络直连", disabled: state.offline || !!state.handoffPending, "data-focus": "handoff", onClick: startHandoff }),
        state.handoffError ? el("button", { type: "button", class: "btn outline", text: "继续使用外网", onClick: function () { state.handoffError = ""; viewDevice(); } }) : null
      ]),
      !state.handoffError ? el("p", { class: "note", text: "手机与电脑需在同一 Wi-Fi。" }) : null
    ]);
  }


  /** 点「切换」：向外网页面要一张交接票，然后整页跳到局域网地址，由那边凭票发这一侧的令牌。 */
  function startHandoff() {
    if (!state.token || state.offline || state.handoffPending) return;
    var attempt = { token: state.token };
    state.handoffPending = attempt; state.handoffError = "";
    viewDevice();
    function currentAttempt() {
      return state.handoffPending === attempt && state.token === attempt.token && state.view === "device";
    }
    api.handoff().then(
      function (res) {
        if (!currentAttempt()) return;
        // 用跳转而不是替换：电脑有多个网卡时地址可能挑错、页面打不开，「后退」还能回到这一页。
        window.location.assign(C.handoffUrl(res.lanUrl, res.ticket));
      },
      function (err) {
        if (!currentAttempt()) return;
        state.handoffPending = null;
        if (err.status === 401) {
          disconnected();
          return;
        }
        state.handoffError = C.errorText(err);
        paint();
      }
    );
  }

  /** 带着交接票到了局域网入口：凭票领令牌，接着就是正常的会话页。 */
  function startHandoffRedeem(ticket) {
    viewLoading();
    api.lanHandoff(ticket).then(
      function (res) {
        saveToken(res.token);
        state.computer = res.computerName || "";
        state.device = res.device;
        state.entry = res.entry || "lan";
        state.offline = false;
        window.history.replaceState(null, "", window.location.pathname);
        viewApp();
        poll();
      },
      function (err) {
        // 票过期、用过、或设备已被撤销：这一侧没有别的路可走，只能回到外网页面重来。
        // 网络抖动例外：页面本身就是从这个地址加载出来的，重试一次多半就好。
        var transient = err.code === "network" || err.code === "timeout";
        viewState("无法切换到直连", C.errorText(err), transient ? "重试" : undefined, transient
          ? function () {
              startHandoffRedeem(ticket);
            }
          : undefined);
      }
    );
  }

  function sessionListHost() {
    return root.querySelector(".sessions-page") || (tabletSidebar && tabletSidebar.querySelector(".sessions-page"));
  }

  function sessionsPanel() {
    var input = el("input", { type: "search", placeholder: "搜索对话名、服务器或目录", "aria-label": "搜索手机会话", autocomplete: "off", onInput: function (event) { state.search = event.target.value; updateSessionList(); } });
    input.value = state.search;
    var filters = [{ value: "all", label: "全部", aria: "筛选全部会话" }, { value: "pending", label: "待审批", aria: "筛选待审批会话" }, { value: "running", label: "进行中", aria: "筛选进行中会话" }].map(function (item) {
      return el("button", { type: "button", "data-filter": item.value, "data-focus": "filter:" + item.value, "aria-label": item.aria, "aria-pressed": state.filter === item.value ? "true" : "false", onClick: function () { state.filter = item.value; updateSessionList(); } }, [item.label, el("span", { text: "0" })]);
    });
    return el("div", { class: "sessions-page" }, [offlineBanner(), el("div", { class: "section" }, [el("h1", { text: "会话" }), el("small", { class: "session-count" }), el("button", { type: "button", class: "p1-create", "aria-label": "新建终端会话", text: "新建", disabled: state.offline || (state.device || {}).permission !== "approve", onClick: p1.newSession })]), el("label", { class: "search" }, [icon("search", 19), input]), el("div", { class: "session-filters", role: "group", "aria-label": "筛选会话" }, filters), el("div", { class: "session-list", "aria-label": "会话列表", tabindex: 0 })]);
  }

  // Keep the sidebar outside the polled screen: rebuilding it would interrupt search/IME.
  function moveSessionsPanel(parent, panel) {
    var focused = panel.contains(document.activeElement) ? document.activeElement : null;
    parent.replaceChildren(panel);
    // Reparenting a connected input can blur it on Safari during split-view changes.
    if (focused) focused.focus({ preventScroll: true });
  }

  function syncTabletWorkspace() {
    var width = document.documentElement.clientWidth;
    // A landscape phone can be 844px wide. Remember a full tablet viewport so
    // widening a narrow split while the keyboard is open still restores tablet UI.
    tabletWindowKnown = tabletWindowKnown || width >= 768 && Math.max(document.documentElement.clientHeight, window.innerHeight) > 500;
    var tabletLayout = width >= 768 && tabletWindowKnown;
    document.body.classList.toggle("tablet-layout", tabletLayout);
    var wide = tabletLayout && width >= 1024;
    var active = !!state.token && (state.view === "app" || state.view === "session");
    var reading = document.body.classList.contains("mobile-reading");
    var panel = root.querySelector(".sessions-page");
    if (wide && active) {
      if (!tabletSidebar) {
        tabletSidebar = el("aside", { id: "tablet-sessions", class: "tablet-sidebar", "aria-label": "会话导航" });
        document.body.appendChild(tabletSidebar);
      }
      if (panel) {
        moveSessionsPanel(tabletSidebar, panel);
        root.querySelector(".content").appendChild(el("div", { class: "state-screen tablet-welcome" }, [symbol("terminal"), el("h1", { text: "选择一个会话" }), el("p", { text: "从会话列表打开终端、查看记录或处理审批。" })]));
      } else if (!tabletSidebar.firstChild) tabletSidebar.appendChild(sessionsPanel());
    } else if (tabletSidebar) {
      if (active && state.view === "app" && !panel) moveSessionsPanel(root.querySelector(".content"), tabletSidebar.firstChild);
      tabletSidebar.remove(); tabletSidebar = null;
    }
    document.body.classList.toggle("tablet-workspace", wide && active);
    document.body.classList.toggle("tablet-sidebar-collapsed", tabletSidebarCollapsed);
    if (tabletSidebar) tabletSidebar.hidden = tabletSidebarCollapsed || reading;
    var toggle = root.querySelector(".tablet-toggle");
    if (toggle) toggle.setAttribute("aria-expanded", String(!tabletSidebarCollapsed));
    if (tabletSidebar) {
      tabletSidebar.querySelector(".offline-banner").hidden = !state.offline;
      updateSessionList();
    }
  }

  function viewApp() {
    var fingerprint = JSON.stringify([state.offline, state.entry, state.computer, (state.device || {}).permission, state.sessions, notificationNotice]);
    // A poll must not recreate the focused search input or dismiss the phone keyboard.
    if (state.view === "app" && sessionListHost()) {
      if (state.painted === fingerprint) return;
      state.painted = fingerprint;
      var header = root.querySelector(".top");
      var headerFocused = header.contains(document.activeElement);
      header.replaceWith(top());
      if (headerFocused) root.querySelector(".connection-status").focus({ preventScroll: true });
      sessionListHost().querySelector(".offline-banner").hidden = !state.offline;
      updateSessionList(); updateNotificationNotice(); consumeNotification(); return;
    }
    show(screen([top(), sessionsPanel()]), "app", fingerprint);
    updateNotificationNotice();
    updateSessionList();
    rememberRoute(false);
    consumeNotification();
  }
  function updateNotificationNotice() {
    var previous = root.querySelector(".notification-notice"); if (previous) previous.remove();
    if (notificationNotice) root.querySelector(".content").appendChild(el("p", { class: "notice notification-notice", role: "status", text: notificationNotice }));
  }


  // ── 会话页 ──────────────────────────────────────────────
  function currentSession() {
    for (var i = 0; i < state.sessions.length; i++) {
      if (state.sessions[i].id === state.sessionId) return state.sessions[i];
    }
    return null;
  }

  function openSession(id, restoring, pendingEntry) {
    activeOverlay = "";
    if (p1) p1.reset();
    if (p2) p2.close();
    closeExit();
    abandonReads();
    state.commandsOpen = false; state.commandPending = null;
    searchState = freshSearch(); searchRevision++;
    state.history.active = false;
    state.sessionId = id;
    state.scrollOffsets['message-list'] = 0; state.scrollOffsets['approval-detail-list'] = 0; state.scrollOffsets['terminal-frame'] = 0;
    // 只有明确从「待审批」列表进入才直达审批，普通列表与历史路由沿用原来的入口。
    state.pane = pendingEntry && awaitingPermission(currentSession()) ? "approval" : "screen"; state.unread = false;
    state.transcript = freshTranscript();
    state.terminal = C.emptyTerminal();
    terminalTabNavigation = false;
    resetWheelState();
    // 审批卡的状态属于上一个会话：换会话时清掉，别把「已允许」带到另一个终端上。
    state.approval = { status: "", action: "", error: "" };
    // 每个会话保留独立输入对象，连同在途状态与幂等号一起恢复，避免回来后重复发送。
    state.input = state.drafts[id] || (state.drafts[id] = freshInput());
    // 上一次按键的错误与「面板展开与否」也属于上一个会话：错误留着会被误读成
    // 这个会话的问题；展开状态留着则会让人一进来就少一截画面。
    clearTimeout(state.keys.errorTimer);
    state.keys = { open: false, error: "", errorTimer: 0 };
    rememberRoute(!restoring, "session");
    viewSession();
    startTerminalPoll();
  }

  function closeSession() {
    activeOverlay = "";
    if (p1) p1.reset();
    abandonReads(); state.commandsOpen = false; state.commandPending = null;
    stopTerminalPoll();
    searchState = freshSearch(); searchRevision++;
    state.sessionId = "";
    state.terminal = C.emptyTerminal();
    // 上一个会话留下的「刚滑过 / 刚变过」不带走：否则下一个会话开屏先按跟手档空转几拍。
    resetWheelState();
    // 历史是这台会话的画面，换了会话不能留着（否则「看历史」会先闪一下上一个会话的屏）。
    state.history.active = false;
    state.history.stack = [];
    state.history.view = C.emptyTerminal();
    state.history.n = 0;
    state.input = freshInput();
    clearTimeout(state.keys.errorTimer);
    state.keys = { open: false, error: "", errorTimer: 0 };
    viewApp();
  }

  /** 一轮：用户的发言在右，Claude Code 的回答回在左下。 */
  function turnNode(turn) {
    return el("div", { class: "turn", "data-turn": String(state.transcript.turns.indexOf(turn)) }, [
      el("button", { type: "button", class: "record-copy", "aria-label": "复制这条记录", onClick: function (event) { copyOperation([turn.prompt, turn.reply].filter(Boolean).join("\n\n"), event.currentTarget); } }, [icon("copy", 14), el("span", { text: "复制" })]),
      el("div", { class: "bubble", text: turn.prompt || "（图片消息）" }),
      turn.images
        ? el("p", { class: "note", text: "这条消息里有 " + turn.images + " 张图片，图片内容不在这里显示。" })
        : null,
      turn.reply
        ? el("div", { class: "reply" }, [el("b", { text: "Claude Code" }), el("p", { text: turn.reply })])
        : el("p", { class: "note", text: "这一轮还没有文字回复。" }),
      turn.clipped
        ? el("p", { class: "note", text: "内容较长，这里只显示开头一部分；完整记录请在电脑上查看。" })
        : null,
      turn.at ? el("p", { class: "note", text: "提问于 " + C.relativeTime(Date.parse(turn.at), Date.now()) }) : null
    ]);
  }

  /** 记录下面的状态卡：它在等人，还是在干活。空闲、没上报时不出卡。 */
  function statusCard(session) {
    var info = C.sessionState(session);
    if (info.tone !== "warn" && info.tone !== "bad" && info.tone !== "ok") return null;
    var agent = session.agent || {};
    var note = "";
    if (agent.state === "blocked") {
      note = agent.kind === "permission"
        ? "在电脑上处理之前它不会继续。"
        : agent.kind === "question" ? "返回画面，用按键板选择并确认。" : "请核对终端画面后继续处理。";
    } else if (agent.state === "working") {
      note = "Claude Code 正在执行，有新的文字回复会接在下面。";
    }
    return el("div", { class: "status " + info.tone, role: "status" }, [
      el("b", { text: info.text }),
      agent.msg && agent.state !== "working" ? el("p", { text: agent.msg }) : null,
      note ? el("p", { class: "small", text: note }) : null
    ]);
  }

  /** 这个会话是不是在等权限确认——手机上只有这一种能在电脑上代为处理。 */
  function awaitingPermission(session) {
    var agent = session.agent || {};
    return !!session.connected && agent.state === "blocked" && agent.kind === "permission";
  }

  /** 手机点「允许 / 拒绝」：电脑端核对实时状态后才写键，最多等 3 秒。 */
  function submitApproval(action) {
    var session = currentSession();
    if (!session || writeReason(false) || !awaitingPermission(session) || state.approval.status === "submitting" || state.approval.status === "done") return;
    var id = session.id, epoch = state.sessionEpoch, approvalId = (session.agent || {}).approvalId || "";
    var operation = (session.agent || {}).msg || "";
    var attempt = { status: "submitting", action: action, error: "", operation: operation, sessionId: id, approvalId: approvalId };
    state.approval = attempt; paint();
    sessionQueue(id).run(function () {
      if (!liveRequest(id, epoch) || state.approval !== attempt || writeReason(false) || !awaitingPermission(currentSession()) || ((currentSession().agent || {}).approvalId || "") !== approvalId) {
        var error = new Error("审批已变化"); error.code = "stale-approval"; throw error;
      }
      return api.approve(id, action, approvalId);
    }).then(function () {
      if (!liveRequest(id, epoch) || state.approval !== attempt) return;
      attempt.status = "done"; paint(); poll();
    }, function (err) {
      if (!liveRequest(id, epoch) || state.approval !== attempt) return;
      if (err.status === 401) { disconnected(); return; }
      attempt.status = "error"; attempt.error = C.errorText(err); paint();
    });
  }

  function copyOperation(value, button) {
    var feedback = button.querySelector("span");
    function result(text) {
      if (feedback) feedback.textContent = text;
      var notice = document.getElementById("copy-feedback");
      if (!notice) { notice = el("div", { id: "copy-feedback", class: "copy-feedback", role: "status" }); document.body.appendChild(notice); }
      notice.textContent = text; notice.hidden = false;
      clearTimeout(notice.__timer);
      notice.__timer = setTimeout(function () { notice.hidden = true; }, 2400);
    }
    if (!navigator.clipboard || !navigator.clipboard.writeText) { result("请长按文字选择复制"); return; }
    navigator.clipboard.writeText(value).then(function () { result("已复制"); }, function () { result("请长按文字选择复制"); });
  }
  function approvalCard(session) {
    var approval = state.approval;
    var done = approval.status === "done";
    var canApprove = (state.device || {}).permission === "approve";
    var disabled = !!writeReason(false) || approval.status === "submitting" || !awaitingPermission(session);
    var operation = (done ? approval.operation : (session.agent || {}).msg) || "Claude Code 请求确认下一步操作，请核对电脑终端。";
    var details = el("ul", { class: "approval-detail-list", "aria-label": "审批详情列表", tabindex: 0 }, [
      el("li", { class: "operation" }, [el("pre", { text: operation }), el("button", { type: "button", "aria-label": "复制操作内容", "data-focus": "copy", onClick: function (event) { copyOperation(operation, event.currentTarget); } }, [icon("copy", 14), el("span", { "aria-live": "polite", text: "复制" })])]),
      el("li", {}, [el("dl", { class: "approval-scope" }, [kv("执行位置", session.server), kv("工作目录", session.cwd || "未上报"), kv("操作方式", "确认电脑当前高亮选项")])]),
      approval.status === "error" ? el("li", { class: "msg bad", role: "alert", text: approval.error }) : null
    ]);
    return el("section", { class: "approval", "aria-labelledby": "approval-title" }, [
      el("h2", { id: "approval-title", class: done ? "good" : "warn", tabindex: -1, "data-focus": "approval-title" }, [icon(done ? "check" : "shield", 20), done ? approval.action === "deny" ? "已拒绝本次操作" : "已确认当前选项" : "操作确认"]),
      details,
      done ? el("p", { class: "approval-result", role: "status", text: "已同步到电脑。" }) : el("div", { class: "approval-footer" }, [
        !canApprove ? el("p", { class: "msg warn", text: "只读设备，请在电脑上审批。" }) : state.offline ? el("p", { class: "msg warn", text: "离线，重连后可审批。" }) : null,
        el("div", { class: "approval-actions" }, [el("button", { type: "button", class: "btn outline", text: "拒绝", disabled: disabled, "data-focus": "deny", onClick: function () { submitApproval("deny"); } }), el("button", { type: "button", class: "btn primary", text: approval.status === "submitting" ? "提交中…" : "确认当前选项", disabled: disabled, "data-focus": "allow", onClick: function () { submitApproval("allow"); } })])
      ])
    ]);
  }


  function missingText(reason) {
    if (reason === "ambiguous") return "无法确认记录属于哪个终端。请在“画面”查看当前任务；不会用其他终端的最近记录替代。";
    if (reason === "no-cwd") {
      return "还不知道这个终端的工作目录，暂时读不到会话记录；稍后会自动重试。";
    }
    if (reason === "denied") {
      // 这台机器上 Claude Code 以另一个账号运行、记录目录 700。重试不会好，所以不给
      // 「稍后自动重试」这种承诺——那会让人一直等一个永远不会到的结果。
      return "这台电脑上的 Claude Code 用另一个账号运行，会话记录所在的目录不允许读取。要看记录请回到电脑上。";
    }
    return "这个目录下还没有 Claude Code 的会话记录。在电脑上的这个终端里运行 Claude Code 后，记录会出现在这里。";
  }

  // ── 终端画面 ──────────────────────────────────────────────
  // 方案 §三「乙 屏幕镜像」：电脑端的 xterm 已经把 ANSI 解析成「每格字符 + 颜色 + 属性」，
  // 这里照着画。手机上不跑 xterm——它要 300KB，而整站 CSP 只放行内联脚本，
  // 硬塞进去首屏会多等两三秒（隧道下单请求本来就要 0.5–1.2 秒）。

  /** 属性位，与电脑端 `lib/terminalFrame.ts` 的 `FLAG_*` 一一对应。 */
  var TERM_BOLD = 1, TERM_DIM = 2, TERM_ITALIC = 4, TERM_UNDERLINE = 8, TERM_INVERSE = 16;

  /** 一个 span 的节点。颜色 `-1` 用主题默认；反色要真把前景背景换过来。 */
  function termSpan(span, term) {
    var fg = span[2] === -1 ? term.defaultFg : span[2];
    var bg = span[3] === -1 ? term.defaultBg : span[3];
    var flags = span[4] || 0;
    if (flags & TERM_INVERSE) { var swap = fg; fg = bg; bg = swap; }
    var node = el("span", { text: span[1] });
    if (fg) node.style.color = fg;
    // 只有真有底色（或反色）才涂：否则每一行都铺一层，画面会变成斑马条。
    if (span[3] !== -1 || (flags & TERM_INVERSE)) node.style.backgroundColor = bg;
    if (flags & TERM_BOLD) node.style.fontWeight = "700";
    if (flags & TERM_DIM) node.style.opacity = "0.65";
    if (flags & TERM_ITALIC) node.style.fontStyle = "italic";
    if (flags & TERM_UNDERLINE) node.style.textDecoration = "underline";
    return node;
  }

  /** 一行的 DOM。`y` 决定光标画不画在这一行。 */
  function termLine(spans, term, y) {
    var row = el("div", { class: "term-line" }, spans.map(function (span) { return termSpan(span, term); }));
    if (term.cursor && term.cursor.visible && term.cursor.y === y) {
      var caret = el("i", { class: "term-caret", "aria-hidden": "true" });
      caret.style.left = term.cursor.x + "ch";
      row.appendChild(caret);
    }
    return row;
  }

  /**
   * 终端画面。等宽字体下一列就是一个 `ch`，所以光标按 `cursor.x` 直接定位。
   *
   * 每次**新建**容器，不复用旧节点：外层重建（切页、指纹变化）时，复用的节点会被
   * `appendChild` 先挪进新树，而 `show()` 若因指纹相同提前返回，新树不会被挂上去——
   * 节点就跟着悬在半空，页面上什么都不剩。
   * 节点身份只在**帧更新**里要求不变，而那条路走 `repaintTerminal`，不经过这里。
   *
   * 行都挂在里面那层 `.term-shift` 上：预测滚动平移的是它。外层是裁剪盒、也是本地
   * 滚动的位置（`scrollTop`），平移它会把手指正在滚的那个盒子一起动掉。
   */
  function terminalFrame(term, label) {
    var frame = el("div", { class: "terminal-frame", tabindex: 0, "data-focus": "terminal-frame", role: "region", "aria-label": label || "终端当前画面" });
    if (!label && !writeReason(false)) {
      frame.setAttribute("aria-describedby", "terminal-keyboard-hint");
      frame.setAttribute("aria-keyshortcuts", "Control+M");
    }
    // 底色与默认前景跟电脑端的终端主题走：主题是浅色的人不该看到一块黑底。
    if (term.defaultBg) frame.style.backgroundColor = term.defaultBg;
    if (term.defaultFg) frame.style.color = term.defaultFg;
    if (!term.rows) {
      frame.appendChild(el("p", { class: "muted", role: "status", text: state.offline ? "离线，画面暂停。" : "正在获取画面…" }));
      return frame;
    }
    var shift = el("div", { class: "term-shift" });
    for (var y = 0; y < term.rows; y++) shift.appendChild(termLine(term.lines[y] || [], term, y));
    frame.appendChild(shift);
    // 预测了多少行。跟着节点走而不是放进 `state`：容器一换它就该归零，
    // 挂在节点上天然满足，也不会出现「新画面顶着旧位移」。
    frame.__lead = 0;
    return frame;
  }

  /** 一行的像素高度。平移必须按真实行高算，估错会一行一行地累积成半屏误差。 */
  function rowHeight(frame) {
    var row = frame.querySelector(".term-line");
    var h = row ? row.getBoundingClientRect().height : 0;
    if (h < 2 && frame.clientHeight && state.terminal.rows) {
      h = frame.clientHeight / state.terminal.rows;
    }
    return h > 2 ? h : 16;
  }

  /**
   * 把「预测的位移」画上去。
   *
   * - `rows > 0`：内容整体上移（手指上滑 = 往前滚），底部让出 `rows` 行空白——
   *   那些内容还没从远端回来，这是本地预测必须付的代价。
   * - `instant`：不带动画。**画好新一屏之后要把位移归零**，那时新内容已经包含了
   *   这一滚的结果，带过渡就会先闪一下再滑回来。
   */
  function shiftBy(frame, rows, instant) {
    var shift = frame.firstElementChild;
    if (!shift || shift.className !== "term-shift") return;
    frame.__lead = rows;
    shift.style.transition = instant ? "none" : "";
    shift.style.transform = rows ? "translateY(" + (-rows * rowHeight(frame)).toFixed(1) + "px)" : "";
    if (instant) {
      // 读一次布局，逼 `transition:none` 在这一帧就生效，再把过渡还回去。
      void shift.offsetHeight;
      shift.style.transition = "";
    }
  }

  /**
   * 新一屏到货 / 这一滚被远端丢弃：把预测的位移收回来。
   *
   * `animate` 为真时缓动回去（远端没滚，画面上是真的没动，直接弹回会像闪了一下）；
   * 为假时瞬间归零（新内容已经含了位移，瞬间归零在视觉上是**无缝**的）。
   */
  function settleLead(animate) {
    var frame = root.querySelector(".terminal-frame");
    if (!frame || !frame.__lead) return;
    shiftBy(frame, 0, !animate);
  }

  /**
   * 只换变了的行。`term.dirty` 由 `core.js::applyFrame` 写入（`null` = 整屏）。
   *
   * 光标那一行要单独照顾：它在 `dirty` 之外也会动（一闪一闪不一定是内容变了），
   * 所以「该有 caret 却没有」「不该有却有」两种情况都要处理。
   */
  function replaceTerminalFrame(frame, term) {
    var focused = document.activeElement === frame;
    var next = terminalFrame(term);
    frame.replaceWith(next);
    if (focused) next.focus({ preventScroll: true });
  }

  function repaintTerminal(frame, term) {
    if (contentSelection()) { selectionDeferred = true; return; }
    var shift = frame.firstElementChild;
    // 行数对不上（首帧 / 尺寸变化）、或里面那层不是平移层：只能整块换掉
    // （`terminalFrame` 新建容器，必须把旧的替换掉，否则画好的新节点根本不在页面上）。
    if (
      !term.rows ||
      !shift ||
      shift.className !== "term-shift" ||
      shift.childElementCount !== term.rows
    ) {
      replaceTerminalFrame(frame, term);
      return;
    }
    frame.style.backgroundColor = term.defaultBg || "";
    frame.style.color = term.defaultFg || "";
    var dirty = term.dirty;
    var set = null;
    if (dirty) {
      set = {};
      for (var i = 0; i < dirty.length; i++) set[dirty[i]] = 1;
    }
    var keepTop = frame.scrollTop, keepLeft = frame.scrollLeft;
    for (var y = 0; y < term.rows; y++) {
      var row = shift.children[y];
      if (!row || !row.classList.contains("term-line")) {
        replaceTerminalFrame(frame, term);
        return;
      }
      var wantsCaret = !!(term.cursor && term.cursor.visible && term.cursor.y === y);
      var caret = row.querySelector(".term-caret");
      if (!set || set[y]) {
        row.replaceChildren.apply(row, (term.lines[y] || []).map(function (span) { return termSpan(span, term); }));
        if (wantsCaret) {
          var fresh = el("i", { class: "term-caret", "aria-hidden": "true" });
          fresh.style.left = term.cursor.x + "ch";
          row.appendChild(fresh);
        }
      } else if (wantsCaret && !caret) {
        var added = el("i", { class: "term-caret", "aria-hidden": "true" });
        added.style.left = term.cursor.x + "ch";
        row.appendChild(added);
      } else if (!wantsCaret && caret) {
        caret.remove();
      } else if (wantsCaret) {
        caret.style.left = term.cursor.x + "ch";
      }
    }
    frame.scrollTop = keepTop; frame.scrollLeft = keepLeft;
  }

  /** 画面页底部的翻页条（设置里选「工具条」时才有）。 */
  function termBar() {
    return el("div", { class: "term-bar" }, [
      el("button", { type: "button", "aria-label": "向远端画面上翻", onClick: function () { nudgeWheel(screenFrame(), -1, 3); } }, ["↑ 上翻"]),
      el("button", { type: "button", "aria-label": "向远端画面下翻", onClick: function () { nudgeWheel(screenFrame(), 1, 3); } }, ["↓ 下翻"])
    ]);
  }

  /** 眼下那个画面容器；不在画面页时是 `null`。 */
  function screenFrame() {
    return root.querySelector(".terminal-frame");
  }

  /**
   * 画面页底部那行说明。两种翻页方式的手感不一样，不能共用一句话：
   * 手势要告诉人「滑哪里」，工具条要提醒「它会同时移动电脑上的画面」。
   */
  function screenNote() {
    if (state.panMode === "bar") {
      return "上下翻发给远端应用，会同时移动电脑上的画面 · 要读对话请切「记录」";
    }
    return "上下滑动翻远端画面（需程序支持滚轮）· 要读对话请切「记录」";
  }

  /** 「画面」这一页。 */
  function viewScreen() {
    if (state.history.active) return viewHistory();
    return el("div", { class: "record-panel live-panel" }, [
      el("div", { class: "terminal-top" }, [
        el("code", { text: (currentSession() || {}).cwd || "当前终端" }),
        el("button", { type: "button", class: "history-open", "aria-label": "看历史画面", onClick: openHistory }, ["看历史"]),
        el("span", { class: "terminal-live", role: "status", text: state.terminal.error || (!currentSession().connected ? "已断开" : state.offline ? "离线" : "实时") })
      ]),
      terminalFrame(state.terminal), state.panMode === "bar" ? termBar() : null,
      el("p", { class: "screen-note terminal-pan-note", text: screenNote() }),
      el("p", { class: "screen-note terminal-keyboard-hint", id: "terminal-keyboard-hint", role: "status", text: terminalKeyboardHint() })
    ]);
  }

  // ── 「看历史」 ────────────────────────────────────────────
  // Claude Code 每次重绘都发 `CSI 3J` 把已保存的行擦掉，xterm 的 scrollback 因此是空的
  // （往上滚过去全白，见 docs §八）。电脑端在写进 xterm **之前**抢下那一屏推过来
  // （`desktop/src/lib/terminalScreenHistory.ts`），这里只管一屏一屏地翻。
  //
  // 三条口径：
  // ① **不是完整对话**。只有电脑上出现过的画面，不含工具调用的细节——要看完整记录请切「记录」。
  // ② **「更晚」走本地缓存**。往回走不再请求：隧道一次往返 0.5–1.2 秒，连点会一顿一顿。
  // ③ **一屏一屏给**。每屏约 10 KB，一次预取三屏只会让用户更晚看到第一屏。

  /** 「更晚」方向的缓存上限。超过就丢最旧的（宁可重新请求，也别把内存吃着走）。 */
  var HISTORY_STACK_MAX = 20;
  /** 每次请求 +1：先发的慢响应回来时不能覆盖后发的（用户连点「更早」再「回到最新」）。 */
  var historySeq = 0;

  /** 把一屏历史套进与画面同构的视图对象，好复用 `terminalFrame` 的渲染。 */
  function historyView(snap) {
    var view = C.emptyTerminal();
    var changed = [];
    for (var i = 0; i < snap.rows; i++) changed.push(i);
    C.applyFrame(view, {
      seq: snap.n,
      full: true,
      cols: snap.cols,
      rows: snap.rows,
      changed: changed,
      lines: snap.lines,
      defaultFg: snap.defaultFg,
      defaultBg: snap.defaultBg,
      // 历史屏不画光标：读的是「那一刻的画面」，不是「那一刻的焦点」。
      cursor: { x: 0, y: 0, visible: false }
    });
    return view;
  }

  /** 打开历史：先拿最新的一屏，再让用户往上翻。 */
  function openHistory() {
    if (state.view !== "session" || state.pane !== "screen") return;
    var h = state.history;
    h.active = true;
    h.view = C.emptyTerminal();
    h.n = 0;
    h.stack = [];
    h.more = false;
    h.error = "";
    h.empty = false;
    rememberRoute(true);
    // 画面页的 2 秒轮询在这里看不到，停掉省流量；回画面时补一帧。
    stopTerminalPoll();
    paint();
    loadHistory(null);
  }

  function closeHistory() {
    var h = state.history;
    h.active = false;
    h.stack = [];
    rememberRoute(false);
    startTerminalPoll();
    loadTerminal();
    paint();
  }

  /**
   * 拉一屏。`before` 为空 = 最新一屏（进入历史 / 回到最新）；
   * 有值 = 那一屏之前的一屏（更早）。
   */
  function loadHistory(before) {
    var id = state.sessionId, epoch = state.sessionEpoch;
    var h = state.history;
    if (!id || !h.active) return Promise.resolve();
    // 不拦 `h.loading`：「回到最新」要能穿过正在跑的「更早」。过期响应靠 seq 丢掉。
    var seq = ++historySeq;
    h.loading = true;
    h.error = "";
    return api.history(id, before).then(
      function (res) {
        if (seq !== historySeq) return;
        if (!liveRequest(id, epoch) || !h.active) return;
        h.loading = false;
        var snap = (res.snaps || [])[0];
        // 入栈要用**更新前**的 more：存的是「当前这一屏还有没有更早的」。
        var prevMore = h.more;
        h.more = !!res.more;
        if (!snap) {
          // 没有更旧的了（或这个会话还没攒够）。保留手里这一屏，只把按钮置灰。
          if (!h.n) h.empty = true;
          paint();
          return;
        }
        if (before && h.n) {
          h.stack.push({ n: h.n, more: prevMore, view: h.view });
          if (h.stack.length > HISTORY_STACK_MAX) h.stack.shift();
        } else {
          // 拉的是最新一屏：手里的缓存全部作废，否则「更晚」会走回旧内容。
          h.stack = [];
        }
        h.view = historyView(snap);
        h.n = snap.n;
        h.empty = false;
        paint();
      },
      function (err) {
        if (seq !== historySeq) return;
        if (!liveRequest(id, epoch) || !h.active) return;
        h.loading = false;
        if (err.status === 401) { disconnected(); return; }
        // 404 = 这个会话还没有历史，不是故障（刚打开、远端还没重绘过）。
        if (err.code === "history-unavailable") { h.empty = true; paint(); return; }
        h.error = C.errorText(err);
        paint();
      }
    );
  }

  function historyOlder() {
    var h = state.history;
    if (!h.n || !h.more || h.loading) return;
    loadHistory(h.n);
  }

  function historyNewer() {
    var h = state.history;
    var prev = h.stack.pop();
    if (!prev) return;
    h.n = prev.n;
    h.view = prev.view;
    h.more = prev.more;
    h.empty = false;
    h.error = "";
    paint();
  }

  function historyLatest() {
    var h = state.history;
    if (!h.stack.length) return;
    h.stack = [];
    loadHistory(null);
  }

  /** 历史浏览页：一屏一屏往上翻，翻到头再「回到最新」。 */
  function viewHistory() {
    var h = state.history;
    var rows = [];
    rows.push(el("div", { class: "history-bar" }, [
      el("button", { type: "button", class: "history-back", "aria-label": "返回实时画面", "data-focus": "history-back", onClick: closeHistory }, [icon("chevronLeft", 18), "返回实时"]),
      el("b", { text: "历史画面" }),
      el("button", { type: "button", class: "history-latest", "aria-label": "查看最新历史画面", disabled: !h.stack.length, onClick: historyLatest }, ["最新历史"])
    ]));
    if (h.error) rows.push(el("p", { class: "msg bad", role: "status", text: h.error }));
    if (h.empty) rows.push(el("p", { class: "muted", role: "status", text: "还没有可回翻的历史。电脑上的程序重绘一屏之后就会出现。" }));
    rows.push(terminalFrame(h.view, "终端历史画面"));
    rows.push(el("div", { class: "history-nav" }, [
      el("button", { type: "button", "aria-label": "更早的一屏", disabled: !h.n || !h.more || h.loading, onClick: historyOlder }, [h.loading ? "读取中…" : "↑ 更早"]),
      el("button", { type: "button", "aria-label": "更晚的一屏", disabled: !h.stack.length, onClick: historyNewer }, ["↓ 更晚"])
    ]));

    return el("div", { class: "record-panel" }, rows);
  }

  // ── 远端翻页 ─────────────────────────────────────────────
  /**
   * 攒着还没发出去的格数，**带符号**：正 = 下翻，负 = 上翻。
   *
   * 用带符号的总数而不是「方向 + 格数」，是因为一次手势里用户会来回改主意：
   * 攒 5 格往下、再拨 2 格往上，正确的答案是往下 3 格，而不是「按方向拆成两批」。
   * 合并交给「同一时刻只有一条在途」去做，不需要定时器——定时器等于把每一次上滑
   * 都凭空往后推 120 毫秒。
   */
  var pendingWheel = { steps: 0 };

  /** 攒着的格数上限。再多就是「手指早停了、画面还在追」的拖尾，宁可丢掉也不拖。 */
  var WHEEL_PENDING_MAX = 24;

  /**
   * 换会话 / 关会话：滚轮相关的临时状态一律清掉。
   *
   * 在途的那条请求不取消（让它自己超时），但它的结果已经不该由这个页面处理了——
   * `settleWheel` 按会话 id 复核。`wheelInFlight` 必须在这里放掉，否则新会话永远发不出滚轮。
   */
  function resetWheelState() {
    state.lastWheelAt = 0;
    state.lastFrameAt = 0;
    state.quietPolls = 0;
    state.wheelInFlight = false;
    state.touching = false;
    pendingWheel.steps = 0;
  }

  function flushWheel() {
    // 🔴 同一时刻只放一条。经隧道每条请求 0.9–3.1 秒，并发几条会让**每一条**都排在
    // 后面：远端收到的滚动成了一串迟到的跳变，手指停下之后画面还在动。
    if (state.wheelInFlight || writeReason(false)) return;
    var total = pendingWheel.steps;
    if (!total) return;
    var dir = total > 0 ? 1 : -1;
    var steps = Math.min(Math.abs(total), WHEEL_MAX_STEPS);
    pendingWheel.steps = total - dir * steps;
    var id = state.sessionId;
    if (!id) return;
    // 手机端先把「刚滑过」记下来：轮询据此切到「跟手档」。
    state.lastWheelAt = Date.now();
    state.wheelInFlight = true;
    var epoch = state.sessionEpoch, request = ++state.frameRequest;
    api.wheel(id, dir, steps, state.terminal.seq, state.terminal.epoch).then(
      function (res) { settleWheel(res, id, epoch, request); },
      // 失败就算了：滚轮可丢，画面不动比弹一句「翻页失败」更容易理解。
      function () { settleWheel(null, id, epoch, request); }
    );
  }

  /**
   * 一条滚轮请求收尾。
   *
   * **它的响应就是这一滚结算后的画面**（服务端等到有新帧才回），所以不必再单独拉一次
   * `/terminal`——那正好是隧道上最贵的一条往返。`res` 为空 = 请求失败或超时。
   */
  function settleWheel(res, id, epoch, request) {
    // 🔴 隧道往返 0.9–3.1 秒，切会话不会取消在途 wheel（让它自己超时）。
    // 旧会话的迟到响应必须整个丢掉：它若清掉**新会话**的在途标志，在途期间攒下的
    // 待发格数就会被 flushWheel 并发发出去，远端收到一串迟到的跳变。
    if (!liveRequest(id, epoch)) return;
    state.wheelInFlight = false;
    if (state.token && state.sessionId === id && res) {
      if (C.applyFrame(state.terminal, res, request)) {
        state.terminal.error = "";
        state.lastFrameAt = Date.now();
        state.quietPolls = 0;
        paintTerminal();
        // 新内容已经含了这一滚的结果：位移瞬间归零，视觉上是无缝的。
        settleLead(false);
      } else {
        // 「没变化」= 远端把这一滚丢了（普通屏、没开鼠标追踪），或者还没画上来。
        // 缓动收回去：画面上是真的没动，直接弹回会像闪了一下。
        state.quietPolls++;
        settleLead(true);
      }
    } else {
      settleLead(true);
    }
    // 在途期间手指又滑了几格：立刻接着发。
    if (state.terminal.needsFull) scheduleTerminalBeat(0);
    if (pendingWheel.steps) flushWheel();
  }

  /** 手指滑出一格：累进待发格数，没有在途就当场发。 */
  function queueWheel(dir, steps) {
    var next = pendingWheel.steps + dir * (steps || 1);
    pendingWheel.steps = Math.max(-WHEEL_PENDING_MAX, Math.min(WHEEL_PENDING_MAX, next));
    if (!state.wheelInFlight) flushWheel();
  }

  /**
   * 「要翻这么多格」：**先把画面推上去，再排队发请求**。
   *
   * 手势和工具条共用这一条——两边的手感不该有差别。领先量卡在 ±`LEAD_MAX`：
   * 多出来的格数照常攒着、等结果回来接着发，画面不再往上顶（否则边缘会露出一大片
   * 还没从远端回来的空白）。
   */
  function nudgeWheel(frame, dir, steps) {
    if (writeReason(false)) return;
    if (frame) {
      var want = frame.__lead;
      // 换方向：那不是「接着往前推」，是「回到确认过的那一屏」。
      if (want && (want > 0) !== (dir > 0)) want = 0;
      want += dir * Math.min(steps || 1, LEAD_MAX);
      if (Math.abs(want) > LEAD_MAX) want = dir * LEAD_MAX;
      if (want !== frame.__lead) shiftBy(frame, want, false);
    }
    queueWheel(dir, steps);
  }

  /**
   * 竖滑 → 远端滚轮。
   *
   * 三条边界：
   * - **只认单指竖滑**。多指（缩放）与横滑（看长行）直接放行给浏览器，不抢。
   * - **本地能滚就先滚本地**：画面比屏幕高时（字号调大、横排场景），先把手里这段滚完，
   *   滚到边才把剩下的位移交给远端——否则用户会觉得画面自己跳了。
   * - **接管后自己滚**：判定成竖滑就 `preventDefault` 并手动改 `scrollTop`，不用浏览器
   *   的惯性。惯性会和「到边后转发」抢同一个位移，表现出来就是滚过头或卡一下。
   */
  function attachTerminalSwipe(container) {
    var st = null;

    function frameOf(target) {
      return target && target.closest ? target.closest(".terminal-frame") : null;
    }

    function onStart(event) {
      st = null;
      if (state.view !== "session" || state.pane !== "screen") return;
      if (event.touches.length !== 1) return;
      var frame = frameOf(event.target);
      if (!frame) return;
      state.touching = true;
      if (p1 && p1.reading()) return;
      var t = event.touches[0];
      if (state.history.active) { st = { x: t.clientX, y: t.clientY, axis: "", frame: frame, history: true, flipped: false }; return; }
      if (writeReason(false)) return;
      if (state.panMode !== "swipe") return;
      st = { x: t.clientX, y: t.clientY, lastY: t.clientY, axis: "", frame: frame };
    }

    function onMove(event) {
      if (contentSelection()) { st = null; return; }
      if (!st || event.touches.length !== 1) return;
      var t = event.touches[0];
      if (!st.axis) {
        var dx = t.clientX - st.x;
        var dy = t.clientY - st.y;
        if (Math.abs(dx) < SWIPE_SLOP && Math.abs(dy) < SWIPE_SLOP) return;
        // 横滑占优就整个放弃这一下：那时用户想看的是长行右边，不该被翻页拦走。
        if (!(Math.abs(dy) > Math.abs(dx) * SWIPE_RATIO)) {
          st = null;
          return;
        }
        st.axis = "y";
        st.lastY = t.clientY;
        event.preventDefault();
        if (!st.history) return;
      }
      if (st.history) {
        event.preventDefault();
        if (!st.flipped && Math.abs(t.clientY - st.y) >= SWIPE_STEP) {
          st.flipped = true;
          if (t.clientY > st.y) historyOlder(); else historyNewer();
        }
        return;
      }
      var delta = t.clientY - st.lastY;
      if (!delta) return;
      event.preventDefault();
      // **现取**画面节点：外层重建（切页、状态轮询、审批卡变化）会把它换成新节点，
      // 手势开始时记住的那个 `st.frame` 就成了一棵离树的旧树——`scrollTop` 与
      // `scrollHeight` 读到的全是 0，「本地还能不能滚」判错，手感就是滑到一半卡住。
      var frame = container.querySelector(".terminal-frame") || st.frame;
      var canScroll = frame.scrollHeight > frame.clientHeight + 1;
      var atTop = frame.scrollTop <= 0;
      var atBottom = frame.scrollTop + frame.clientHeight >= frame.scrollHeight - 1;
      var intent = C.swipeIntent(t.clientY > st.y, atTop, atBottom, canScroll);
      if (!intent) {
        // 本地这一段：手指下滑则内容跟着下滑（scrollTop 减小）。
        frame.scrollTop -= delta;
        st.lastY = t.clientY;
        return;
      }
      while (Math.abs(delta) >= SWIPE_STEP) {
        // 先把画面推上去，再排队发请求：手指到画面 0 毫秒，网络在后面追。
        // `intent` 正负就是内容要移动的方向（`1` 下翻 = 内容上移）。
        nudgeWheel(frame, intent, 1);
        st.lastY += delta > 0 ? SWIPE_STEP : -SWIPE_STEP;
        delta = t.clientY - st.lastY;
      }
    }

    function onEnd() {
      st = null;
      state.touching = false;
    }

    container.addEventListener("touchstart", onStart, { passive: true });
    container.addEventListener("touchmove", onMove, { passive: false });
    container.addEventListener("touchend", onEnd, { passive: true });
    container.addEventListener("touchcancel", onEnd, { passive: true });
  }

  /** 拉这一屏的下一帧。停在其他页上、或页面不可见时不发请求。 */
  function loadTerminal() {
    var id = state.sessionId, epoch = state.sessionEpoch;
    if (!id || state.view !== "session" || state.pane !== "screen" || state.history.active || !currentSession() || !currentSession().connected || document.visibilityState === "hidden") return Promise.resolve();
    if (state.readBusy.terminal) return state.readBusy.terminal;
    state.lastTerminalRequestAt = Date.now();
    var request = ++state.frameRequest, full = state.terminal.needsFull;
    var job = api.terminal(id, full ? 0 : state.terminal.seq, full ? "" : state.terminal.epoch).then(function (res) {
      if (!liveRequest(id, epoch)) return;
      if (!C.applyFrame(state.terminal, res, request)) {
        if (res && !state.terminal.needsFull && (res.epoch || "") === state.terminal.epoch &&
            request >= state.terminal.lastRequest && res.seq >= state.terminal.seq &&
            (res.unchanged || res.full && res.rows > 0 && res.cols > 0)) {
          state.quietPolls++;
          if (state.terminal.error) { state.terminal.error = ""; paint(); }
        }
        return;
      }
      var recovered = !!state.terminal.error;
      state.terminal.error = ""; state.lastFrameAt = Date.now(); state.quietPolls = 0;
      if (recovered) paint(); else paintTerminal();
      if (!state.touching && !state.wheelInFlight) settleLead(false);
    }, function (err) {
      if (!liveRequest(id, epoch) || err.code === "aborted") return;
      if (err.status === 401) { disconnected(); return; }
      if (err.code === "screen-unavailable" && !state.terminal.rows) return;
      state.terminal.error = C.errorText(err); paint();
    });
    state.readBusy.terminal = job;
    return job.then(function () { if (liveRequest(id, epoch) && state.readBusy.terminal === job) delete state.readBusy.terminal; });
  }

  /**
   * 只重画画面那一块，不动外层（顶栏、tab、按钮）。
   *
   * 为什么不能直接 `paint()`：它走 `show()` 的整页 `replaceChildren`，手指底下那个
   * `.terminal-frame` 会被换成一棵新树里的节点，`scrollTop / scrollHeight / clientHeight`
   * 在滑动中途被重置 ——「本地还能不能滚」判错，表现出来就是滑到一半忽然卡住。
   * 这里只按 `dirty` 换行；只有行数变了（首帧 / 尺寸变化）才整块替换。
   */
  function paintTerminal() {
    if (state.view !== "session" || state.pane !== "screen" || state.history.active) return paint();
    var frame = root.querySelector(".terminal-frame");
    if (!frame) return paint();
    repaintTerminal(frame, state.terminal);
  }

  /** 下一拍隔多久：有滚轮在途就等它、刚滑过快、刚变过中速、久无变化最慢。 */
  function terminalPollGap() {
    if (state.terminal.needsFull) return 0;
    var now = Date.now();
    // 有滚轮在途：那条响应本身会带回一帧，这里只留一个兜底间隔，别在一条已经
    // 要走一秒的隧道上再叠一条。
    if (state.wheelInFlight) return POLL_WHEEL_MS;
    if (now - state.lastWheelAt < POLL_WHEEL_WINDOW_MS) return POLL_WHEEL_MS;
    if (now - state.lastFrameAt < POLL_CHANGE_WINDOW_MS) return POLL_CHANGE_MS;
    if (state.quietPolls >= QUIET_POLLS) return TERMINAL_IDLE_MS;
    return TERMINAL_POLL_MS;
  }

  /**
   * 一拍：**拉完再排下一拍**（链式，不叠请求）。
   *
   * 原来用 `setInterval`：隧道一次往返若超过间隔，请求就一层压一层排队，越滑越慢。
   */
  function terminalBeat() {
    state.terminalTimer = 0;
    if (!state.token || !state.sessionId || state.view !== "session" || state.pane !== "screen" || state.history.active || !currentSession() || !currentSession().connected) return;
    // 页面在后台：不发请求，但**要把链续上**——直接 return 的话切回前台就再也不会轮询了。
    if (document.visibilityState === "hidden") {
      scheduleTerminalBeat(TERMINAL_POLL_MS);
      return;
    }
    loadTerminal().then(
      function () { scheduleTerminalBeat(); },
      function () { scheduleTerminalBeat(); }
    );
  }

  function scheduleTerminalBeat(delay) {
    if (state.terminalTimer) clearTimeout(state.terminalTimer);
    state.terminalTimer = setTimeout(terminalBeat, delay === undefined ? terminalPollGap() : delay);
  }

  function startTerminalPoll() {
    stopTerminalPoll();
    // 立刻来一拍：切到画面页时用户就站在那儿等，不该先干等 2 秒。
    scheduleTerminalBeat(0);
  }

  function stopTerminalPoll() {
    if (state.terminalTimer) clearTimeout(state.terminalTimer);
    state.terminalTimer = 0;
  }

  // ── 底部输入条 ───────────────────────────────────────────
  // 方案 §五 ③。三条口径，改之前先看完：
  //
  // ① 输入框默认缓冲草稿，点发送才提交；显式插入及聚焦终端后的外接键盘用于 TUI 编辑。
  // ② **能不能发由电脑端定**。这里只按手里的会话快照（`session.agent`，300 毫秒去抖）
  //    做乐观置灰；真正的闸门在电脑端，它读 OSC 7501 的实时值，拒绝理由会回给手机。
  // ③ **这条 DOM 在 `#app` 之外**。外层任何一次重建（`show()` 会 replaceChildren：
  //    切页、状态轮询、审批卡变化）都会把它一起带走，用户正在打的字和光标就会丢。
  var compose = null;

  /**
   * 内置的快捷短语。**只放两条通道里都不会做错事的那几个**：
   *
   * - 三句人话（「继续」「重跑一遍」「换个思路」）：在 CC 里是发给模型的一句话，
   *   在纯 shell 里只是一个不存在的命令，都会得到一句反馈，不会造成副作用。
   * - 三个斜杠命令：在 CC 里是命令面板项，在纯 shell 里最多是 `command not found`。
   *
   * 这里刻意**没有** `ls` / `git status` 这类：在 CC 的输入框里它们是「对模型说的话」，
   * 在 shell 里才是命令——同一个按钮在两种会话里含义不同，那不是快捷方式，是陷阱。
   * 自定义短语（各人需求不一）属于下一档，要随配置下发（P2）。
   */
  var COMMANDS = [
    { name: "/compact", aliases: [], group: "对话", detail: "压缩较早的对话内容，腾出上下文空间。" },
    { name: "/context", aliases: [], group: "对话", detail: "查看当前上下文窗口的使用情况。" },
    { name: "/model", aliases: [], group: "模型", detail: "查看或切换当前使用的模型。" },
    { name: "/plan", aliases: [], group: "工作流", detail: "进入计划模式，先讨论方案再执行。" },
    { name: "/resume", aliases: [], group: "会话", detail: "查找并恢复之前的会话。" },
    { name: "/usage", aliases: ["/cost"], group: "用量", detail: "查看当前会话的用量信息。" },
    { name: "/clear", aliases: [], group: "对话", detail: "清空当前对话内容。请先确认需要重置上下文。", caution: true },
    { name: "/rewind", aliases: [], group: "对话", detail: "回退最近的对话轮次或代码变更。", caution: true },
    { name: "/permissions", aliases: [], group: "设置", detail: "查看或调整当前会话的权限。" },
    { name: "/status", aliases: [], group: "状态", detail: "查看当前会话与环境状态。" },
    { name: "/mcp", aliases: [], group: "扩展", detail: "管理 MCP 服务器连接。" },
    { name: "/memory", aliases: [], group: "项目", detail: "管理项目记忆与 CLAUDE.md。" },
    { name: "/init", aliases: [], group: "项目", detail: "为当前项目生成 CLAUDE.md。" },
    { name: "/tasks", aliases: [], group: "任务", detail: "查看后台任务。" },
    { name: "/config", aliases: [], group: "设置", detail: "打开 Claude Code 配置。" },
    { name: "/help", aliases: [], group: "帮助", detail: "查看常用命令和帮助信息。" }
  ];

  /** 键区上排四个。`key` 是符号名（与 Rust `KEY_NAMES` 逐字一致），`label` 才是给人看的。 */
  var KEY_ROW = [
    { key: "esc", label: "Esc" },
    { key: "tab", label: "Tab" },
    { key: "shift-tab", label: "Shift+Tab" },
    { key: "ctrl-c", label: "Ctrl+C" }
  ];

  /** 十字方向键。顺序即 DOM 顺序，位置由 `g-*` 的 grid-area 决定（与视觉顺序无关）。 */
  var KEY_DPAD = [
    { key: "up", label: "↑", cls: "g-up" },
    { key: "left", label: "←", cls: "g-left" },
    { key: "down", label: "↓", cls: "g-down" },
    { key: "right", label: "→", cls: "g-right" }
  ];

  var KEY_NUMS = ["1", "2", "3", "4"];

  /** 键区收起时用的空提示：收起时高亮与提示都不需要算（见 `syncCompose`）。 */
  var NO_HINTS = { hot: [], tone: "", notice: "" };

  /** 一个键按钮。`hot` 只是视觉，不参与「能不能按」——键永远能按，闸门在电脑端。 */
  function keyButton(key, label, cls) {
    var node = el("button", {
      type: "button",
      class: "key" + (cls ? " " + cls : ""),
      "data-key": key,
      "aria-label": "按 " + label,
      onClick: function () { sendKey(key); }
    }, [el("span", { text: label })]);
    return node;
  }

  function buildCompose() {
    var input = el("textarea", {
      rows: 1,
      class: "compose-input",
      "aria-label": "给这个终端发一句话",
      placeholder: "给这个终端发一句话…",
      enterkeyhint: "enter",
      autocomplete: "off",
      spellcheck: "false",
      onInput: function () {
        state.input.text = input.value;
        state.input.revision++;
        // 改了正文就是新一次操作，不能沿用上一次失败后留下的操作号。
        state.input.operationId = "";
        // 一打字就把上一条的结论清掉：留着「已发送」会看着像当前状态。
        state.input.sent = "";
        state.input.error = "";
        syncCompose();
      },
      onCompositionStart: function () { state.composing = true; },
      onCompositionEnd: function () { state.composing = false; },
      onKeydown: function (event) {
        if (event.isComposing || state.composing || event.keyCode === 229) return;
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); sendInput(); }
      }
    });
    var send = el("button", {
      type: "button", class: "compose-send", "aria-label": "发送", onClick: function () { sendInput(); }
    }, [icon("arrowUp", 18)]);
    // 工具行只留按键板与命令入口，避免把常用操作藏在横向滚动里。
    var toggleLabel = el("span", { text: "按键板", hidden: true });
    var toggle = el("button", {
      type: "button",
      class: "keytoggle",
      "aria-label": "按键板",
      "aria-pressed": "false",
      onClick: function () {
        var wasCommandsOpen = state.commandsOpen;
        state.commandsOpen = false;
        state.keys.open = !state.keys.open;
        state.keys.error = "";
        state.digits = false;
        rememberRoute(state.keys.open);
        if (wasCommandsOpen) viewSession();
        syncCompose();
      }
    }, [icon("keyboard", 16), toggleLabel]);
    var commandsButton = el("button", {
      type: "button", class: "commands-trigger", "aria-label": "常用命令", "aria-expanded": "false",
      "data-focus": "commands", onClick: openCommands
    }, [el("span", { class: "slash-mark", text: "/" }), el("span", { class: "commands-trigger-label", text: "命令" })]);
    var quick = el("div", { class: "compose-quick" }, [
      toggle,
      commandsButton,
      el("button", { type: "button", class: "compose-insert", "aria-label": "插入文字，不按回车", title: "把草稿填入远端，不按回车", onClick: function () { sendInput("insert"); } }, [icon("chevronRight", 16), el("span", { text: "插入文字" })])
    ]);

    // ② 键区：上排四个 + 十字方向 + 数字 + 回车。全部按下即发。
    var nodes = {};
    KEY_ROW.forEach(function (item) {
      nodes[item.key] = keyButton(item.key, item.label, "");
    });
    KEY_DPAD.forEach(function (item) {
      nodes[item.key] = keyButton(item.key, item.label, item.cls);
    });
    KEY_NUMS.forEach(function (num) {
      nodes[num] = keyButton(num, num, "");
    });
    nodes.enter = el("button", {
      type: "button", class: "key-enter", "data-key": "enter", "aria-label": "按 回车",
      onClick: function () { sendKey("enter"); }
    }, [el("span", { text: "回车" })]);
    var dpad = el("div", { class: "dpad" }, KEY_DPAD.map(function (item) { return nodes[item.key]; }));
    var numpad = el("div", { class: "numpad", hidden: true }, KEY_NUMS.map(function (num) { return nodes[num]; }));
    var directionGroup = el("button", {
      type: "button", class: "keypad-group", "aria-pressed": "true",
      onClick: function () { setKeyGroup(false); }
    }, ["方向键"]);
    var numberGroup = el("button", {
      type: "button", class: "keypad-group", "aria-pressed": "false",
      onClick: function () { setKeyGroup(true); }
    }, ["数字键"]);
    var keypadClose = el("button", { type: "button", class: "keypad-close", "aria-label": "收起按键板", onClick: function () { state.keys.open = false; rememberRoute(false); syncCompose(); toggle.focus({ preventScroll: true }); } }, [icon("close", 18)]);
    var extraKeys = el("details", { class: "keypad-extra" }, [
      el("summary", { text: "更多按键" }),
      el("div", { class: "extra-key-grid" }, EXTRA_KEYS.map(function (item) { return nodes[item[0]] = keyButton(item[0], item[1], ""); }))
    ]);
    extraKeys.addEventListener("toggle", measureCompose);
    var keypad = el("div", { class: "keypad", hidden: true }, [
      el("div", { class: "keypad-head" }, [
        el("b", { text: "按键板" }),
        el("span", { text: "按下即发送" }), keypadClose
      ]),
      el("div", { class: "keypad-groups", role: "group", "aria-label": "按键分组" }, [directionGroup, numberGroup]),
      el("div", { class: "keyrow" }, KEY_ROW.map(function (item) { return nodes[item.key]; })),
      el("div", { class: "keypad-body" }, [
        dpad, numpad,
        nodes.enter
      ]), extraKeys
    ]);
    var inner = el("div", { class: "compose-inner" }, [input, send]);
    var reconcile = el("button", { type: "button", class: "compose-reconcile", text: "核对画面并恢复操作", hidden: true, onClick: requestWriteResume });
    var feedback = el("div", { class: "compose-hint", role: "status" }, [el("span", { class: "compose-message" }), reconcile]);

    compose = {
      input: input, send: send, insert: quick.querySelector(".compose-insert"), hint: feedback, message: feedback.firstChild, reconcile: reconcile, inner: inner, filled: "",
      quick: quick, keypad: keypad, toggle: toggle, toggleLabel: toggleLabel, commands: commandsButton, nodes: nodes,
      dpad: dpad, numpad: numpad, directionGroup: directionGroup, numberGroup: numberGroup,
      open: false, hot: "", motionTimer: 0
    };
    keypad.addEventListener("animationend", function (event) {
      if (event.target !== keypad) return;
      if (keypad.dataset.motionState === "leaving" && !compose.open) {
        if (compose.motionTimer) window.clearTimeout(compose.motionTimer);
        compose.motionTimer = 0;
        keypad.hidden = true;
        delete keypad.dataset.motionState;
      } else if (keypad.dataset.motionState === "entering") {
        keypad.dataset.motionState = "active";
      }
    });
    // 提示放在输入框**上面**：它说的是「为什么现在不能发」，视线本来就在框上；
    // 放下方会贴着 home indicator 那条安全区，键盘弹起时又挤在框和键盘之间。
    composeRoot.replaceChildren(feedback, quick, keypad, inner);
    syncCompose();
  }

  /**
   * 点一个快捷短语：**填进输入框并聚焦，不直接发**。
   *
   * 沿用「整句缓冲、点发送才写」这条口径（见 `viewSession` 上方 ①）：用户得先看见
   * 即将执行的东西，`/clear` 这种误触代价也高。填完就能接着改，改完还是自己点发送。
   */
  function fillInput(text) {
    if (!compose || writeReason(true)) return;
    state.input.text = text;
    state.input.revision++;
    state.input.operationId = "";
    state.input.sent = "";
    state.input.error = "";
    state.input.sending = false;
    syncCompose();
    // 直接写 DOM：`syncCompose` 只在焦点不在框里时回写，而点完胶囊焦点常常还在按钮上。
    compose.input.value = text;
    if (!compose.input.disabled) compose.input.focus();
  }

  /**
   * 把 `state` 投影到输入条上。**必须能从 state 完整重建**——它是这条的渲染函数。
   * 只在内容真的变了才碰 DOM：每次打字都重设 value 会把光标顶到末尾。
   */
  function syncCompose() {
    syncTabletWorkspace();
    var session = currentSession();
    var visible = !!session && state.view === "session" && !!state.token && !(p1 && p1.reading());
    if (composeRoot.hidden === visible) composeRoot.hidden = !visible;
    if (!visible) {
      document.body.classList.remove("has-compose", "has-keypad");
      return;
    }
    document.body.classList.add("has-compose");
    if (!compose) { buildCompose(); return; }

    // 只读设备直接置灰，不必等电脑端回 403：那是同一条规则的两处表达，界面上先说出来。
    var reason = writeReason(true);
    var text = state.input.text || "";
    var sending = state.input.sending;
    if (state.commandsOpen) root.querySelectorAll(".command-option").forEach(function (button) {
      button.disabled = !!reason || sending;
    });
    compose.input.disabled = !!writeReason(false) || sending;
    compose.insert.disabled = !!writeReason(false) || sending || !text.length;
    compose.insert.hidden = state.pane === "approval";
    compose.send.disabled = !!reason || sending || !text.trim();
    // 焦点在框里时绝不回写 value：那会把光标顶到末尾，正在打的字中间再也插不进。
    if (document.activeElement !== compose.input && compose.input.value !== text) {
      compose.input.value = text;
    }

    compose.input.style.height = "auto";
    compose.input.style.height = Math.min(112, Math.max(44, compose.input.scrollHeight)) + "px";

    // 键区展开 / 收起：一次切换只做一次，切完重新量高度（`.screen` 的留白跟着变）。
    var open = !!state.keys.open;
    document.body.classList.toggle("has-keypad", open);
    var approvalOnly = state.pane === "approval" && !state.commandsOpen;
    var approvalChanged = compose.approvalOnly !== approvalOnly;
    compose.approvalOnly = approvalOnly;
    composeRoot.classList.toggle("approval-compose", approvalOnly);
    compose.toggleLabel.hidden = !approvalOnly;
    compose.commands.hidden = approvalOnly;
    compose.quick.hidden = open;
    compose.inner.hidden = open || approvalOnly;
    if (compose.open !== open) {
      compose.open = open;
      if (compose.motionTimer) window.clearTimeout(compose.motionTimer);
      compose.motionTimer = 0;
      if (open) {
        compose.keypad.hidden = false;
        compose.keypad.dataset.motionState = "entering";
      } else if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        compose.keypad.hidden = true;
        delete compose.keypad.dataset.motionState;
      } else {
        compose.keypad.hidden = false;
        compose.keypad.dataset.motionState = "leaving";
        // animationend normally closes it; this timeout covers interrupted or unsupported CSS animation.
        compose.motionTimer = window.setTimeout(function () {
          if (compose && !compose.open) {
            compose.keypad.hidden = true;
            delete compose.keypad.dataset.motionState;
          }
          compose.motionTimer = 0;
        }, 220);
      }
      compose.toggle.className = "keytoggle" + (open ? " on" : "");
      compose.toggle.setAttribute("aria-pressed", open ? "true" : "false");
      measureCompose();
    }
    compose.commands.setAttribute("aria-expanded", state.commandsOpen ? "true" : "false");
    compose.commands.classList.toggle("on", !!state.commandsOpen);
    compose.dpad.hidden = !!state.digits;
    compose.numpad.hidden = !state.digits;
    compose.directionGroup.setAttribute("aria-pressed", state.digits ? "false" : "true");
    compose.numberGroup.setAttribute("aria-pressed", state.digits ? "true" : "false");
    compose.reconcile.hidden = !sessionQueue(session.id).blocked();
    var keysBlocked = !!writeReason(false);
    Object.keys(compose.nodes).forEach(function (name) { compose.nodes[name].disabled = keysBlocked; });

    // 🔴 高亮只在**面板真的可见**时才算。收起时那十几个节点没人看得见，而
    // `syncCompose` 每次状态轮询（2 秒一拍）都会跑一次——在那里做 DOM 操作会把
    // 轮询和手势的时序一起拖慢（画面「跟手档」的 150 毫秒一拍最先受影响）。
    // 用一次字符串比较挡住重复写入：内容没变就不碰 DOM，与 `compose.filled` 同一思路。
    var hints = open ? C.keyHints(session.agent) : NO_HINTS;
    var hot = hints.hot.join("|");
    if (compose.hot !== hot) {
      compose.hot = hot;
      Object.keys(compose.nodes).forEach(function (name) {
        compose.nodes[name].classList.toggle("hot", hints.hot.indexOf(name) >= 0);
      });
    }
    // 输入框被闸门挡住时（它在干活 / 在等你确认），填进去也发不出，胶囊跟着置灰。

    // 提示行的优先级：刚按错 > 键区提示（只在面板展开时）> 为什么不能发 > 上一次的结果。
    // 键区展开时用户的手指在面板上，那行「Esc 打断」比「它还在干活」有用得多。
    // 审批页已有权限与操作说明，收起无效输入后也不再重复「为什么不能发文字」。
    var hint = state.keys.error
      || (open ? hints.notice : "")
      || (approvalOnly ? (sessionQueue(session.id).blocked() ? reason : "") : state.input.error
        || reason || state.input.sent || (sending ? "正在发送…" : C.inputNotice(session.agent)));
    compose.hint.hidden = approvalOnly && !hint;
    var tone = state.keys.error
      ? " bad"
      : open && hints.notice
        ? (hints.tone ? " " + hints.tone : "")
        : reason
          ? " warn"
          : state.input.error
            ? " bad"
            : state.input.sent
              ? " ok"
              : "";
    var key = hint + "|" + tone;
    if (compose.filled !== key) {
      compose.filled = key;
      compose.hint.className = "compose-hint" + tone;
      compose.message.textContent = hint;
      // 状态提示是一次性确认，不做循环动画；重新挂类名让连续的发送/审批反馈也能重播。
      compose.hint.classList.remove("is-updated");
      void compose.hint.offsetWidth;
      compose.hint.classList.add("is-updated");
      // 有话说的时候会多占一行，重新量一次留白。
      measureCompose();
    }
    if (approvalChanged) measureCompose();
  }

  function setKeyGroup(digits) {
    state.digits = !!digits;
    syncCompose();
    var group = state.digits ? compose.numberGroup : compose.directionGroup;
    group.focus({ preventScroll: true });
  }

  var writeResumeDialog = null;
  function requestWriteResume() {
    var session = currentSession();
    if (!session || !sessionQueue(session.id).blocked() || writeResumeDialog) return;
    if (state.pane !== "screen" || state.history.active || state.commandsOpen) {
      state.pane = "screen"; state.history.active = false; state.history.stack = []; state.commandsOpen = false; state.keys.open = false;
      rememberRoute(false); viewSession();
      var trigger = compose && compose.reconcile;
      if (trigger) trigger.focus({ preventScroll: true });
      return;
    }
    var resumeFor = { sessionId: session.id, epoch: state.sessionEpoch };
    var keep = el("button", { type: "button", class: "btn outline", text: "继续暂停", onClick: function () { closeWriteResume(false, resumeFor); } });
    var confirm = el("button", { type: "button", class: "btn primary", text: "已核对，恢复操作", onClick: function () { closeWriteResume(true, resumeFor); } });
    writeResumeDialog = el("dialog", { class: "exit-dialog command-dialog", role: "alertdialog", "aria-modal": "true", "aria-labelledby": "write-resume-title", onCancel: function (event) { event.preventDefault(); closeWriteResume(false, resumeFor); } }, [
      el("h2", { id: "write-resume-title", text: "请先核对终端画面" }),
      el("p", { text: "上一条操作没有收到明确回执。恢复后不会自动重发它；请确认远端当前状态。" }),
      el("div", { class: "dialog-actions" }, [keep, confirm])
    ]);
    document.body.appendChild(writeResumeDialog);
    if (typeof writeResumeDialog.showModal === "function") writeResumeDialog.showModal();
    else writeResumeDialog.setAttribute("open", "");
    keep.focus();
  }

  function closeWriteResume(confirmed, resumeFor) {
    if (!writeResumeDialog) return;
    var dialog = writeResumeDialog; writeResumeDialog = null; dialog.remove();
    if (confirmed) {
      var session = currentSession();
      if (session && session.id === resumeFor.sessionId && state.sessionEpoch === resumeFor.epoch) sessionQueue(session.id).resume();
      if (state.input.error && state.input.error.indexOf("结果未知") >= 0) state.input.error = "";
      state.keys.error = "";
    }
    syncCompose();
    if (compose && !confirmed) compose.reconcile.focus({ preventScroll: true });
  }

  /** 量一次输入条高度，给 `.screen` 留出物理空间。键盘弹出/收起时高度会变，所以不写死。 */
  function measureCompose() {
    var workspace = root.querySelector(".screen");
    if (workspace) {
      var bounds = workspace.getBoundingClientRect();
      document.documentElement.style.setProperty("--workspace-left", bounds.left + "px");
      document.documentElement.style.setProperty("--workspace-width", bounds.width + "px");
    }
    if (!composeRoot || composeRoot.hidden) return;
    var height = Math.round(composeRoot.offsetHeight);
    // 上面再留一点空隙，否则最后一行内容贴着边框。
    if (height > 0) document.documentElement.style.setProperty("--compose-h", height + 20 + "px");
  }

  /**
   * 按一个键。**按下即发**：不等回执、不锁面板（连按 ↑↑↑ 要跟手）。
   *
   * 每次按下新生成一个操作号：键是「现在按一下」的意图，不做超时重试——重发一次方向键
   * 在已经写入的情况下会多按一次，那比「没按上」更糟。失败原因显示在提示行，几秒后消失。
   */
  function sendKey(name) {
    var id = state.sessionId;
    if (!id || !state.token) return;
    var blocked = writeReason(false);
    if (blocked) { state.keys.error = blocked; syncCompose(); return; }
    var epoch = state.sessionEpoch;
    state.keys.error = "";
    // 刚操作过画面：让轮询切到跟手档，按完马上能看到反馈，而不是等两秒。
    state.lastWheelAt = Date.now();
    sessionQueue(id).run(function () {
      if (!liveRequest(id, epoch)) throw writeError("sequence-cancelled", "会话已切换");
      var reason = writeReason(false);
      if (reason) throw writeError("write-blocked", reason);
      return api.key(id, name, newOperationId());
    }).then(
      function () {
        // 键写进去了，画面自己会变。这里不留「已按下」——那会变成一行常驻噪音。
      },
      function (err) {
        if (!liveRequest(id, epoch)) return;
        if (err.status === 401) { disconnected(); return; }
        state.keys.error = err.code === "sequence-cancelled" ? "前序操作未完成，本次按键已取消" : C.errorText(err);
        syncCompose();
        // 旧错误不能一直留着：键是瞬时的，留着一句会让人以为界面卡住了。
        clearTimeout(state.keys.errorTimer);
        state.keys.errorTimer = setTimeout(function () {
          state.keys.error = "";
          syncCompose();
        }, 3000);
      }
    );
  }

  /**
   * 发送。**这一刻不做本地回显猜测**：电脑端 3 秒内就会回话（写进去了 / 为什么没写），
   * 比先乐观点再回滚更诚实——这句可能真的要发到远端去执行。
   */
  /** 一次发送一个号：超时后重试仍是同一个号，电脑端据此回上次的结果而不是再写一遍。 */
  var operationSeq = 0;
  function newOperationId() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      return window.crypto.randomUUID();
    }
    operationSeq += 1;
    return "op-" + Date.now().toString(36) + "-" + operationSeq.toString(36)
      + "-" + Math.random().toString(36).slice(2, 10);
  }

  function sendInput(action) {
    action = action === "insert" ? "insert" : "submit";
    var id = state.sessionId;
    var input = state.input;
    var text = input.text || "";
    if (!id || !(action === "insert" ? text.length : text.trim()) || input.sending) return;
    var blocked = writeReason(action !== "insert");
    if (blocked) { input.error = blocked; syncCompose(); return; }
    var epoch = state.sessionEpoch, revision = input.revision;
    // 没有号才生成：失败后用户原样重试时必须沿用，否则「超时但其实已写入」会执行两次。
    if (input.action !== action) { input.operationId = ""; input.action = action; }
    if (!input.operationId) input.operationId = newOperationId();
    input.sending = true;
    input.error = "";
    input.sent = "";
    syncCompose();
    sessionQueue(id).run(function () {
      if (!liveRequest(id, epoch) || state.input !== input || input.revision !== revision || input.text !== text) throw writeError("sequence-cancelled", "草稿已变化或会话已切换");
      var reason = writeReason(action !== "insert");
      if (reason) throw writeError("write-blocked", reason);
      return api.input(id, text, input.operationId, action);
    }).then(
      function () {
        // 回执更新它所属的草稿；切走后也要结算成功，避免重新打开时残留已发送正文。
        if (state.drafts[id] !== input || input.revision !== revision) return;
        input.sending = false;
        input.text = "";
        input.operationId = "";
        input.sent = action === "insert" ? "已插入，未按回车" : "已发送";
        if (state.input !== input) return;
        if (compose) compose.input.value = "";
        syncCompose();
        // 立即拉一帧，不用等下一个 2 秒才看到它出现。
        loadTerminal();
      },
      function (err) {
        if (state.drafts[id] !== input || input.revision !== revision) return;
        input.sending = false;
        if (err.status === 401) { disconnected(); return; }
        if (err.code === "sequence-cancelled") {
          input.error = "前序操作未完成，这条草稿尚未发送。";
          if (state.input === input) syncCompose();
          return;
        }
        // 明确没执行（忙 / 只读 / 电脑超时取消）就放掉操作号，状态变了可以原样重试；
        // 网络失败和「已经开始、结果未知」必须保留，重试只能拿到上次那次的回执。
        if (err.code !== "execution-unknown" && err.code !== "network" && err.code !== "timeout") {
          input.operationId = "";
        }
        input.error = C.errorText(err);
        if (state.input === input) syncCompose();
      }
    );
  }

  function commandMatches(command, query) {
    var haystack = [command.name, command.group, command.detail].concat(command.aliases || []).join(" ").toLowerCase();
    return haystack.indexOf(query.toLowerCase()) >= 0;
  }

  function updateCommandList(list) {
    if (!list) return;
    var query = (state.commandSearch || "").trim();
    var matches = COMMANDS.filter(function (command) { return !query || commandMatches(command, query); });
    if (!matches.length) {
      list.replaceChildren(el("li", { class: "command-empty", role: "status", text: "没有匹配的命令，试试命令名或用途。" }));
      return;
    }
    var blocked = !!writeReason(true) || state.input.sending;
    list.replaceChildren.apply(list, matches.map(function (command) {
      var button = el("button", {
        type: "button", class: "command-option" + (command.caution ? " command-caution" : ""),
        "aria-label": command.name + "，" + command.detail,
        "data-focus": "command:" + command.name, disabled: blocked,
        onClick: function () { selectCommand(command.name); }
      }, [
        el("span", { class: "command-copy" }, [
          el("code", { text: command.name }),
          el("small", { text: command.detail }),
          command.aliases.length ? el("small", { class: "command-alias", text: "别名：" + command.aliases.join("、") }) : null
        ]),
        el("span", { class: "command-group", text: command.group })
      ]);
      return el("li", {}, [button]);
    }));
  }

  function commandPanel() {
    var search = el("input", {
      type: "search", class: "command-search", placeholder: "搜索命令、别名或用途",
      "aria-label": "搜索常用命令", "data-focus": "command-search", autocomplete: "off",
      value: state.commandSearch, onInput: function (event) {
        state.commandSearch = event.target.value;
        updateCommandList(list);
      }
    });
    var list = el("ul", { class: "commands-list", "aria-label": "Claude Code 常用命令", tabindex: 0 });
    updateCommandList(list);
    return el("section", { class: "commands-panel", "aria-label": "常用命令" }, [
      el("header", { class: "commands-heading" }, [
        el("div", { class: "commands-title" }, [el("h2", { id: "commands-title", tabindex: "-1", text: "Claude Code 命令" }), el("small", { text: "16 个常用命令" })]),
        el("button", { type: "button", class: "command-close", "aria-label": "关闭常用命令", "data-focus": "command-close", onClick: closeCommands }, [icon("close", 18)])
      ]),
      el("p", { class: "commands-hint", text: "选择后只填入草稿，不会自动发送；可补充参数后手动发送。" }),
      el("label", { class: "command-search-wrap" }, [icon("search", 17), search]),
      list,
      el("p", { class: "command-footnote", text: "命令是否可用取决于当前 Claude Code 版本与环境。" })
    ]);
  }

  function openCommands() {
    if (state.commandsOpen) { closeCommands(); return; }
    state.keys.open = false;
    state.digits = false;
    state.commandSearch = "";
    state.commandsOpen = true;
    rememberRoute(true);
    viewSession();
  }

  function closeCommands() {
    state.commandsOpen = false;
    state.commandPending = null;
    rememberRoute(false);
    viewSession();
    var trigger = compose && compose.commands;
    if (trigger) trigger.focus({ preventScroll: true });
  }

  function selectCommand(name) {
    var command = COMMANDS.filter(function (item) { return item.name === name; })[0];
    if (!command || writeReason(true) || state.input.sending) return;
    if ((state.input.text || "").trim() && state.input.text.trim() !== command.name) {
      confirmCommandReplace(command.name);
      return;
    }
    state.commandsOpen = false;
    rememberRoute(false);
    viewSession();
    fillInput(command.name);
  }

  var commandDialog = null;
  function closeCommandDialog(replace) {
    if (!commandDialog) return;
    var dialog = commandDialog;
    var pending = state.commandPending;
    commandDialog = null; state.commandPending = null; dialog.remove();
    if (replace && pending && pending.sessionId === state.sessionId && pending.revision === state.input.revision && pending.text === state.input.text && !writeReason(true)) {
      state.commandsOpen = false; rememberRoute(false); viewSession(); fillInput(pending.name); return;
    }
    var trigger = root.querySelector("[data-focus='commands']");
    if (trigger) trigger.focus({ preventScroll: true });
  }

  function confirmCommandReplace(name) {
    if (commandDialog) return;
    state.commandPending = { name: name, text: state.input.text, revision: state.input.revision, sessionId: state.sessionId };
    var keep = el("button", { type: "button", class: "btn outline", text: "保留草稿", onClick: function () { closeCommandDialog(false); } });
    var replace = el("button", { type: "button", class: "btn primary", text: "替换草稿", onClick: function () { closeCommandDialog(true); } });
    commandDialog = el("dialog", { class: "exit-dialog command-dialog", role: "alertdialog", "aria-modal": "true", "aria-labelledby": "command-dialog-title", onCancel: function (event) { event.preventDefault(); closeCommandDialog(false); } }, [
      el("h2", { id: "command-dialog-title", text: "替换当前草稿？" }),
      el("p", {}, ["输入框已有内容。替换为 ", el("code", { text: name }), " 后仍需手动发送。"]),
      el("div", { class: "dialog-actions" }, [keep, replace])
    ]);
    document.body.appendChild(commandDialog);
    if (typeof commandDialog.showModal === "function") commandDialog.showModal();
    else commandDialog.setAttribute("open", "");
    keep.focus();
  }

  var EXTRA_KEYS = [
    ["backspace", "退格"], ["delete", "Delete"], ["home", "Home"], ["end", "End"],
    ["page-up", "PageUp"], ["page-down", "PageDown"], ["shift-enter", "Shift+Enter"], ["alt-enter", "Alt+Enter"],
    ["ctrl-a", "Ctrl+A"], ["ctrl-e", "Ctrl+E"], ["ctrl-u", "Ctrl+U"], ["ctrl-k", "Ctrl+K"],
    ["ctrl-w", "Ctrl+W"], ["ctrl-d", "Ctrl+D"], ["ctrl-l", "Ctrl+L"], ["ctrl-r", "Ctrl+R"],
    ["ctrl-z", "Ctrl+Z"], ["ctrl-b", "Ctrl+B"], ["ctrl-f", "Ctrl+F"]
  ].concat(Array.from({ length: 12 }, function (_, i) { return ["f" + (i + 1), "F" + (i + 1)]; }));

  function contentSelection() {
    var selected = window.getSelection && window.getSelection();
    if (!selected || selected.isCollapsed || !selected.rangeCount) return false;
    var anchor = selected.anchorNode, focus = selected.focusNode;
    return [anchor, focus].some(function (node) {
      var element = node && (node.nodeType === 1 ? node : node.parentElement);
      return !!(element && root.contains(element) && element.closest(".terminal-frame,.message-list"));
    });
  }

  document.addEventListener("selectionchange", function () {
    if (contentSelection() || !selectionDeferred) return;
    selectionDeferred = false;
    // Several deltas may arrive during selection; redraw the full accumulated state once released.
    state.terminal.dirty = null;
    state.painted = "";
    if (state.token && state.view === "session") { paint(); paintTerminal(); }
  });

  function terminalText(term) {
    return Array.from({ length: term.rows }, function (_, y) {
      return (term.lines[y] || []).map(function (span) { return span[1]; }).join("");
    }).join("\n");
  }

  /** Physical keyboard input uses the same ordered, acknowledged queue as on-screen keys. */
  function insertTerminalText(text) {
    var id = state.sessionId, epoch = state.sessionEpoch;
    if (!text || writeReason(false)) return;
    state.lastWheelAt = Date.now();
    sessionQueue(id).run(function () {
      if (!liveRequest(id, epoch)) throw writeError("sequence-cancelled", "会话已切换");
      var reason = writeReason(false);
      if (reason) throw writeError("write-blocked", reason);
      return api.input(id, text, newOperationId(), "insert");
    }).then(function () {
      // 连续输入合并到画面轮询，不能每个字符再占一次读额度。定时点按上一帧请求
      // 计算，持续打字也不会把刷新无限向后推；750ms 留出状态与其他操作的预算。
      if (liveRequest(id, epoch)) scheduleTerminalBeat(Math.max(0, POLL_WHEEL_MS - (Date.now() - state.lastTerminalRequestAt)));
    }, function (err) {
      if (!liveRequest(id, epoch)) return;
      if (err.status === 401) { disconnected(); return; }
      state.keys.error = C.errorText(err); syncCompose();
    });
  }

  function liveKeyboardTarget(event) {
    return !event.defaultPrevented && !(p1 && p1.reading()) && state.view === "session" && state.pane === "screen" && !state.history.active &&
      event.target.closest && event.target.closest(".terminal-frame");
  }
  function terminalKeyboardHint() {
    return terminalTabNavigation ? "Tab 切换页面焦点 · Ctrl+M 恢复终端按键" : "Ctrl+M 切换页面焦点模式，再按 Tab 离开终端";
  }
  document.addEventListener("keydown", function (event) {
    if (!liveKeyboardTarget(event) || event.isComposing || event.keyCode === 229 || contentSelection()) return;
    if (writeReason(false)) return;
    if (event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && event.key.toLowerCase() === "m") {
      event.preventDefault();
      terminalTabNavigation = !terminalTabNavigation;
      var hint = root.querySelector("#terminal-keyboard-hint");
      if (hint) hint.textContent = terminalKeyboardHint();
      return;
    }
    if (event.key === "Tab" && terminalTabNavigation) return;
    // Browser copy/paste and OS shortcuts remain native; a paste event supplies its actual text.
    if (event.metaKey || (event.ctrlKey && ["c", "v"].indexOf(event.key.toLowerCase()) >= 0 && event.shiftKey)) return;
    if (event.ctrlKey && event.key.toLowerCase() === "v") return;
    var names = { Escape: "esc", Tab: "tab", Enter: "enter", Backspace: "backspace", Delete: "delete", Home: "home", End: "end", PageUp: "page-up", PageDown: "page-down", ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" };
    var key = names[event.key] || (/^F([1-9]|1[0-2])$/.test(event.key) ? event.key.toLowerCase() : "");
    if (event.ctrlKey) key = /^[aceukwdlrzbf]$/i.test(event.key) ? "ctrl-" + event.key.toLowerCase() : "";
    else if (event.key === "Tab" && event.shiftKey) key = "shift-tab";
    else if (event.key === "Enter" && event.shiftKey) key = "shift-enter";
    else if (event.key === "Enter" && event.altKey) key = "alt-enter";
    else if (event.altKey || event.shiftKey && names[event.key]) return;
    if (key) { event.preventDefault(); sendKey(key); }
    else if (!event.ctrlKey && !event.altKey && Array.from(event.key).length === 1) { event.preventDefault(); insertTerminalText(event.key); }
  });
  document.addEventListener("paste", function (event) {
    if (!liveKeyboardTarget(event) || !event.clipboardData || writeReason(false)) return;
    event.preventDefault(); insertTerminalText(event.clipboardData.getData("text/plain"));
  });
  document.addEventListener("compositionend", function (event) {
    if (liveKeyboardTarget(event) && event.data) insertTerminalText(event.data);
  });

  function freshSearch() { return { open: false, query: "", scope: "screen", matches: [], index: -1, busy: false, error: "", truncated: false }; }
  function toggleSearch() {
    searchState.open = !searchState.open; searchRevision++;
    if (searchState.open) { searchState.scope = state.pane === "record" ? "record" : "screen"; state.commandsOpen = false; state.keys.open = false; }
    viewSession();
    var target = root.querySelector(searchState.open ? ".terminal-search input" : ".session-search-trigger");
    if (target) target.focus({ preventScroll: true });
  }
  function searchBar() {
    var find = searchState;
    var scope = el("select", { "aria-label": "搜索范围", onChange: function () { find.scope = scope.value; runSearch(); } }, [
      el("option", { value: "screen", text: "画面" }), el("option", { value: "record", text: "记录" })
    ]);
    scope.value = find.scope;
    var query = el("input", { type: "search", value: find.query, placeholder: "搜索文字", "aria-label": "搜索内容", "data-focus": "terminal-search", maxlength: 128,
      onInput: function () { find.query = query.value; find.matches = []; find.index = -1; find.error = ""; find.busy = false; searchRevision++; updateSearchStatus(); }
    });
    return el("form", { class: "terminal-search", role: "search", onSubmit: function (event) { event.preventDefault(); runSearch(); } }, [
      el("div", { class: "search-query" }, [scope, query, el("button", { type: "submit", "aria-label": "搜索", text: "查找" }), el("button", { type: "button", "aria-label": "关闭搜索", onClick: toggleSearch }, [icon("close", 16)])]),
      el("div", { class: "search-navigation" }, [
        el("span", { class: "search-status", role: "status", text: searchStatus() }),
        el("button", { type: "button", "aria-label": "上一个搜索结果", disabled: !find.matches.length || find.busy, onClick: function () { navigateSearch(-1); } }, [icon("arrowUp", 16)]),
        el("button", { type: "button", "aria-label": "下一个搜索结果", disabled: !find.matches.length || find.busy, onClick: function () { navigateSearch(1); } }, [icon("arrowDown", 16)])
      ])
    ]);
  }
  function searchStatus() {
    var f = searchState;
    return f.error || (f.busy ? "正在查找…" : !f.query.trim() ? "输入关键词后查找" :
      (f.matches.length ? (f.index + 1) + " / " + f.matches.length + (f.truncated ? "（结果已截取）" : "") : "没有匹配结果")) +
      (f.scope === "record" ? " · 已加载记录" : " · 当前及保留的历史画面");
  }
  function updateSearchStatus() {
    var status = root.querySelector(".search-status");
    if (status) status.textContent = searchStatus();
    ["上一个搜索结果", "下一个搜索结果"].forEach(function (label) {
      var button = root.querySelector('[aria-label="' + label + '"]');
      if (button) button.disabled = !searchState.matches.length || searchState.busy;
    });
  }
  function runSearch() {
    var f = searchState, query = f.query.trim(), revision = ++searchRevision;
    var id = state.sessionId, epoch = state.sessionEpoch;
    f.matches = []; f.index = -1; f.error = ""; f.truncated = false;
    if (!query) { f.busy = false; updateSearchStatus(); return; }
    if (new TextEncoder().encode(query).length > 128) { f.error = "关键词最多 128 字节，请缩短后重试"; f.busy = false; updateSearchStatus(); return; }
    f.busy = true; updateSearchStatus();
    var needle = query.toLowerCase();
    var job;
    if (f.scope === "record") {
      state.pane = "record"; stopTerminalPoll();
      job = loadTranscript().then(function () {
        return { matches: state.transcript.turns.map(function (turn, index) { return { turn: index, text: [turn.prompt, turn.reply].join("\n") }; }).filter(function (hit) { return hit.text.toLowerCase().indexOf(needle) >= 0; }), error: state.transcript.error };
      });
    } else {
      var local = terminalText(state.terminal).split("\n").map(function (text, row) { return { n: 0, row: row, text: text }; }).filter(function (hit) { return hit.text.toLowerCase().indexOf(needle) >= 0; });
      job = api.search(id, query).then(function (res) { return { matches: local.concat(res.matches || []), truncated: res.truncated }; }, function (err) {
        if (err.status === 401) throw err;
        return { matches: local, error: "历史搜索失败：" + C.errorText(err) };
      });
    }
    job.then(function (res) {
      if (!liveRequest(id, epoch) || revision !== searchRevision || searchState !== f || !f.open) return;
      f.busy = false; f.matches = res.matches; f.truncated = !!res.truncated; f.error = res.error || "";
      if (f.matches.length) { f.index = 0; revealSearchHit(); }
      else { viewSession(); updateSearchStatus(); }
    }, function (err) {
      if (!liveRequest(id, epoch) || revision !== searchRevision || searchState !== f) return;
      if (err.status === 401) { disconnected(); return; }
      f.busy = false; f.error = err.code === "history-unavailable" ? "这屏历史已不再保留，请重新搜索" : C.errorText(err); viewSession();
    });
  }
  function navigateSearch(direction) {
    if (!searchState.matches.length || searchState.busy) return;
    searchState.error = "";
    searchState.index = (searchState.index + direction + searchState.matches.length) % searchState.matches.length;
    revealSearchHit();
  }
  function highlightSearchHit(hit) {
    if (contentSelection()) return;
    root.querySelectorAll(".search-hit").forEach(function (node) { node.classList.remove("search-hit"); });
    var target = hit.turn !== undefined ? root.querySelector('[data-turn="' + hit.turn + '"]') : root.querySelectorAll(".term-line")[hit.row];
    if (!target) return;
    var turn = hit.turn !== undefined && state.transcript.turns[hit.turn];
    var text = turn ? [turn.prompt, turn.reply].join("\n") : target.textContent;
    if (text !== hit.text) { searchState.error = "内容已更新，请重新搜索"; updateSearchStatus(); return; }
    target.classList.add("search-hit");
    if (target.scrollIntoView) target.scrollIntoView({ block: "center", inline: "nearest" });
  }
  function revealSearchHit() {
    var f = searchState, hit = f.matches[f.index], id = state.sessionId, epoch = state.sessionEpoch;
    var revision = ++searchRevision;
    if (!hit) return;
    state.commandsOpen = false;
    if (hit.turn !== undefined) {
      state.pane = "record"; state.history.active = false; stopTerminalPoll();
      viewSession(); return;
    }
    state.pane = "screen";
    if (!hit.n) {
      state.history.active = false; startTerminalPoll(); viewSession(); return;
    }
    stopTerminalPoll(); f.busy = true; updateSearchStatus();
    api.history(id, null, hit.n).then(function (res) {
      if (!liveRequest(id, epoch) || revision !== searchRevision || searchState !== f) return;
      var snap = (res.snaps || [])[0];
      if (!snap || snap.n !== hit.n) throw writeError("history-unavailable", "这屏历史已不再保留，请重新搜索");
      historySeq++;
      state.history.active = true; state.history.view = historyView(snap); state.history.n = snap.n;
      state.history.stack = []; state.history.more = !!res.more; state.history.loading = false; state.history.error = ""; state.history.empty = false;
      f.busy = false; viewSession();
    }).catch(function (err) {
      if (!liveRequest(id, epoch) || revision !== searchRevision || searchState !== f) return;
      if (err.status === 401) { disconnected(); return; }
      f.busy = false; f.error = err.code === "history-unavailable" ? "这屏历史已不再保留，请重新搜索" : C.errorText(err); viewSession();
    });
  }

  function viewSession() {
    var session = currentSession();
    if (!session) { state.sessionId = ""; viewApp(); return; }
    var record = state.transcript;
    var hasApproval = awaitingPermission(session) || !!state.approval.status;
    // 审批处理完就回到画面：那是用户回到这个页面最想看到的东西。
    if (!hasApproval && state.pane === "approval") state.pane = "screen";

    /** 一个视图切换按钮。画面那一页带 2 秒轮询，切走时必须停掉。 */
    function tab(pane, label, ariaLabel, glyph, extraClass) {
      return el("button", {
        type: "button",
        class: extraClass,
        "aria-label": ariaLabel,
        "aria-pressed": state.pane === pane ? "true" : "false",
        "data-focus": pane,
        onClick: function () {
          var alreadyHere = state.pane === pane && !state.commandsOpen;
          state.commandsOpen = false;
          state.pane = pane;
          // 离开画面、或在历史页里再点「画面」，都回到当前屏：历史是画面的子视图，
          // 点「画面」的语义永远是「看现在」，不是「看我上次翻到的那一屏」。
          if (pane !== "screen" || state.history.active) {
            state.history.active = false;
            state.history.stack = [];
          }
          // 画面页自己会先拉一拍（见 `startTerminalPoll`），这里不再重复请求。
          if (pane === "screen") startTerminalPoll(); else stopTerminalPoll();
          rememberRoute(false);
          viewSession();
          if (alreadyHere && pane === "approval") {
            var heading = root.querySelector("#approval-title");
            if (heading) heading.focus({ preventScroll: true });
          }
        }
      }, [glyph, label]);
    }

    var tabs = el("div", { class: "session-tabs", role: "group", "aria-label": "会话视图" }, [
      tab("screen", "画面", "查看终端画面", icon("terminal", 16)),
      tab("record", "记录", "查看会话记录", icon("message", 16)),
      el("button", { type: "button", class: "session-search-trigger", "aria-label": "搜索终端与记录", "aria-pressed": searchState.open ? "true" : "false", onClick: toggleSearch }, [icon("search", 16)]),
      el("button", { type: "button", class: "screen-copy", "aria-label": "复制当前画面", onClick: function (event) { var f = root.querySelector(".terminal-frame"); copyOperation(f ? Array.prototype.map.call(f.querySelectorAll(".term-line"), function (row) { return row.textContent; }).join("\n") : terminalText(state.history.active ? state.history.view : state.terminal), event.currentTarget); } }, [icon("copy", 16), el("span", { class: "sr-only", text: "复制" })]),
      hasApproval ? tab("approval", state.approval.status === "done" ? "审批结果" : "待审批 1", "查看待审批操作", icon("shield", 16), "warn") : null,
      el("span", { title: session.server, text: (state.device || {}).permission === "read" ? "只读" : session.server })
    ]);
    var content;
    if (state.commandsOpen) content = commandPanel();
    else if (state.pane === "approval") content = approvalCard(session);
    else if (state.pane === "screen") content = viewScreen();
    else {
      var rows = [
        el("div", { class: "meta" }, [session.cwd ? el("code", { text: session.cwd }) : null, !session.connected ? el("span", { text: "终端已断开，显示上次记录。" }) : null]),
        record.turns.length ? el("p", { class: "notice", text: record.source === "live-candidate" ? "参考记录：来自远端唯一活跃的 Claude 会话，尚未绑定当前终端。核对当前任务请查看“画面”。" : "项目参考记录：来自该目录最近修改的 Claude 会话，可能属于其他终端。核对当前任务请查看“画面”。" }) : null,
        record.truncated && record.turns.length ? el("p", { class: "notice", text: "仅显示最近记录，完整内容请在电脑上查看。" }) : null,
        record.loading ? el("p", { class: "muted", role: "status", text: "正在读取会话记录…" }) : null
      ].concat(record.turns.map(turnNode), [
        !record.loading && !record.turns.length && !record.missing && !record.error ? el("p", { class: "muted", text: "这个会话里还没有对话。" }) : null,
        record.missing ? el("p", { class: "notice", text: missingText(record.missing) }) : null,
        record.error ? el("p", { class: "msg bad", role: "status", text: record.error + (record.detail ? "（" + record.detail + "）" : "") }) : null,
        !awaitingPermission(session) ? statusCard(session) : null
      ]);
      content = el("div", { class: "record-panel" }, [el("div", { class: "message-list", tabindex: 0, role: "region", "aria-label": "会话消息列表" }, rows), state.unread ? el("button", { type: "button", class: "new-messages", "data-focus": "latest", onClick: function () { state.unread = false; viewSession(); var list = root.querySelector(".message-list"); if (list) list.scrollTop = list.scrollHeight; } }, [icon("arrowDown", 15), "有新记录，点击查看"]) : null]);
    }
    // 指纹只决定「要不要重建外层」。画面内容**不进指纹**：帧更新走
    // `paintTerminal() → repaintTerminal()`，只换行不重建dom。
    // 若把 `terminal.seq` 放进来，5 秒一次的状态轮询会顺手把整页重建一遍，
    // 手指底下的画面节点就被换掉了——那正是要避免的卡顿。
    // 历史浏览要带编号与按钮状态：那一页的内容不是从帧增量来的。
    var screenPrint;
    if (state.history.active) {
      screenPrint = ["history", state.history.n, state.history.more, state.history.loading, state.history.error, state.history.empty, state.history.stack.length];
    } else {
      screenPrint = ["screen", state.terminal.error];
    }
    // 顶栏只放对话名：那里横向只剩不到 200px，再排两段两边都会被截断。
    var header = top({ back: backToSessions, backLabel: "返回会话列表", title: session.title || session.label });
    header.appendChild(el("button", { type: "button", class: "p1-more", "aria-label": "更多会话操作", "data-focus": "session-more", onClick: p1.menu }, ["更多"]));
    var terminalSequence = state.terminal.seq;
    show(screen([header, el("div", { class: "conversation" }, [offlineBanner(), tabs, searchState.open ? searchBar() : null, content])]), "session", JSON.stringify([state.offline, state.entry, (state.device || {}).permission, session, record, state.approval, state.pane, state.unread, state.commandsOpen, searchState, screenPrint]), function () {
      var liveFrame = root.querySelector(".live-panel .terminal-frame");
      if (liveFrame && state.terminal.seq !== terminalSequence) repaintTerminal(liveFrame, state.terminal);
      var hit = searchState.matches[searchState.index];
      if (searchState.open && !state.commandsOpen && !searchState.busy && !searchState.error && hit &&
        (hit.turn !== undefined ? state.pane === "record" : state.pane === "screen" && (hit.n ? state.history.active && state.history.n === hit.n : !state.history.active))) highlightSearchHit(hit);
    });
    rememberRoute(false);
  }


  /** 向电脑要这个会话的记录。手里的那份带着版本号一起去；读不成时手里的照旧留着。 */
  function loadTranscript() {
    var id = state.sessionId, epoch = state.sessionEpoch;
    if (!id || state.pane !== "record" || state.view !== "session") return Promise.resolve();
    // 搜索与轮询共享同一个在途读取，避免同一终端的旧回包覆盖新记录。
    if (state.readBusy.transcript) return state.readBusy.transcript;
    var job = api.transcript(id, state.transcript.rev).then(
      function (res) {
        // 等回包的这几秒里用户可能已经离开或者换了一个会话：过期的回包直接丢。
        if (!liveRequest(id, epoch) || !res) return;
        var record = state.transcript;
        if (res.status === "ready") {
          var key = C.sessionKeyOf(res.rev);
          // 远端换了新会话（比如在终端里 /clear 过）：手里的旧轮次不再接续，整份换成新的。
          var merged = key === record.sessionKey
            ? C.mergeTurns(record.turns, res.turns || [])
            : { turns: res.turns || [] };
          if (record.rev && record.rev !== res.rev && record.sessionKey === key && merged.changed) state.unread = true;
          if (record.sessionKey !== key) state.unread = false;
          record.sessionKey = key;
          record.rev = res.rev;
          record.source = res.source || "project-latest";
          record.turns = merged.turns;
          record.truncated = !!res.truncated || !!merged.pruned;
          record.missing = "";
          record.error = "";
          record.detail = "";
        } else if (res.status === "unavailable") {
          record.rev = ""; record.sessionKey = ""; record.turns = []; record.source = ""; state.unread = false;
          record.missing = res.reason || "not-found";
        } else if (res.status === "unchanged") {
          record.missing = "";
        }
        record.error = ""; record.detail = "";
        record.loading = false;
        paint();
      },
      function (err) {
        if (!liveRequest(id, epoch) || err.code === "aborted") return;
        if (err.status === 401) {
          disconnected();
          return;
        }
        if (err.code === "session-not-found") {
          // 电脑上已经没有这个终端了：下一轮状态会把它从列表里去掉，这里先回列表。
          state.sessions = state.sessions.filter(function (session) {
            return session.id !== id;
          });
          state.sessionId = "";
          viewApp();
          return;
        }
        state.transcript.loading = false;
        state.transcript.error = C.errorText(err);
        state.transcript.detail = err.detail || "";
        paint();
      }
    );
    state.readBusy.transcript = job;
    return job.then(function () { if (liveRequest(id, epoch) && state.readBusy.transcript === job) delete state.readBusy.transcript; });
  }

  var exitDialog = null, logoutAttempt = null;
  function openDevice() { if (p1) p1.reset(); activeOverlay = ""; rememberRoute(true, "device"); viewDevice(); }
  function backFromDevice() { if (routeDepth > 0) window.history.back(); else if (state.sessionId) viewSession(); else viewApp(); }
  function viewDevice() {
    var device = state.device || {};
    show(screen([top({ back: backFromDevice, backLabel: state.sessionId ? "返回会话" : "返回会话列表", title: "当前连接" }), el("div", { class: "device-page" }, [
      offlineBanner(), el("div", { class: "device-details" }, [
        el("div", { class: "computer-intro" }, [symbol("monitor"), el("div", { class: "grow" }, [el("h1", { title: state.computer, text: state.computer || "我的电脑" }), el("p", { class: "note", text: state.offline ? "暂时离线" : "已连接" })])]),
        el("dl", { class: "kv" }, [kv("连接方式", state.entry === "lan" ? "同一网络直连" : "外网连接"), kv("此设备", device.name || "当前浏览器"), kv("访问权限", C.permissionLabel(device.permission)), kv("有效期", "7 天 · 自动续期")]),
        panSetting(), appearanceSetting()
      ]),
      el("div", { class: "device-controls" }, [handoffCard(), el("p", { class: "security" }, [icon("shield", 16), "密钥留在电脑，可随时撤销访问。"]), el("button", { type: "button", class: "btn danger logout", "data-focus": "logout", onClick: confirmLogout }, [icon("power", 17), "退出此设备"])])
    ])]), "device", JSON.stringify([state.offline, state.entry, state.computer, device, state.lan, state.handoffError, !!state.handoffPending, state.panMode, state.appearance]));
    rememberRoute(false);
  }

  function appearanceSetting() {
    function choices(kind, values) {
      return el("div", { class: "appearance-choices", role: "group", "aria-label": kind === "material" ? "界面材质" : "明暗模式" }, values.map(function (item) {
        var selected = state.appearance[kind] === item.value;
        return el("button", {
          type: "button", "aria-pressed": selected ? "true" : "false", "data-focus": kind + ":" + item.value,
          onClick: function () { saveAppearance(kind === "material" ? item.value : null, kind === "mode" ? item.value : null); }
        }, [item.label]);
      }));
    }
    return el("section", { class: "appearance-setting", "aria-label": "手机外观" }, [
      el("div", { class: "appearance-row" }, [el("b", { text: "界面材质" }), choices("material", [{ value: "glass", label: "柔光玻璃" }, { value: "classic", label: "经典" }])]),
      el("div", { class: "appearance-row" }, [el("b", { text: "明暗模式" }), choices("mode", [{ value: "light", label: "浅色" }, { value: "dark", label: "深色" }, { value: "auto", label: "自动" }])]),
      el("p", { class: "appearance-note", text: "外观设置仅保存在此手机。" })
    ]);
  }

  /** 设置里的「画面翻页」：手势 / 工具条，默认手势。 */
  function panSetting() {
    return el("div", { class: "pan-setting" }, [
      el("div", { class: "section" }, [el("h2", { text: "画面翻页" }), el("small", { text: "默认手势" })]),
      el("div", { class: "pan-choices" }, [
        panChoice("swipe", "手势", "上下滑动画面，不占地方"),
        panChoice("bar", "工具条", "画面下方两个按钮，看得见")
      ])
    ]);
  }

  function panChoice(mode, title, detail) {
    return el(
      "button",
      {
        type: "button",
        "aria-pressed": state.panMode === mode ? "true" : "false",
        onClick: function () { savePanMode(mode); }
      },
      [el("b", { text: title }), el("small", { text: detail })]
    );
  }
  function closeExit() {
    if (!exitDialog) return;
    var dialog = exitDialog; exitDialog = null;
    dialog.remove();
    var trigger = root.querySelector(".logout"); if (trigger) trigger.focus({ preventScroll: true });
  }
  function confirmLogout() {
    if (exitDialog) return;
    openOverlay(confirmLogout);
    var cancel = el("button", { type: "button", class: "btn outline", text: "保留连接", onClick: dismissOverlay });
    var confirm = el("button", { type: "button", class: "btn primary", text: "确认退出", onClick: logout });
    exitDialog = el("dialog", { class: "exit-dialog", role: "alertdialog", "aria-modal": "true", "aria-labelledby": "exit-title", "aria-describedby": "exit-description", onCancel: function (event) { event.preventDefault(); if (!logoutAttempt) dismissOverlay(); }, onKeyDown: function (event) {
      if (event.key === "Escape") { event.preventDefault(); if (!logoutAttempt) dismissOverlay(); }
      if (event.key === "Tab" && !logoutAttempt && document.activeElement === (event.shiftKey ? cancel : confirm)) { event.preventDefault(); (event.shiftKey ? confirm : cancel).focus(); }
    }, onClick: function (event) {
      if (event.target !== exitDialog || logoutAttempt) return;
      var rect = exitDialog.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dismissOverlay();
    } }, [el("h2", { id: "exit-title", text: "退出当前设备？" }), el("p", { id: "exit-description", text: "电脑任务继续运行。此手机再次访问需重新扫码。" }), el("p", { class: "logout-feedback", role: "status", hidden: true }), el("div", { class: "dialog-actions" }, [cancel, confirm])]);
    document.body.appendChild(exitDialog);
    if (typeof exitDialog.showModal === "function") exitDialog.showModal();
    else exitDialog.setAttribute("open", "");
    cancel.focus();
  }
  function logout(event) {
    if (!exitDialog || logoutAttempt) return;
    var attempt = { token: state.token };
    var confirm = event.currentTarget, cancel = exitDialog.querySelector(".btn.outline");
    var feedback = exitDialog.querySelector(".logout-feedback");
    logoutAttempt = attempt;
    cancel.disabled = confirm.disabled = true;
    feedback.hidden = false;
    feedback.classList.remove("bad");
    feedback.textContent = "正在请电脑撤销访问…";
    api.logout().then(function () { finishLogout(attempt); }, function (err) {
      if (logoutAttempt !== attempt || state.token !== attempt.token) return;
      if (err.status === 401) { finishLogout(attempt); return; }
      logoutAttempt = null;
      cancel.disabled = confirm.disabled = false;
      feedback.classList.add("bad");
      feedback.textContent = "未能确认退出，请检查连接后重试。";
      confirm.focus({ preventScroll: true });
    });
  }

  function finishLogout(attempt) {
    if (logoutAttempt !== attempt || state.token !== attempt.token) return;
    logoutAttempt = null;
    abandonReads(); stopPolling(); stopTerminalPoll(); forgetToken(); state.device = null; state.sessionId = ""; closeExit();
    viewState("已退出此设备", "重新连接时，请从电脑侧栏扫码。");
  }


  /** 重画当前页面；内容没变时 show() 会直接跳过。 */
  function paint() {
    if (tabletSidebar) updateSessionList();
    if (state.view === "app") viewApp();
    else if (state.view === "session") viewSession();
    else if (state.view === "device") viewDevice();
  }

  // ── 轮询 ────────────────────────────────────────────────
  // 排一次 setTimeout，回调里无论成败再排下一次；页面不可见时不排。
  function poll() {
    stopPolling();
    if (document.visibilityState === "hidden") return;
    var jobs = [
      readState().then(
        function (data) {
          if (!state.token) return;
          state.offline = false;
          applyState(data);
          paint();
        },
        function (err) {
          if (!state.token || err.code === "aborted") return;
          if (err.status === 401) {
            disconnected();
            return;
          }
          state.offline = true;
          paint();
        }
      )
    ];
    // 停在会话页上时，每一轮顺带把记录也续上（读不成不拖累状态那一半）。
    if (state.view === "session" && state.pane === "record") jobs.push(loadTranscript());
    Promise.all(jobs).then(scheduleNextPoll);
  }

  /** 令牌已失效（过期 / 被撤销 / 换了入口）：没有东西可以再续，停下来告诉他。 */
  function disconnected() {
    if (logoutAttempt) { finishLogout(logoutAttempt); return; }
    abandonReads();
    stopPolling();
    stopTerminalPoll();
    forgetToken();
    state.device = null;
    viewState("此设备已断开", "设备的连接已失效或已在电脑端被撤销。要继续使用，请从电脑重新扫码配对。");
  }

  function scheduleNextPoll() {
    stopPolling();
    if (state.token && document.visibilityState !== "hidden") {
      state.timer = setTimeout(poll, POLL_MS);
    }
  }

  function stopPolling() {
    clearTimeout(state.timer);
    state.timer = 0;
  }

  function restoreRoute(route) {
    if (!route || route.ccBridgeMobile !== true || route.view === "app") {
      if (state.sessionId) closeSession();
      else viewApp();
      return;
    }
    if (route.sessionId && state.sessionId !== route.sessionId) {
      if (!state.sessions.some(function (session) { return session.id === route.sessionId; })) { closeSession(); return; }
      openSession(route.sessionId, true);
    }
    if (route.view === "device") { p1.reset(); viewDevice(); return; }
    if (route.view !== "session" || !currentSession()) { closeSession(); return; }
    var panel = route.panel || "";
    var wasHistory = state.history.active;
    state.pane = ["screen", "record", "approval"].indexOf(route.pane) >= 0 ? route.pane : "screen";
    state.commandsOpen = panel === "commands";
    state.keys.open = panel === "keys";
    state.history.active = panel === "history" && state.pane === "screen";
    if (state.pane === "screen" && !state.history.active) startTerminalPoll();
    else stopTerminalPoll();
    viewSession();
    if (state.pane === "record") loadTranscript();
    if (state.history.active && !wasHistory) loadHistory(null);
  }

  window.addEventListener("popstate", function (event) {
    if (!state.token) return;
    var route = event.state, overlay = route && overlayRoutes[route.overlay];
    p1.close(); p2.close(); closeExit(); activeOverlay = "";
    routeDepth = route && route.ccBridgeMobile === true && Number.isSafeInteger(route.depth) ? route.depth : 0;
    restoringRoute = true;
    try {
      restoreRoute(route);
      if (overlay && overlay.token === state.token && (!overlay.sessionId || overlay.sessionId === state.sessionId && currentSession())) { activeOverlay = route.overlay; overlay.reopen(); }
    } finally { restoringRoute = false; }
    rememberRoute(false);
    var after = afterOverlayDismiss; afterOverlayDismiss = null;
    if (after && after.token === state.token) after.run();
  });

  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") {
      stopPolling();
      // 画面的链不在这里停：`terminalBeat` 自己在后台跳过请求、只续拍（停了就再也起不来）。
    } else if (state.token) {
      poll();
      // 回到前台立刻拉一帧：在后台待了多久不知道，手里这一屏可能已经很旧了。
      if (state.view === "session" && state.pane === "screen") startTerminalPoll();
    }
  });

  // ── 启动 ────────────────────────────────────────────────
  function boot() {
    stopPolling();
    applyAppearance();
    state.token = loadToken();
    var hash = C.parseHash(window.location.hash);
    // 带着交接票从外网页面跳过来的：这一侧多半还没有令牌，先凭票领一枚。
    if (hash.handoff) {
      startHandoffRedeem(hash.handoff);
      return;
    }
    if (!state.token) {
      if (hash.code) startConfirm(hash.code);
      else viewNeedScan();
      return;
    }
    viewLoading();
    readState().then(
      function (data) {
        // 地址栏里还带着配对码（这台手机本来就配对过，又扫了一次）：令牌有效就直接用，
        // 片段顺手抹掉，免得它留在历史记录里。
        if (hash.code) window.history.replaceState(null, "", window.location.pathname);
        state.offline = false;
        applyState(data);
        viewApp();
        poll();
      },
      function (err) {
        if (err.status === 401) {
          // 令牌已失效（过期、被撤销、入口换了）：先扔掉它。手上有码就接着配对；
          // 之前是配对过的，要说清楚是连接断了，而不是把它当成第一次来。
          var pairedBefore = !!state.token;
          forgetToken();
          var hash = C.parseHash(window.location.hash);
          if (hash.code) {
            startConfirm(hash.code);
          } else if (pairedBefore) {
            viewState(
              "此设备已断开",
              "设备的连接已失效或已在电脑端被撤销。要继续使用，请从电脑重新扫码配对。"
            );
          } else {
            viewNeedScan();
          }
          return;
        }
        if (err.code !== "aborted") viewOffline(err);
      }
    );
  }

  // Use the visual viewport so a mobile toolbar or keyboard never pushes controls below the screen.
  window.addEventListener("resize", function () { syncTabletWorkspace(); measureCompose(); });
  if (window.visualViewport) {
    var viewport = window.visualViewport;
    var fitViewport = function () {
      // 把缩放后的 CSS 高度还原为布局尺度；平移偏移不等于键盘遮挡。
      var scale = viewport.scale || 1, height = viewport.height * scale;
      var offset = Math.abs(scale - 1) > 0.01 ? 0 : viewport.offsetTop;
      document.documentElement.style.setProperty("--app-height", Math.round(height) + "px");
      // 软键盘弹出时 iOS 只缩视觉视口、布局视口不动 ⇒ `position:fixed;bottom:0` 的元素
      // 会被键盘盖住。两者之差就是键盘占掉的高度，把输入条按它顶上去。
      // Android（键盘会让布局视口一起缩）算出来是 0，不影响。
      var covered = Math.max(
        0,
        Math.round(document.documentElement.clientHeight - height - offset)
      );
      document.documentElement.style.setProperty("--compose-bottom", covered + "px");
      // 键盘一开一合，输入条的可视高度也变了，留白跟着重量一次。
      measureCompose();
    };
    viewport.addEventListener("resize", fitViewport);
    viewport.addEventListener("scroll", fitViewport);
    fitViewport();
  }
  // 画面翻页用的滑动手势：绑一次到 `#app`，靠委托找 `.terminal-frame`。
  // 不绑在画面元素上——它每 2 秒被 `paint()` 重建一次，绑上去第一帧之后就失效了。
  attachTerminalSwipe(root);
  boot();
})();
