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
  var APPEARANCE_KEY = "ccBridge.mobileAppearance";
  /** 轻触不滚动，横滑留给宽行；每 28px 竖滑对应一格电脑滚轮。 */
  var SWIPE_STEP = 28, SWIPE_SLOP = 10, SWIPE_RATIO = 1.2;
  /** 一个远端翻页请求最多合并八格。 */
  var WHEEL_MAX_STEPS = 8;

  var state = {
    token: "", sessionEpoch: 0, frameRequest: 0, composing: false, commandsOpen: false, inputExpanded: false, commandSearch: "", commandPending: null, commandScrollTop: 0, digits: false,
    writeQueues: {}, readBusy: {}, drafts: Object.create(null),
    computer: "",
    device: null,
    /** 手里这枚令牌是为哪个入口发的：`tunnel`（外网）或 `lan`（局域网直连）。 */
    entry: "",
    /** 电脑的局域网地址；只有经外网入口连着、且电脑开了直连时才有。 */
    lan: null,
    sessions: [],
    /** AI 最近一步电脑操作 `{app,title,active,running}`；近期没有就是 null。 */
    desktop: null,
    /** 「电脑操作」页的内容。`images` 按 deskKey() 存截图地址，取失败存空串。 */
    desk: freshDesk(),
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
    /** 手指仍按在画面上时，不自动结束本地回看。 */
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
    history: freshHistory(),
    appearance: loadAppearance()
  };
  var searchState = freshSearch();
  var searchRevision = 0;
  var selectionDeferred = false;
  var activeViewTransition = null;
  var motionRevision = 0;
  var terminalTabNavigation = false;
  var touchMode = false, touchIdentity = "", touchMessage = "", touchGeneration = 0;
  // 手指按住目标时先不换画面：整屏重建会把手底下的行摘掉，点按还没发就没了。
  var touchHolding = false, touchPaintPending = false, touchShowPending = null, touchRetryTimer = 0;
  // 键盘网格的当前位置；只记行列，不记节点，重绘后按它找回。
  var touchFocus = null;
  // 默认竖滑只滚本地；开启后同一次竖滑发送远端滚轮（Claude Code 全屏靠它翻会话）。
  var touchWheel = false;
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

  function freshDesk() { return { steps: null, control: true, images: Object.create(null), busy: false, error: "" }; }
  function freshHistory() {
    return { active: false, view: C.emptyTerminal(), n: 0, stack: [], more: true, loading: false, error: "", empty: false, pending: 0, fetched: false, cacheVersion: "", trimmed: false };
  }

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

  var latency = C.createLatencyMonitor();
  var interactiveUntil = 0;
  var live = C.createLiveTransport({
    createSocket: typeof window.WebSocket === "function" ? function (path) {
      var url = new URL(path, window.location.href); url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      return new window.WebSocket(url.href);
    } : null,
    getFrame: function () { return state.terminal; },
    onTiming: function (ms) { latency.sample(ms); syncConnectionTiming(); },
    onFrame: function (frame) {
      if (C.applyFrame(state.terminal, frame, ++state.frameRequest)) {
        state.terminal.error = ""; state.lastFrameAt = Date.now(); state.quietPolls = 0; paintTerminal();
      }
    },
    onState: function (open) {
      // 实时通道恢复就把「连接中断」擦掉：静止画面不会再有任何内容变化，
      // 光靠 WS 推帧永远等不到那次重画，错误会一直挂到切会话。
      if (open && state.terminal.error) { state.terminal.error = ""; paint(); }
      if (state.view === "session" && state.pane === "screen") scheduleTerminalBeat(0);
    }
  });
  var api = C.createApi({
    transport: live,
    onTiming: function (ms) { latency.sample(ms); syncConnectionTiming(); },
    fetchFn: function (path, init) {
      return window.fetch(path, init);
    },
    getToken: function () {
      return state.token;
    }
  });
  function phoneSheet() {
    var height = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--app-height")) || window.innerHeight;
    return window.innerWidth < 768 || height <= 500;
  }
  function canAnimateSheet(panel) {
    return panel.open && typeof panel.animate === "function" && document.visibilityState !== "hidden" &&
      !(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  }
  function dismissSheet(panel, dismiss) {
    if (panel && panel.classList.contains("sheet-leaving")) return;
    if (!panel || !canAnimateSheet(panel)) { dismiss(); return; }
    var style = getComputedStyle(panel);
    var transform = style.transform === "none" ? "" : style.transform, opacity = style.opacity;
    var exit = phoneSheet() ? "translateY(24px)" : "translateX(18px)";
    panel.classList.add("sheet-leaving");
    panel.inert = true;
    panel.animate([{ transform: transform || "none", opacity: opacity }, { transform: transform + " " + exit, opacity: 0 }],
      { duration: 140, easing: "ease-out", fill: "forwards" }).onfinish = function () {
      // System Back can remove this panel before its exit finishes.
      if (panel.isConnected && panel.open) dismiss();
    };
  }
  function bindMobileSheet(panel, dismiss) {
    var gesture = null, settleClick = false, settling = null;
    function setExpanded(expanded) {
      panel.classList.toggle("sheet-expanded", !!expanded);
      var grab = panel.querySelector(".p1-grab");
      if (grab) {
        grab.setAttribute("aria-expanded", expanded ? "true" : "false");
        grab.setAttribute("aria-label", expanded ? "收起到底部面板" : "展开底部面板");
      }
    }
    var grab = panel.querySelector(".p1-grab");
    var body = panel.querySelector(".p1-body,.p2-body,.commands-list");
    if (grab) setExpanded(panel.classList.contains("sheet-expanded"));
    // The panel is not in the document yet, so this has to target it directly.
    applySheetMode(panel, sheetMode());
    function geometry() {
      var expanded = panel.classList.contains("sheet-expanded"), height = panel.getBoundingClientRect().height;
      if (expanded) panel.classList.remove("sheet-expanded");
      var base = expanded ? panel.getBoundingClientRect().height : height;
      if (expanded) panel.classList.add("sheet-expanded");
      return { expanded: expanded, height: height, base: base,
        max: Math.max(height, parseFloat(getComputedStyle(panel).maxHeight) || base) };
    }
    function slide(offset) { return "translateY(" + offset + "px)"; }
    function clearTravel(scrollTop) {
      panel.style.transform = ""; panel.style.height = "";
      if (body && scrollTop != null) body.scrollTop = scrollTop;
    }
    function stopSettling() {
      if (!settling) return;
      settling.onfinish = null; settling.cancel(); settling = null;
      clearTravel();
    }
    function settle(size, expanded, offset, scrollTop) {
      setExpanded(expanded);
      var target = expanded ? size.max : size.base;
      var height = Math.max(size.height, target, parseFloat(panel.style.height) || 0);
      var from = offset - (size.max - height), to = height - target;
      if (!canAnimateSheet(panel) || Math.abs(from - to) < 1) { clearTravel(scrollTop); return; }
      panel.classList.add("sheet-interacted");
      panel.style.height = height + "px";
      panel.style.transform = slide(to);
      settling = panel.animate([{ transform: slide(from) }, { transform: slide(to) }],
        { duration: 180, easing: "cubic-bezier(.16,1,.3,1)" });
      settling.onfinish = function () {
        settling = null;
        if (!panel.classList.contains("sheet-leaving")) clearTravel(scrollTop);
      };
    }
    panel.addEventListener("click", function (event) {
      if (settleClick) { settleClick = false; return; }
      if (event.target !== panel || gesture) return;
      var bounds = panel.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) dismiss();
    });
    panel.addEventListener("pointerdown", function (event) {
      if (event.button !== 0 || event.isPrimary === false || panel.classList.contains("sheet-leaving") || !phoneSheet() ||
          !event.target.closest(".p1-header,.p1-grab") || event.target.closest("button:not(.p1-grab)")) return;
      stopSettling();
      var size = geometry();
      gesture = { id: event.pointerId, y: event.clientY, delta: 0, dragged: false, grew: false, started: performance.now(),
        grab: !!event.target.closest(".p1-grab"), scroll: body ? body.scrollTop : 0, size: size, offset: size.max - size.height };
      if (panel.setPointerCapture) panel.setPointerCapture(event.pointerId);
    });
    panel.addEventListener("pointermove", function (event) {
      if (!gesture || gesture.id !== event.pointerId) return;
      gesture.delta = event.clientY - gesture.y;
      if (!gesture.dragged) {
        if (Math.abs(gesture.delta) < 4) return;
        gesture.dragged = true; panel.classList.add("sheet-interacted");
      }
      var size = gesture.size, limit = size.expanded ? size.max - size.base : size.max;
      var restingOffset = size.max - size.height;
      gesture.offset = Math.max(0, Math.min(limit, restingOffset + gesture.delta));
      // Only an upward drag needs the taller layout. Growing on a short downward drag clamps a scrolled list.
      if (!gesture.grew && gesture.offset < restingOffset) {
        gesture.grew = true; panel.style.height = size.max + "px";
      }
      panel.style.transform = slide(gesture.offset - (gesture.grew ? 0 : restingOffset));
    });
    function release(event) {
      if (!gesture || gesture.id !== event.pointerId) return;
      var active = gesture, delta = active.delta, elapsed = Math.max(1, performance.now() - active.started);
      var size = active.size;
      gesture = null;
      if (panel.hasPointerCapture && panel.hasPointerCapture(event.pointerId)) panel.releasePointerCapture(event.pointerId);
      if (panel.classList.contains("sheet-leaving")) return;
      if (event.type !== "pointerup") {
        clearTravel(active.scroll);
        return;
      }
      if (active.grab || active.dragged) {
        // The captured release may land above the shorter sheet, where the synthetic click looks like a backdrop tap.
        settleClick = true;
        window.setTimeout(function () { settleClick = false; }, 0);
      }
      if (active.grab && Math.abs(delta) <= 8) settle(size, !size.expanded, active.offset);
      else if (delta < -40) settle(size, true, active.offset);
      else if (delta > 40 && size.expanded) settle(size, false, active.offset);
      else if (!size.expanded && (delta > 90 || delta > 28 && delta / elapsed > .65)) dismiss();
      else if (active.dragged) settle(size, size.expanded, active.offset, active.grew ? active.scroll : undefined);
    }
    panel.addEventListener("pointerup", release);
    panel.addEventListener("pointercancel", release);
    panel.addEventListener("lostpointercapture", release);
    if (grab) {
      // Keyboard and assistive activation still arrive as a click with no pointer detail.
      grab.addEventListener("click", function (event) {
        if (event.detail !== 0) return;
        event.preventDefault();
        if (panel.classList.contains("sheet-leaving")) return;
        stopSettling();
        var size = geometry();
        settle(size, !size.expanded, size.max - size.height);
      });
    }
  }

  var p1 = window.CCBP1({
    state: state, el: el, icon: icon, api: api, operationId: newOperationId, errorText: C.errorText,
    sheetInteractions: bindMobileSheet,
    dismissSheet: dismissSheet,
    currentSession: currentSession, render: paint, openSession: openSession, closeSession: backToSessions,
    disconnected: disconnected, syncCompose: syncCompose, measureCompose: measureCompose, copy: copyOperation,
    refreshSessions: refreshSessions,
    notifications: function () { p2.open(); },
    readerLayout: syncReaderControls,
    // 折行开关会改变行级渲染（画线行换成一条边），只切 body class 不能重造已经画好的行：
    // 关掉折行后那些空 `.term-rule` 会一直留着，原文再也回不来。这里按当前折行状态重画一次。
    readerRepaint: function () {
      var frame = root.querySelector(".terminal-frame");
      if (!frame) return;
      var h = state.history, top = frame.scrollTop;
      frame.__restoring = true;
      repaintTerminal(frame, h.active && h.view.rows ? h.view : state.terminal);
      frame.scrollTop = h.active ? top : frame.scrollHeight;
      frame.__top = frame.scrollTop;
      window.requestAnimationFrame(function () { frame.__restoring = false; });
    },
    touchStatus: touchStatus, toggleTouch: toggleTouch, stopTouch: function () { if (touchMode) toggleTouch(); },
    remoteScroll: function (direction) { closeHistory(); queueWheel(direction, 3); },
    openKeys: function () { state.keys.open = true; state.inputExpanded = true; rememberRoute(true); syncCompose(); },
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
    sheetInteractions: bindMobileSheet,
    dismissSheet: dismissSheet,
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
    if (id.length <= 128 && state.sessions.some(function (session) { return session.id === id; })) openSession(id, false, true);
    else {
      notificationNotice = "通知关联的会话已关闭或不可访问，请从列表选择其他会话。";
      // 会话已经不在了：只 `viewApp()` 会把 sessionId、全屏阅读的 body 类与 history 路由
      // 都留在原地，顶栏、会话 tab 和侧栏可能仍按「还在会话里」隐身，用户连列表都挑不动。
      closeSession();
    }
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
  function abandonReads() { stopTouch(); state.sessionEpoch++; state.readBusy = {}; api.cancelReads(); }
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
      ccBridgeMobile: true, view: view || (state.view === "device" || state.view === "desktop" ? state.view : state.sessionId ? "session" : "app"), sessionId: state.sessionId || "", pane: state.pane,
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
    notificationStateReady = false; state.desktop = null; state.desk = freshDesk();
    afterOverlayDismiss = null;
    activeOverlay = ""; overlayRoutes = Object.create(null);
    if (p1) p1.clear();
    if (p2) p2.clear();
    state.token = ""; latency.reset(); live.close();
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
    chevronDown: "M6 9l6 6 6-6",
    expand: "M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5",
    more: "M5 12h.01M12 12h.01M19 12h.01",
    folder: "M3 7h7l2-3h9v16H3z",
    type: "M4 19 10 5l6 14M6 15h8M18 11h5M20.5 8v6",
    scroll: "M8 4v16m-4-4 4 4 4-4M16 20V4m-4 4 4-4 4 4",
    edit: "m4 16 12-12 4 4L8 20H4zM13 7l4 4",
    refresh: "M20 7v5h-5M4 17v-5h5M6 7a7 7 0 0 1 11-2l3 3M4 16l3 3a7 7 0 0 0 11-2",
    hand: "M8 13V5a2 2 0 0 1 4 0v6-3a2 2 0 0 1 4 0v3-1a2 2 0 0 1 4 0v6a6 6 0 0 1-6 6h-1a6 6 0 0 1-5-3l-4-6a2 2 0 0 1 3-2l1 2",
    keyboard: "M2 6h20v12H2zM6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10",
    bell: "M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4",
    // 文件列表里的普通文件：列表项要能和目录一眼分开，共用 folder 就只剩副标题在区分。
    file: "M6 2h9l3 3v17H6zM15 2v3h3"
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
    // 按住点按目标期间整页重建同样会摘掉手指下的节点；只留最后一次，抬手后再提交。
    if (touchHolding) { touchShowPending = [node, view, fingerprint, afterCommit]; return; }
    var renderRevision = ++motionRevision;
    if (activeViewTransition && typeof activeViewTransition.skipTransition === "function") activeViewTransition.skipTransition();
    activeViewTransition = null;
    var sameView = state.view === view;
    var previousMotion = state.motionKey ? state.motionKey.split("|") : [];
    var wasOffline = !!root.querySelector(".offline-banner:not([hidden])");
    var nextMotionKey = [view, state.sessionId, state.pane].join("|");
    if (view === "session" && state.view === view && nextMotionKey === state.motionKey && contentSelection()) {
      selectionDeferred = true;
      syncCompose();
      return;
    }
    var animate = nextMotionKey !== state.motionKey;
    var motionDirection = "forward";
    if (previousMotion.length) {
      if ((previousMotion[0] === "session" && view === "app") ||
        ((previousMotion[0] === "device" || previousMotion[0] === "desktop") && (view === "session" || view === "app"))) {
        motionDirection = "back";

      } else if (previousMotion[0] === view && previousMotion[2] !== state.pane) {
        motionDirection = "crossfade";
      }
    }
    var reduceMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    var canTransition = animate && node && root.querySelector(".screen") && !reduceMotion && typeof document.startViewTransition === "function";
    // `.terminal-frame` 也在里面：外层重建（切页、状态轮询）时它会被搬进新树，
    // 滚动位置不带过去就会跳回顶部。帧更新本身不走这里（见 `paintTerminal`）。
    var oldList = root.querySelector(".desk-list,.message-list,.session-list,.approval-detail-list,.terminal-frame,.commands-list");
    if (oldList) state.scrollOffsets[oldList.className] = oldList.scrollTop;
    var focused = document.activeElement;
    var focusKey = sameView && root.contains(focused) ? focused.getAttribute("data-focus") : "";
    // 整页重绘前记下键盘是否在触控网格里；重建后按行列把焦点接回去。
    var restoreTouchFocus = !!touchMode && !!touchFocus && !!focused &&
      !!(focused.closest && focused.closest(".terminal-touch-grid"));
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
      var list = root.querySelector(".desk-list,.message-list,.session-list,.approval-detail-list,.terminal-frame,.commands-list");
      if (list) {
        list.__restoring = true; list.scrollTop = state.scrollOffsets[list.className] || 0;
        window.requestAnimationFrame(function () { list.__restoring = false; });
      }
      if (heading && (!previousHeading || heading.id !== previousHeading.id)) {
        heading.focus({ preventScroll: true });
      } else if (focusKey && !root.contains(document.activeElement)) {
        var targets = root.querySelectorAll("[data-focus]");
        for (var i = 0; i < targets.length; i++) if (targets[i].getAttribute("data-focus") === focusKey) targets[i].focus({ preventScroll: true });
      }
      if (restoreTouchFocus && touchMode && touchFocus) {
        var nextGrid = root.querySelector(".terminal-touch-grid");
        if (nextGrid && !nextGrid.contains(document.activeElement)) focusTouchCell(nextGrid, touchFocus.row, touchFocus.column, false);
      }
      // 输入条在 `#app` 之外，`replaceChildren` 管不到它：页面换了要跟着显示/收起。
      // 这里是**所有页面渲染的唯一出口**，所以放这一处就够（`state.view` 在上一行已更新）。
      syncCompose(); syncConnectionTiming();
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
        el("span", { class: "connection-label", text: connectionLabel() }), icon("chevronRight", 13)
      ])])
    ]);
  }
  function connectionLabel() {
    if (state.offline) return "离线";
    var timing = latency.status(), base = state.entry === "lan" ? "直连" : "已连接";
    return base + (timing ? " · " + (timing.ms >= 1000 ? (timing.ms / 1000).toFixed(1) + "s" : timing.ms + "ms") : "");
  }
  function syncConnectionTiming() {
    var button = root.querySelector(".connection-status"); if (!button) return;
    var timing = latency.status(), slow = !state.offline && timing && timing.slow;
    button.querySelector(".connection-label").textContent = connectionLabel();
    button.classList.toggle("warn", !!state.offline || !!slow);
    button.classList.toggle("ok", !state.offline && !slow);
    button.title = (slow ? "网络较慢。" : "") + "显示网络往返；终端画面延迟还取决于电脑处理速度";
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
        if (!info || typeof info !== "object") {
          // 中间页偶尔会返回成功状态和空正文；这里明确给出重试，避免渲染异常后卡在加载页。
          viewOffline({ code: "unreachable" });
          return;
        }
        viewConfirm(info, code, "");
      },
      viewOffline
    );
  }

  function wechatOpenHint() {
    var ua = navigator.userAgent || "";
    if (!/MicroMessenger/i.test(ua)) return "";
    return /iPhone|iPad|iPod/i.test(ua)
      ? "微信内打开了连接页。点右上角菜单，选择「在 Safari 中打开」，再完成连接。"
      : "微信内打开了连接页。点右上角菜单，选择「在浏览器中打开」，再完成连接。";
  }

  function viewConfirm(info, code, errorMessage) {
    var approve = info.defaultPermission !== "read";
    var openHint = wechatOpenHint();
    // 电脑只对拿着有效码的人报主机名；码过期或不对时是空串，别让页面上出现一行空白。
    var computerName = info.computerName || "这台电脑";
    show(screen([top({ status: false }), el("div", { class: "confirm-page" }, [
      el("div", { class: "confirm-intro" }, [symbol("monitor"), el("h1", { text: "连接到这台电脑" }), el("div", { class: "computer" }, [el("b", { title: computerName, text: computerName }), el("small", { text: "CC Bridge" })]), openHint ? el("p", { class: "note", text: openHint }) : null]),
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
    state.desktop = data.desktop || null;
    if (state.view === "desktop") loadDesktop();
    if (notificationTarget && ["app", "session", "device", "desktop"].indexOf(state.view) >= 0) consumeNotification();
    var current = currentSession();
    if (current && awaitingPermission(current)) {
      var id = (current.agent || {}).approvalId || "";
      if (state.approval.approvalId !== id || state.approval.sessionId !== current.id ||
          (!id && state.approval.status === "done" && (!previous || !awaitingPermission(previous) || current.agent.msg !== state.approval.operation))) {
        state.approval = { status: "", action: "", error: "", sessionId: current.id, approvalId: id };
      }
    }
    // 电脑端关掉了手机正看着的会话：走完整清理（停轮询/实时通道、弃掉在途读取、关浮层），
    // 不能只清 sessionId——否则轮询会一直重连不存在的会话，在途读取还可能回写旧画面。
    if (!current && previous && state.sessionId === previous.id) { closeSession(); return; }
    if (current && previous && previous.connected !== current.connected) {
      if (!current.connected) {
        stopTerminalPoll(); abandonReads(); resetWheelState();
        state.terminal = C.emptyTerminal(); state.history = freshHistory();
      } else if (state.view === "session" && state.pane === "screen") {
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
    var pending = awaitingPermission(session);
    var status = info.text ? el("span", { class: "state " + info.tone + (pending ? " session-pending" : ""), text: info.text }) : null;
    // 标签名通常就是机器名（同机多开时才是「公司 2」），再写一遍机器名只剩噪音。
    var machine = session.server && session.label.indexOf(session.server) !== 0 ? el("small", { text: session.server }) : null;
    return el("button", { type: "button", class: "session", "aria-current": session.id === state.sessionId ? "true" : null, "data-focus": "session:" + session.id, onClick: function () { openSession(session.id, false, state.filter === "pending"); } }, [
      el("span", { class: "session-symbol" }, [icon("terminal", 21)]), el("span", { class: "grow" }, [
        sessionHeading(session), pending ? status : null, machine, session.cwd ? el("code", { text: session.cwd }) : null,
        pending ? null : status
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
    var strip = host.querySelector(".desk-strip"), step = state.desktop;
    strip.hidden = !step;
    if (step) {
      strip.querySelector("b").textContent = step.active ? "AI 正在操作电脑" : "AI 刚才操作过电脑";
      strip.querySelector("small").textContent = appName(step.app) + "：" + step.title;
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
      !state.handoffError ? el("p", { class: "note", text: state.offline ? "当前连接中断，恢复后才能切换。" : "手机与电脑需在同一 Wi-Fi。" }) : null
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
        // 跳转被接受后这份文档随即卸载，定时器不会执行；留在原地就说明导航被拦了
        //（HTTPS 外页跳 HTTP 直连地址、PWA 独立窗口）或地址压根没打开。必须自己解除 pending：
        // 留着一个永不清空的 pending，按钮会永久 disabled，之后每次点击都在 `startHandoff`
        // 开头静默 return——用户看到的就是「点了没反应」，且只能靠刷新恢复。
        setTimeout(function () {
          if (!currentAttempt()) return;
          state.handoffPending = null;
          state.handoffError = "没能打开直连地址。请确认手机和电脑连在同一个 Wi-Fi，再试一次。";
          paint();
        }, 1200);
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
    return el("div", { class: "sessions-page" }, [offlineBanner(), el("div", { class: "section" }, [el("h1", { text: "会话" }), el("small", { class: "session-count" }), el("button", { type: "button", class: "p1-create", "aria-label": "新建终端会话", text: "新建", disabled: state.offline || (state.device || {}).permission !== "approve", onClick: p1.newSession })]),
      el("button", { type: "button", class: "desk-strip", hidden: true, "data-focus": "desktop", onClick: openDesktop }, [icon("monitor", 20), el("span", { class: "grow" }, [el("b"), el("small")]), icon("chevronRight", 16)]),
      el("label", { class: "search" }, [icon("search", 19), input]), el("div", { class: "session-filters", role: "group", "aria-label": "筛选会话" }, filters), el("div", { class: "session-list", "aria-label": "会话列表", tabindex: 0 })]);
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
    var fingerprint = JSON.stringify([state.offline, state.entry, state.computer, (state.device || {}).permission, state.sessions, state.desktop, notificationNotice]);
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
    state.history = freshHistory(); state.inputExpanded = false;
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
    // 🔴 关会话必须连历史层数一起退掉。面板叠在会话上时 depth 可能是 3（列表/会话/工具/确认），
    // 只把当前条目改写成列表（replaceState）会让「返回」连按三次都没反应——三次都退到已关闭
    // 会话的旧条目上，每次都重新走一遍 closeSession。
    // `restoringRoute` 期间不退：那时是 popstate 自己走过来了，再 go() 会把用户甩回更早的条目。
    // 同时也把 routeDepth 归零——列表就是根，之后按「返回」该直接退出页面而不是回到已关闭的会话。
    var unwind = restoringRoute ? 0 : routeDepth;
    routeDepth = 0;
    activeOverlay = "";
    if (p1) p1.reset();
    if (p2) p2.close();
    abandonReads(); state.commandsOpen = false; state.commandPending = null;
    stopTerminalPoll();
    searchState = freshSearch(); searchRevision++;
    state.sessionId = "";
    state.terminal = C.emptyTerminal();
    // 上一个会话留下的「刚滑过 / 刚变过」不带走：否则下一个会话开屏先按跟手档空转几拍。
    resetWheelState();
    // 历史是这台会话的画面，换了会话不能留着（否则「看历史」会先闪一下上一个会话的屏）。
    state.history = freshHistory(); state.inputExpanded = false;
    state.input = freshInput();
    clearTimeout(state.keys.errorTimer);
    state.keys = { open: false, error: "", errorTimer: 0 };
    viewApp();
    // 退到列表那条根条目上再改写它（viewApp 里的 rememberRoute 已把内容换成列表）。
    // 一次退到位而不是逐层退：中间那些条目指向已关闭的会话，逐层退会闪回旧画面。
    if (unwind > 0) window.history.go(-unwind);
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
      wakeTerminal(); var request = ++state.frameRequest;
      return api.approve(id, action, approvalId, writeFeedback()).then(function (res) {
        acceptWriteFrame(res, id, epoch, request); return res;
      });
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
      el("li", {}, [el("dl", { class: "approval-scope" }, [kv("执行位置", session.server), kv("工作目录", session.cwd || "未上报")])]),
      approval.status === "error" ? el("li", { class: "msg bad", role: "alert", text: approval.error }) : null
    ]);
    return el("section", { class: "approval", "aria-labelledby": "approval-title" }, [
      el("h2", { id: "approval-title", class: done ? "good" : "warn", tabindex: -1, "data-focus": "approval-title" }, [icon(done ? "check" : "shield", 20), done ? approval.action === "deny" ? "已拒绝本次操作" : "已确认当前选项" : "操作确认"]),
      details,
      done ? el("p", { class: "approval-result", role: "status", text: "已同步到电脑。" }) : el("div", { class: "approval-footer" }, [
        !canApprove ? el("p", { class: "msg warn", text: "只读设备，请在电脑上审批。" }) : state.offline ? el("p", { class: "msg warn", text: "离线，重连后可审批。" }) : null,
        el("p", { id: "approval-review-scope", class: "approval-review", text: "请先核对电脑终端的高亮选项。" }),
        el("div", { class: "approval-actions" }, [
          el("button", { type: "button", class: "btn outline approval-preview", text: "查看当前画面",
            disabled: !session.connected || state.offline || approval.status === "submitting",
            onClick: function () {
              var screenTab = root.querySelector('[data-focus="screen"]');
              if (screenTab) screenTab.focus({ preventScroll: true });
              switchSessionPane("screen");
            }
          }),
          el("button", { type: "button", class: "btn outline", text: "拒绝", disabled: disabled, "data-focus": "deny", onClick: function () { submitApproval("deny"); } }),
          el("button", { type: "button", class: "btn primary", text: approval.status === "submitting" ? "提交中…" : "确认当前选项", disabled: disabled, "aria-describedby": "approval-review-scope", "data-focus": "allow", onClick: function () { submitApproval("allow"); } })
        ])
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
    // 折行开启时源行会被拆成多个视觉行，`left: cursor.x ch` 是按一整行算的绝对定位：
    // x 一旦超过一屏能容纳的列数，left 直接越过容器被 `overflow-x:hidden` 裁掉，
    // 光标会贴在行尾或干脆消失。位置算不准就不画——错位的光标比没有光标更误导。
    // 点按网格（`touchGrid`）不走这里：它是等宽绝对定位，且折行已被 CSS 显式排除。
    if (!wrapLines() && term.cursor && term.cursor.visible && term.cursor.y === y) {
      var caret = el("i", { class: "term-caret", "aria-hidden": "true" });
      caret.style.left = term.cursor.x + "ch";
      row.appendChild(caret);
    }
    return row;
  }

  function touchGrid(term) {
    var grid = el("div", { class: "term-shift terminal-touch-grid", tabindex: touchFocus ? -1 : 0, role: "grid",
      "aria-label": "终端画面，方向键移动，回车点按，Esc 关闭触控",
      "aria-rowcount": String(term.rows), "aria-colcount": String(term.cols) });
    grid.style.width = term.cols + "ch";
    grid.dataset.context = [term.epoch, term.cols, term.rows, term.defaultFg, term.defaultBg, JSON.stringify(term.mouse)].join(":");
    for (var y = 0; y < term.rows; y++) {
      var spans = term.lines[y] || [];
      var row = el("div", { class: "term-line touch-grid-row", "data-row": String(y), "data-token": term.rowTokens[y] || "",
        role: "row", "aria-rowindex": String(y + 1) });
      (term.grid[y] || []).forEach(function (cell) {
        var style = spans.filter(function (span) { return span[0] <= cell[0]; }).pop() || [0, "", -1, -1, 0];
        var node = termSpan([cell[0], cell[1], style[2], style[3], style[4]], term);
        node.classList.add("touch-grid-cell"); node.style.left = (cell[0] * 100 / term.cols) + "%"; node.style.width = (cell[2] * 100 / term.cols) + "%";
        node.setAttribute("data-column", String(cell[0])); node.setAttribute("tabindex", "-1");
        node.setAttribute("role", "gridcell"); node.setAttribute("aria-colindex", String(cell[0] + 1));
        if (cell[2] > 1) node.setAttribute("aria-colspan", String(cell[2]));
        row.appendChild(node);
      });
      if (term.cursor && term.cursor.visible && term.cursor.y === y) {
        var caret = el("i", { class: "term-caret", "aria-hidden": "true" }); caret.style.left = term.cursor.x + "ch"; row.appendChild(caret);
      }
      grid.appendChild(row);
    }
    grid.addEventListener("keydown", function (event) { touchGridKey(event, grid); });
    grid.addEventListener("focusout", function (event) {
      // 单元格失焦后让网格本身重新成为 Tab 入口，否则键盘用户回不来。
      if (!grid.contains(event.relatedTarget)) grid.setAttribute("tabindex", "0");
    });
    if (touchFocus) focusTouchCell(grid, touchFocus.row, touchFocus.column, false);
    return grid;
  }

  function touchRowCells(grid, row) {
    var line = grid.querySelector('.touch-grid-row[data-row="' + row + '"]');
    return line ? Array.prototype.slice.call(line.querySelectorAll(".touch-grid-cell")) : [];
  }

  /** 目标列落在宽字符的哪一格；没有覆盖到就取右边最近的一格。 */
  function touchCellAt(cells, column) {
    var covering = null, nearest = null;
    cells.forEach(function (cell) {
      var start = Number(cell.getAttribute("data-column")), span = Number(cell.getAttribute("aria-colspan") || 1);
      if (column >= start && column < start + span) covering = cell;
      if (!nearest || Math.abs(start - column) < Math.abs(Number(nearest.getAttribute("data-column")) - column)) nearest = cell;
    });
    return covering || nearest;
  }

  function focusTouchCell(grid, row, column, scroll) {
    var cell = touchCellAt(touchRowCells(grid, row), column);
    grid.querySelectorAll(".touch-grid-cell[tabindex='0']").forEach(function (node) { node.setAttribute("tabindex", "-1"); });
    grid.setAttribute("tabindex", "-1");
    if (!cell) { touchFocus = null; grid.setAttribute("tabindex", "0"); return false; }
    cell.setAttribute("tabindex", "0");
    cell.focus({ preventScroll: scroll !== true });
    touchFocus = { row: Number(cell.closest(".touch-grid-row").getAttribute("data-row")), column: Number(cell.getAttribute("data-column")) };
    return true;
  }

  function touchGridKey(event, grid) {
    if (!touchMode) return;
    var key = event.key;
    if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "Enter", " ", "Escape"].indexOf(key) < 0) return;
    event.preventDefault(); event.stopPropagation();
    if (key === "Escape") { toggleTouch(); return; }
    var focused = event.target.closest && event.target.closest(".touch-grid-cell");
    var row = focused ? Number(focused.closest(".touch-grid-row").getAttribute("data-row")) : (touchFocus ? touchFocus.row : 0);
    var column = focused ? Number(focused.getAttribute("data-column")) : (touchFocus ? touchFocus.column : 0);
    var cells = touchRowCells(grid, row);
    if (key === "Enter" || key === " ") {
      var target = touchTarget(row, column);
      if (target) sendTouch(target, touchCellText(row, column));
      return;
    }
    if (key === "ArrowLeft" || key === "ArrowRight") {
      if (!cells.length) return;
      if (!focused) { focusTouchCell(grid, row, Number(cells[0].getAttribute("data-column")), true); return; }
      var at = cells.indexOf(touchCellAt(cells, column));
      var next = Math.max(0, Math.min(cells.length - 1, at + (key === "ArrowLeft" ? -1 : 1)));
      focusTouchCell(grid, row, Number(cells[next].getAttribute("data-column")), true);
      return;
    }
    if (key === "Home" || key === "End") {
      var rowCells = touchRowCells(grid, row);
      if (rowCells.length) { focusTouchCell(grid, row, Number(rowCells[key === "Home" ? 0 : rowCells.length - 1].getAttribute("data-column")), true); return; }
      var rowCount = grid.querySelectorAll(".touch-grid-row").length;
      for (var y = row; y >= 0 && y < rowCount; y += key === "Home" ? -1 : 1) {
        var found = touchRowCells(grid, y);
        if (found.length) { focusTouchCell(grid, y, Number(found[0].getAttribute("data-column")), true); break; }
      }
      return;
    }
    var step = key === "ArrowUp" ? -1 : 1, totalRows = grid.querySelectorAll(".touch-grid-row").length;
    for (var targetRow = row + step; targetRow >= 0 && targetRow < totalRows; targetRow += step) {
      var candidates = touchRowCells(grid, targetRow);
      if (candidates.length) { focusTouchCell(grid, targetRow, column, true); return; }
    }
  }

  /**
   * 手机端「长行折行」偏好（默认关）：由 `p1` 的阅读显示面板切换，落在 `body` 上。
   * 开着时宽度够仍是一行，只有超出可用宽度才折——但 TUI 的列对齐会被打散，所以默认关。
   */
  function wrapLines() { return document.body.classList.contains("mobile-wrap"); }

  /** Consecutive grid rows get their own horizontal scroller; prose uses the phone width. */
  function terminalLines(term) {
    if (touchMode && !state.history.active && term.mouse && term.mouse.supported) return touchGrid(term);
    var shift = el("div", { class: "term-shift" }), wide = null;
    for (var y = 0; y < term.rows; y++) {
      var spans = term.lines[y] || [], text = C.lineText(spans);
      var cursorRow = !!(term.cursor && term.cursor.visible && term.cursor.y === y);
      // 折行模式下纯画线行直接画成一条 1px 边。TUI 的横线是按终端列数铺满的装饰，
      // 按手机宽度折会把一条线拆成两三行横线（带标题的那种还会把中间的字挤成单独一行）。
      // 光标落在这行时不换——换成 null 会把光标和可点区域一起弄丢，仍按原宽行处理。
      if (!cursorRow && wrapLines() && C.isRuleRow(text)) { wide = null; shift.appendChild(el("div", { class: "term-rule" })); continue; }
      var grid = C.isWideTerminalRow(text, cursorRow);
      var row = termLine(spans, term, y);
      row.classList.toggle("term-prose", !grid);
      if (grid) {
        if (!wide) {
          // `data-focus` 让整页重绘（状态轮询）后焦点回到同一个宽行块：只按 `data-focus`
          // 恢复，没有它焦点会掉到 `body`，之后按键就不再进终端了。
          wide = el("div", {
            class: "term-wide", "data-row": String(y), "data-focus": "term-wide:" + y,
            tabindex: 0, role: "region", "aria-label": "宽内容行"
          });
          shift.appendChild(wide);
        }
        wide.appendChild(row);
      } else { wide = null; shift.appendChild(row); }
    }
    return shift;
  }

  function terminalFrame(term) {
    var frame = el("div", { class: "terminal-frame", tabindex: 0, "data-focus": "terminal-frame", role: "region", "aria-label": "终端当前画面与历史" });
    if (!writeReason(false)) {
      frame.setAttribute("aria-describedby", "terminal-keyboard-hint");
      frame.setAttribute("aria-keyshortcuts", "Control+M");
    }
    if (term.defaultBg) frame.style.backgroundColor = term.defaultBg;
    if (term.defaultFg) frame.style.color = term.defaultFg;
    frame.appendChild(el("div", { class: "reader-history" }));
    frame.appendChild(el("section", { class: "reader-current", "data-snap": "0" }, [
      el("div", { class: "reader-boundary", text: "当前画面" }),
      term.rows ? terminalLines(term) : el("p", { class: "muted", role: "status", text: state.offline ? "离线，画面暂停。" : "正在获取画面…" })
    ]));
    frame.addEventListener("wheel", function (event) { if (event.deltaY < 0) frame.__readOlder = true; }, { passive: true });
    frame.addEventListener("pointerdown", function () { frame.__readOlder = true; }, { passive: true });
    frame.addEventListener("touchstart", function (event) { frame.__touchY = event.touches.length === 1 ? event.touches[0].clientY : null; }, { passive: true });
    frame.addEventListener("touchmove", function (event) {
      if (event.touches.length !== 1) { frame.__touchY = null; return; }
      var y = event.touches[0].clientY;
      if (frame.__touchY !== null && y > frame.__touchY) frame.__readOlder = true;
      frame.__touchY = y;
    }, { passive: true });
    frame.addEventListener("keydown", function (event) {
      if (["ArrowUp", "PageUp", "Home"].indexOf(event.key) >= 0) frame.__readOlder = true;
    });
    frame.addEventListener("scroll", function () {
      if (!frame.clientHeight || frame.__restoring || !state.history.active) return;
      var top = frame.scrollTop, previous = frame.__top || 0;
      frame.__top = top;
      var bottom = frame.scrollHeight - top - frame.clientHeight < 20;
      if (bottom && state.history.active && !state.touching) { returnToLive(); return; }
      // Load only after an upward user scroll, never because an incoming frame changed the height.
      if (frame.__readOlder && top < 36 && top < previous && state.history.more && !state.history.loading && !contentSelection()) {
        frame.__readOlder = false; loadHistory(state.history.n || null);
      }
      syncReaderControls();
    }, { passive: true });
    attachFramePinch(frame);
    return frame;
  }

  /**
   * 双指缩放只改阅读字号（`--mobile-terminal-font`），不用 transform、也不让浏览器缩放整页：
   * 整页缩放会把顶栏和输入条一起放大，而且 iOS「添加到主屏」的独立窗口本来就不支持页面缩放。
   * 监听挂在这个画面上，所以只有手指落在终端里才生效。
   */
  var pinchHand = null;
  function attachFramePinch(frame) {
    frame.addEventListener("touchstart", function (event) {
      if (event.touches.length !== 2 || !p1 || !p1.setFont) return;
      var a = event.touches[0], b = event.touches[1];
      // 「适合宽度」的接管放到**第一次真正缩放**时再做：两根手指轻触/误触就取消整屏适配，
      // 用户会莫名回到可读字号。
      pinchHand = { dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1,
        font: p1.fontSize(), applied: 0, pad: parseFloat(getComputedStyle(frame).paddingLeft) || 0,
        fit: document.body.classList.contains("mobile-fit") };
    }, { passive: true });
    frame.addEventListener("touchmove", function (event) {
      if (!pinchHand || event.touches.length !== 2) return;
      var a = event.touches[0], b = event.touches[1];
      var next = pinchHand.font * ((Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1) / pinchHand.dist);
      next = Math.max(10, Math.min(30, Math.round(next * 2) / 2));
      if (next === pinchHand.applied) return;
      pinchHand.applied = next;
      // 「适合宽度」是整块行内字号覆盖，双指要接管得先退回可读字号，否则缩放完全不动。
      // 放在这里而不是 touchstart：没真正缩放的手势不该改变已选的显示方式。
      if (pinchHand.fit) {
        document.body.classList.remove("mobile-fit");
        frame.style.fontSize = "";
        pinchHand.fit = false;
      }
      var rect = frame.getBoundingClientRect(),
        cx = (a.clientX + b.clientX) / 2 - rect.left - pinchHand.pad,
        cy = (a.clientY + b.clientY) / 2 - rect.top,
        beforeW = frame.scrollWidth, beforeH = frame.scrollHeight;
      p1.setFont(next);
      // 按双指中心补偿滚动：不做这一步，放大后画面整体往左上角跳，正在看的那行就跑掉了。
      if (beforeW > frame.clientWidth) frame.scrollLeft = Math.max(0, (frame.scrollLeft + cx) * (frame.scrollWidth / beforeW) - cx);
      if (beforeH > frame.clientHeight) frame.scrollTop = Math.max(0, (frame.scrollTop + cy) * (frame.scrollHeight / beforeH) - cy);
    }, { passive: true });
    function release(event) {
      if (!pinchHand || event.touches.length) return;
      // 只落盘真正改过字号的手势：两指轻触后抬手不该把当前字号写进偏好。
      if (pinchHand.applied && p1 && p1.commitFont) p1.commitFont();
      pinchHand = null;
    }
    frame.addEventListener("touchend", release, { passive: true });
    frame.addEventListener("touchcancel", release, { passive: true });
  }

  function pauseReader() {
    if (touchMode) toggleTouch();
    var entering = !state.history.active;
    if (entering) rememberRoute(false);
    if (!state.history.view.rows) state.history.view = C.copyTerminal(state.terminal);
    state.history.active = true;
    // 仅首次进入回看压入一层；继续翻屏和轮询不能制造额外返回层级。
    if (entering) rememberRoute(true);
    syncReaderControls();
  }

  function repaintTerminal(frame, term) {
    if (!frame) return;
    if (contentSelection()) { selectionDeferred = true; return; }
    // 手指还按着目标：先记住有新画面，抬手/取消后再画，别把目标行摘掉。
    if (touchHolding) { touchPaintPending = true; return; }
    var current = frame.querySelector(".reader-current");
    if (!current) return;
    syncTouchMode();
    frame.style.backgroundColor = term.defaultBg || "";
    frame.style.color = term.defaultFg || "";
    var focusedWide = document.activeElement && document.activeElement.closest(".term-wide");
    var focusedRow = focusedWide && current.contains(focusedWide) ? focusedWide.dataset.row : null;
    var label = current.firstElementChild, left = frame.scrollLeft, top = frame.scrollTop;
    var focusedCell = document.activeElement && document.activeElement.closest ? document.activeElement.closest(".touch-grid-cell") : null;
    var gridFocused = focusedCell || (document.activeElement && document.activeElement.classList.contains("terminal-touch-grid"));
    if (focusedCell) touchFocus = { row: Number(focusedCell.closest(".touch-grid-row").getAttribute("data-row")), column: Number(focusedCell.getAttribute("data-column")) };
    var next = term.rows ? terminalLines(term) : el("p", { class: "muted", text: "正在获取画面…" });
    var previousGrid = current.querySelector(".terminal-touch-grid");
    if (previousGrid && next.classList.contains("terminal-touch-grid") && previousGrid.dataset.context === next.dataset.context) {
      // Snapshot first: moving a row out shifts the remaining live indices.
      var oldRows = Array.prototype.slice.call(previousGrid.children);
      // Carry unchanged rows into the new grid so an unrelated update never detaches the row under a finger.
      Array.prototype.slice.call(next.children).forEach(function (row, y) {
        var previous = oldRows[y];
        if (!previous || !previous.dataset.token || previous.dataset.token !== row.dataset.token) return;
        var caret = previous.querySelector(".term-caret"), nextCaret = row.querySelector(".term-caret");
        if (caret) caret.remove(); if (nextCaret) previous.appendChild(nextCaret);
        next.replaceChild(previous, row);
      });
    }
    current.replaceChildren(label, next);
    if (touchMode) frame.scrollTop = top;
    // 横向位置是整屏共用的：清空再填内容时 scrollWidth 会短暂归零，scrollLeft 被夹回 0，
    // 所以必须显式放回去（并按新宽度夹取，字号变小或内容变短时不会停在越界位置）。
    frame.scrollLeft = Math.min(left, Math.max(0, frame.scrollWidth - frame.clientWidth));
    if (touchMode && touchFocus && gridFocused) {
      var nextGrid = current.querySelector(".terminal-touch-grid");
      if (nextGrid && !nextGrid.contains(document.activeElement)) focusTouchCell(nextGrid, touchFocus.row, touchFocus.column, false);
    }
    current.querySelectorAll(".term-wide").forEach(function (block) {
      if (block.dataset.row === focusedRow) block.focus({ preventScroll: true });
    });
    if (focusedRow !== null && !current.contains(document.activeElement)) frame.focus({ preventScroll: true });
    syncReaderControls();
  }

  function historyView(snap) {
    var view = C.emptyTerminal();
    C.applyFrame(view, { seq: snap.n, full: true, cols: snap.cols, rows: snap.rows,
      changed: Array.from({ length: snap.rows }, function (_, y) { return y; }), lines: snap.lines,
      defaultFg: snap.defaultFg, defaultBg: snap.defaultBg, cursor: { x: 0, y: 0, visible: false } });
    return view;
  }

  var historySeq = 0;
  var HISTORY_STACK_MAX = 20;
  function readerHistory(frame) {
    var host = frame.querySelector(".reader-history"), h = state.history;
    if (!host) return;
    host.replaceChildren(el("button", { type: "button", class: "reader-older", "aria-label": "读取更早画面", disabled: h.loading || !h.more,
      onClick: function () { loadHistory(h.n || null, true); },
      text: h.loading ? "正在读取更早画面…" : h.error ? "读取失败，点此重试" : h.empty ? "还没有可回翻的历史" : h.more ? "读取更早画面" : "已到已保留历史的开头" }));
    if (h.error) host.appendChild(el("p", { class: "reader-error", role: "status", text: h.error }));
    h.stack.forEach(function (item) {
      var section = el("section", { class: "reader-snapshot", "data-snap": String(item.n) }, [
        el("div", { class: "reader-boundary", text: "历史画面 · #" + item.n }), terminalLines(item.view),
        el("button", { type: "button", class: "reader-copy", "aria-label": "复制历史画面 #" + item.n,
          text: "复制此历史画面", onClick: function (event) { copyOperation(terminalText(item.view), event.currentTarget); } })
      ]);
      section.style.color = item.view.defaultFg; section.style.backgroundColor = item.view.defaultBg;
      host.appendChild(section);
    });
  }

  /** Prepend snapshots without guessing overlapping rows: explicit boundaries preserve source truth. */
  function loadHistory(before, reveal, latest) {
    var h = state.history, id = state.sessionId, epoch = state.sessionEpoch;
    if (!id || h.loading || !h.more && !latest || state.pane !== "screen") return Promise.resolve();
    pauseReader(); h.loading = true; h.error = "";
    if (!h.cacheVersion) h.cacheVersion = readerVersion();
    var seq = ++historySeq;
    var trigger = root.querySelector(".reader-older"); if (trigger) { trigger.disabled = true; trigger.textContent = "正在读取更早画面…"; }
    syncReaderControls();
    return api.history(id, before).then(function (res) {
      if (!liveRequest(id, epoch) || seq !== historySeq || state.history !== h) return;
      h.loading = false; h.fetched = true; h.more = !!res.more;
      var snaps = (res.snaps || []).filter(function (snap) { return !before || snap.n < before; });
      if (latest) { h.stack = []; h.trimmed = false; }
      snaps.forEach(function (snap) {
        if (!h.stack.some(function (item) { return item.n === snap.n; })) h.stack.push({ n: snap.n, view: historyView(snap) });
      });
      if (!snaps.length) h.more = false;
      h.stack.sort(function (a, b) { return a.n - b.n; });
      // 上限保持 20 屏；记住淘汰以便返回实时后可重新从最新历史开始。
      if (h.stack.length > HISTORY_STACK_MAX) { h.stack.length = HISTORY_STACK_MAX; h.trimmed = true; }
      h.n = h.stack.length ? h.stack[0].n : 0; h.empty = !h.stack.length;
      updateHistoryDom(reveal);
    }, function (err) {
      if (!liveRequest(id, epoch) || seq !== historySeq || state.history !== h) return;
      h.loading = false;
      if (err.status === 401) { disconnected(); return; }
      if (err.code === "history-unavailable") { h.fetched = true; h.empty = !h.stack.length; h.more = false; }
      else h.error = C.errorText(err);
      updateHistoryDom(reveal);
    });
  }
  function updateHistoryDom(reveal) {
    if (state.view !== "session" || state.pane !== "screen" || state.commandsOpen || contentSelection()) { selectionDeferred = true; return; }
    var frame = root.querySelector(".terminal-frame"); if (!frame) return;
    var top = frame.scrollTop, height = frame.scrollHeight;
    var anchor = frame.querySelector(".reader-snapshot");
    var anchorTop = anchor && anchor.offsetHeight ? anchor.getBoundingClientRect().top : null;
    frame.__readOlder = false;
    frame.__restoring = true; readerHistory(frame);
    var retained = anchor && frame.querySelector('[data-snap="' + anchor.dataset.snap + '"]');
    var shift = retained && anchorTop !== null ? retained.getBoundingClientRect().top - anchorTop : frame.scrollHeight - height;
    frame.scrollTop = reveal ? 0 : top + shift;
    frame.__top = frame.scrollTop;
    window.requestAnimationFrame(function () { frame.__restoring = false; });
    syncReaderControls();
  }
  function readerVersion() { return state.terminal.epoch + "/" + state.terminal.seq; }
  function refreshHistoryCache() {
    var h = state.history;
    if (!h.fetched || !h.trimmed && h.cacheVersion === readerVersion()) return false;
    // Restart from the newest retained snapshot only after leaving the frozen reader.
    h.stack = []; h.n = 0; h.more = true; h.empty = false; h.error = ""; h.fetched = false; h.cacheVersion = ""; h.trimmed = false;
    return true;
  }
  function returnToLive() {
    var route = window.history.state;
    closeHistory();
    if (route && route.panel === "history" && !activeOverlay && routeDepth > 0) window.history.back();
    else rememberRoute(false);
  }
  function visibleHistorySnapshot(frame) {
    var sections = Array.from(frame.querySelectorAll(".reader-snapshot:not([hidden])"));
    var bounds = frame.getBoundingClientRect();
    return sections.find(function (section) {
      var box = section.getBoundingClientRect();
      return box.bottom > bounds.top && box.top < bounds.bottom;
    }) || (!bounds.height ? sections[0] : null);
  }
  function copyScreen(event) {
    var frame = root.querySelector(".terminal-frame"), snapshot = frame && state.history.active && visibleHistorySnapshot(frame);
    var item = snapshot && state.history.stack.find(function (entry) { return String(entry.n) === snapshot.dataset.snap; });
    copyOperation(terminalText(item ? item.view : state.history.active ? state.history.view : state.terminal), event.currentTarget);
  }
  function newerHistory() {
    var frame = root.querySelector(".terminal-frame"), current = frame && visibleHistorySnapshot(frame);
    var next = current && current.nextElementSibling;
    if (next && next.classList.contains("reader-snapshot")) {
      if (next.scrollIntoView) next.scrollIntoView({ block: "start" });
    } else if (state.history.trimmed) loadHistory(null, true, true);
  }
  function closeHistory() {
    historySeq++; searchRevision++; searchState.busy = false; updateSearchStatus();
    var h = state.history; h.loading = false; h.active = false; h.pending = 0; h.view = C.copyTerminal(state.terminal);
    refreshHistoryCache();
    var frame = root.querySelector(".terminal-frame");
    if (frame) { frame.__restoring = true; readerHistory(frame); repaintTerminal(frame, h.view); frame.scrollTop = frame.scrollHeight; frame.__top = frame.scrollTop;
      window.requestAnimationFrame(function () { frame.__restoring = false; }); }
    syncReaderControls();
  }
  function syncReaderControls() {
    var stoppedTouch = syncTouchMode();
    var h = state.history, panel = root.querySelector(".live-panel"); if (!panel) return;
    var frame = panel.querySelector(".terminal-frame");
    if (stoppedTouch) repaintTerminal(frame, h.active && h.view.rows ? h.view : state.terminal);
    // 浏览器须在手势开始前知道竖向滚动的归属；阅读、历史和只读状态保留本机滚动。
    var remoteSwipe = (!h.active && !writeReason(false) && !touchMode) || (touchMode && touchWheel);
    frame.classList.toggle("terminal-remote-swipe", remoteSwipe);
    var mode = panel.querySelector(".reader-mode");
    var modeText = remoteSwipe && !p1.reading() ? "远端滚轮" : "本机浏览";
    if (mode.textContent !== modeText) mode.textContent = modeText;
    frame.querySelectorAll(".reader-snapshot,.reader-error").forEach(function (node) { node.hidden = !h.active; });
    var latest = panel.querySelector(".reader-latest");
    latest.hidden = !h.active;
    latest.textContent = h.pending ? "回到实时 · 有新画面" : "回到实时";
    panel.querySelector(".reader-navigation").hidden = !h.active;
    panel.querySelectorAll(".reader-navigation button").forEach(function (button) { button.disabled = h.loading; });
    var visibleSnapshot = visibleHistorySnapshot(frame);
    panel.querySelector('[aria-label="更晚的一屏"]').disabled = h.loading || !h.trimmed &&
      (!visibleSnapshot || !visibleSnapshot.nextElementSibling);
    var status = panel.querySelector(".reader-status");
    status.textContent = state.terminal.error || ""; status.hidden = !status.textContent;
    // 「适合宽度」按最宽的一行缩字号。基准必须覆盖**所有**行：正文默认不折行后，纯文字行
    // 也会撑出横向滚动，只量 `.term-wide` 会让没有框线的画面点了一动不动。
    // 非「适合宽度」时只做一次清理就返回——这个函数在滚动里每帧被调，别每次都量布局。
    if (!document.body.classList.contains("mobile-fit") || wrapLines()) {
      if (frame.style.fontSize) frame.style.fontSize = "";
      return;
    }
    // 必须先清掉上一次的行内字号再量，否则每次滚动都按「已缩小后的字号」再乘一遍，字号会雪崩。
    frame.style.fontSize = "";
    var widest = 0;
    panel.querySelectorAll(".term-shift").forEach(function (block) { widest = Math.max(widest, block.scrollWidth); });
    var box = getComputedStyle(frame), avail = frame.clientWidth - parseFloat(box.paddingLeft) - parseFloat(box.paddingRight);
    frame.style.fontSize = widest > avail + 1 ? (parseFloat(box.fontSize) * avail / widest).toFixed(2) + "px" : "";
  }
  function viewScreen() {
    var h = state.history, term = h.active && h.view.rows ? h.view : state.terminal;
    var frame = terminalFrame(term); readerHistory(frame);
    return el("div", { class: "record-panel live-panel" }, [el("p", { class: "reader-mode", role: "status" }), frame,
      el("div", { class: "touch-status", hidden: !touchMode }, [
        el("span", { class: "touch-message", role: "status", text: touchMessage || "触控点按已开启" }),
        el("button", { type: "button", class: "touch-wheel", "aria-label": "滑动发送远端滚轮", "aria-pressed": "false",
          title: "当前滑动只滚本地画面", onClick: toggleTouchWheel }, [icon("scroll", 14)]),
        el("button", { type: "button", "aria-label": "关闭触控点按", onClick: toggleTouch }, [icon("close", 16)])
      ]),
      el("p", { class: "reader-status", role: "status", hidden: !state.terminal.error, text: state.terminal.error }),
      el("div", { class: "reader-navigation", hidden: !h.active }, [
        el("button", { type: "button", "aria-label": "更晚的一屏", text: "更晚", onClick: newerHistory }),
        el("button", { type: "button", "aria-label": "查看最新历史画面", text: "最新历史", onClick: function () { loadHistory(null, true, true); } })
      ]),
      el("button", { type: "button", class: "reader-latest", "aria-label": "返回实时画面", hidden: !h.active, onClick: returnToLive }, ["回到实时"]),
      el("p", { class: "terminal-keyboard-hint", id: "terminal-keyboard-hint", role: "status", text: terminalKeyboardHint() })
    ]);
  }

  /** 没申请鼠标的程序各不相同：Claude Code 有官方开关，其余给通用排查。 */
  function touchHint() {
    var session = currentSession() || {}, app = String((session.agent || {}).app || "").toLowerCase();
    if (app.indexOf("claude") >= 0) {
      return "Claude Code 未接收鼠标点按：在电脑上的会话执行 /tui fullscreen；tmux 里还要 set -g mouse on；设过 CLAUDE_CODE_DISABLE_MOUSE 需取消";
    }
    return "当前程序未申请鼠标上报：vim 执行 :set mouse=a；tmux 执行 set -g mouse on；less 用 --mouse";
  }
  function touchStatus() {
    var reason = writeReason(false), transient = false, mouse = state.terminal.mouse;
    if (!reason && (state.view !== "session" || state.pane !== "screen" || state.history.active || p1 && p1.reading())) reason = "请先返回实时画面";
    // 同步输出只是这一帧没画完；模式留着，电脑端会等它结束后再校验。
    if (!reason && mouse && mouse.refreshing) { reason = "电脑端画面正在刷新，点按稍后生效"; transient = true; }
    if (!reason && (!mouse || !mouse.supported || mouse.encoding !== "sgr")) {
      // 程序已开鼠标、只是电脑端画面滚动过：别误说成「不支持」。
      var protocolReady = mouse && mouse.encoding === "sgr" && mouse.tracking && ["none", "x10"].indexOf(mouse.tracking) < 0;
      reason = protocolReady ? "电脑端画面不在最新位置，请回到实时画面底部后再试" : touchHint();
    }
    return { on: touchMode, reason: reason || "", transient: transient };
  }
  function stopTouch() {
    if (touchMode) touchGeneration++;
    touchMode = false; touchIdentity = ""; touchMessage = ""; touchFocus = null; touchWheel = false;
    clearTimeout(touchRetryTimer); touchRetryTimer = 0;
    // 模式已经关了：按住期间攒下的重绘不能再用旧界面挡住新画面。
    touchHolding = false; touchPaintPending = false; touchShowPending = null;
    document.body.classList.remove("has-terminal-touch");
  }
  function toggleTouch() {
    if (touchMode) stopTouch();
    else {
      var open = touchStatus();
      if (open.reason && !open.transient) return;
      // Same terminal with a changed mouse protocol is still the same screen; each tap carries the live revision.
      touchMode = true; touchWheel = false; touchGeneration++; touchIdentity = state.terminal.epoch;
      touchMessage = "轻点操作 · 长按选字";
    }
    repaintTerminal(root.querySelector(".terminal-frame"), state.terminal);
    syncReaderControls();
  }
  function toggleTouchWheel() {
    if (!touchMode) return;
    touchWheel = !touchWheel;
    touchMessage = touchWheel ? "滑动滚动 · 轻点点按" : "轻点操作 · 长按选字";
    syncReaderControls();
  }
  function syncTouchMode() {
    var wasOn = touchMode, status = touchStatus();
    // 只有持久不可用才关模式；同步输出这类瞬时刷新留在原地等下一帧。
    if (touchMode && ((status.reason && !status.transient) || touchIdentity !== state.terminal.epoch)) stopTouch();
    document.body.classList.toggle("has-terminal-touch", touchMode);
    var frame = root.querySelector(".terminal-frame");
    if (frame) frame.classList.toggle("terminal-touch-frame", touchMode);
    var badge = root.querySelector(".touch-status");
    if (badge) {
      badge.hidden = !touchMode;
      badge.querySelector(".touch-message").textContent = touchMode && status.reason && status.transient
        ? status.reason : (touchMessage || "触控点按已开启");
    }
    var wheelButton = root.querySelector(".touch-wheel");
    if (wheelButton) {
      wheelButton.setAttribute("aria-pressed", touchWheel ? "true" : "false");
      wheelButton.setAttribute("aria-label", touchWheel ? "滑动改为本地滚动" : "滑动发送远端滚轮");
      wheelButton.title = touchWheel ? "当前滑动发送远端滚轮" : "当前滑动只滚本地画面";
    }
    // 工具栏一键入口：可用时显示，模式开着有独立关闭按钮，不可用时仍走菜单里的说明。
    var quick = root.querySelector(".screen-touch");
    if (quick) {
      var ready = !touchMode && (!status.reason || status.transient);
      quick.hidden = !ready;
      quick.setAttribute("aria-pressed", touchMode ? "true" : "false");
      quick.setAttribute("aria-label", touchMode ? "关闭触控点按" : "开启触控点按");
      quick.title = touchMode ? "关闭触控点按" : (ready ? "点按此画面" : (status.reason || ""));
    }
    return wasOn && !touchMode;
  }
  function touchTarget(row, column) {
    var term = state.terminal, mouse = term.mouse, status = touchStatus();
    if (!touchMode || (status.reason && !status.transient) || !mouse || !term.rowTokens[row]) return null;
    return { row: row, column: column, cols: term.cols, rows: term.rows,
      viewport: mouse.viewport, buffer: mouse.buffer, revision: mouse.revision, rowToken: term.rowTokens[row] };
  }
  /** 点按位置当前的文字；重试只在同一位置仍是同一内容时才继续。 */
  function touchCellText(row, column) {
    var cells = state.terminal.grid[row] || [];
    for (var i = 0; i < cells.length; i++) {
      var cell = cells[i], span = Math.max(1, cell[2]);
      if (column >= cell[0] && column < cell[0] + span) return cell[1] || "";
    }
    return "";
  }
  /** 只重试「确定没写进终端」的失败：本地画面校验、电脑端拒绝。写入结果未知绝不重试。 */
  function touchRetryable(err) {
    return !!err && ((err.code === "sequence-cancelled" && /画面/.test(err.message || "")) ||
      (err.code === "not-now" && /点按/.test(err.message || "")));
  }
  function touchFailure(err, fallback) {
    touchMessage = fallback || C.errorText(err);
    state.keys.error = touchMessage;
    syncCompose(); syncTouchMode(); wakeTerminal();
    // 点按失败也和按键一样是瞬时提示：留在输入条上会像界面卡住。
    clearTimeout(state.keys.errorTimer);
    var shown = touchMessage;
    state.keys.errorTimer = setTimeout(function () {
      if (state.keys.error === shown) { state.keys.error = ""; syncCompose(); }
    }, 5000);
  }
  /**
   * 画面在点按发出前后刷新时，等下一帧再按新 token 点一次。
   * 只有同一坐标的文字没变才重试——列表项挪走了就宁可取消。
   */
  function scheduleTouchRetry(target, text, generation, startSeq, original) {
    var id = state.sessionId, epoch = state.sessionEpoch, started = Date.now();
    clearTimeout(touchRetryTimer);
    touchMessage = "画面正在刷新，自动重试…"; syncTouchMode();
    if (!live.ready()) scheduleTerminalBeat(0);
    function check() {
      touchRetryTimer = 0;
      if (!liveRequest(id, epoch) || generation !== touchGeneration || !touchMode) return;
      var current = touchTarget(target.row, target.column);
      if (!current) { touchFailure(original, "画面正在刷新，点按已取消，请稍后再试"); return; }
      if (text && touchCellText(target.row, target.column) !== text) {
        touchFailure(null, "点按位置的内容已变化，已取消"); return;
      }
      if (state.terminal.seq !== startSeq) { sendTouch(current, text, 1); return; }
      if (Date.now() - started >= 1200) { touchFailure(original, "画面正在刷新，点按已取消，请稍后再试"); return; }
      touchRetryTimer = setTimeout(check, 60);
    }
    check();
  }
  function sendTouch(target, text, tries) {
    var id = state.sessionId, epoch = state.sessionEpoch, generation = touchGeneration, operation = newOperationId();
    var startSeq = state.terminal.seq;
    // 新的一次点按（或重试真正发出）取代之前排队的重试，避免旧目标稍后补点一下。
    clearTimeout(touchRetryTimer); touchRetryTimer = 0;
    touchMessage = "正在发送点按…"; syncTouchMode(); wakeTerminal();
    sessionQueue(id).run(function () {
      var current = touchTarget(target.row, target.column);
      if (!liveRequest(id, epoch) || generation !== touchGeneration || JSON.stringify(current) !== JSON.stringify(target)) throw writeError("sequence-cancelled", "画面已变化，点按未发送");
      var request = ++state.frameRequest;
      return api.mouse(id, target, operation, writeFeedback()).then(function (res) { acceptWriteFrame(res, id, epoch, request); return res; });
    }).then(function () {
      if (liveRequest(id, epoch) && generation === touchGeneration) {
        touchMessage = "已发送到终端"; state.keys.error = ""; clearTimeout(state.keys.errorTimer); syncCompose(); syncTouchMode();
      }
    }, function (err) {
      if (!liveRequest(id, epoch) || generation !== touchGeneration) return;
      if (err.status === 401) { disconnected(); return; }
      if (!tries && touchRetryable(err)) { scheduleTouchRetry(target, text, generation, startSeq, err); return; }
      touchFailure(err);
    });
  }
  function endTouchHold() {
    touchHolding = false;
    var pending = touchShowPending; touchShowPending = null;
    if (pending) {
      touchPaintPending = false;
      // 按住期间可能已经换了页面；旧页面的树不能再提交回来。
      if (touchMode && pending[1] === state.view) show.apply(null, pending); else paint();
      return;
    }
    if (touchPaintPending) { touchPaintPending = false; paintTerminal(); }
  }
  function attachTerminalTap(container) {
    var candidate = null, pointers = Object.create(null);
    function cancel() { candidate = null; endTouchHold(); }
    window.addEventListener("pointerdown", function (event) {
      pointers[event.pointerId] = true; cancel();
      if (!container.contains(event.target) || !touchMode || event.button !== 0 || Object.keys(pointers).length !== 1 || contentSelection() || document.querySelector("dialog[open]")) return;
      var row = event.target.closest && event.target.closest(".touch-grid-row"), frame = row && row.closest(".terminal-frame");
      if (!row || !frame) return;
      var bounds = row.getBoundingClientRect(), width = bounds.width / state.terminal.cols;
      var column = Math.floor((event.clientX - bounds.left) / width), target = touchTarget(Number(row.dataset.row), column);
      if (!target || column < 0 || column >= state.terminal.cols || !(width > 0)) return;
      clearTimeout(touchRetryTimer); touchRetryTimer = 0;
      candidate = { pointer: event.pointerId, x: event.clientX, y: event.clientY, time: Date.now(), target: target,
        text: touchCellText(target.row, target.column),
        row: row, frame: frame, bounds: bounds, scrollLeft: frame.scrollLeft, scrollTop: frame.scrollTop, generation: touchGeneration };
      touchHolding = true;
    }, { passive: true });
    window.addEventListener("pointermove", function (event) {
      if (candidate && Math.hypot(event.clientX - candidate.x, event.clientY - candidate.y) >= 8) cancel();
    }, { passive: true });
    window.addEventListener("pointerup", function (event) {
      delete pointers[event.pointerId];
      var tap = candidate; candidate = null;
      var sendable = tap && tap.pointer === event.pointerId && tap.row.isConnected && tap.generation === touchGeneration && Date.now() - tap.time < 450 && !contentSelection();
      if (sendable) {
        var bounds = tap.row.getBoundingClientRect();
        if (Math.hypot(event.clientX - tap.x, event.clientY - tap.y) >= 8 || bounds.x !== tap.bounds.x || bounds.y !== tap.bounds.y || bounds.width !== tap.bounds.width ||
            tap.frame.scrollLeft !== tap.scrollLeft || tap.frame.scrollTop !== tap.scrollTop) sendable = false;
      }
      if (sendable) {
        // 按住期间状态可能已经前进：同一位置还是同一段文字，就用新的 revision/token 发。
        var current = touchTarget(tap.target.row, tap.target.column);
        if (current && (!tap.text || touchCellText(tap.target.row, tap.target.column) === tap.text)) {
          touchFocus = { row: tap.target.row, column: tap.target.column };
          sendTouch(current, tap.text);
        } else if (current) {
          touchMessage = "点按位置的内容已变化，已取消"; syncTouchMode();
        } else {
          touchMessage = "画面已刷新，点按已取消"; syncTouchMode();
        }
      }
      endTouchHold();
    }, { passive: true });
    window.addEventListener("pointercancel", function (event) { delete pointers[event.pointerId]; cancel(); }, { passive: true });
    container.addEventListener("contextmenu", cancel, { passive: true });
    container.addEventListener("scroll", cancel, { passive: true, capture: true });
    window.addEventListener("resize", cancel, { passive: true });
    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", cancel, { passive: true });
      window.visualViewport.addEventListener("scroll", cancel, { passive: true });
    }
    window.addEventListener("blur", function () { pointers = Object.create(null); cancel(); });
  }

  // ── 远端翻页 ─────────────────────────────────────────────
  /**
   * 攒着还没发出去的格数，**带符号**：正 = 下翻，负 = 上翻。
   *
   * 用带符号的总数而不是「方向 + 格数」，是因为连续操作可能改变方向：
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
    if (state.wheelInFlight) return;
    if (writeReason(false)) { pendingWheel.steps = 0; return; }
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
      } else {
        // 「没变化」= 远端把这一滚丢了（普通屏、没开鼠标追踪），或者还没画上来。
        state.quietPolls++;
      }
    }
    // 在途期间又点了翻页：结算后接着发。
    if (state.terminal.needsFull) scheduleTerminalBeat(0);
    if (pendingWheel.steps) flushWheel();
  }

  /** 显式翻页累进待发格数，没有在途就当场发。 */
  function queueWheel(dir, steps) {
    // 不能写（离线 / 只读 / 结果未知）时直接丢弃，不累积：否则恢复后会把离线期间的翻页一次性补发。
    if (writeReason(false)) { pendingWheel.steps = 0; return; }
    var next = pendingWheel.steps + dir * (steps || 1);
    pendingWheel.steps = Math.max(-WHEEL_PENDING_MAX, Math.min(WHEEL_PENDING_MAX, next));
    if (!state.wheelInFlight) flushWheel();
  }

  function attachTerminalSwipe(container) {
    var gesture = null;
    container.addEventListener("touchstart", function (event) {
      end();
      if (event.touches.length !== 1 || state.view !== "session" || state.pane !== "screen" ||
          state.history.active || document.body.classList.contains("mobile-reading") || writeReason(false) || contentSelection() || (touchMode && !touchWheel)) return;
      var frame = event.target.closest && event.target.closest(".terminal-frame");
      if (!frame || !container.contains(frame)) return;
      var touch = event.touches[0];
      gesture = { x: touch.clientX, y: touch.clientY, lastY: touch.clientY,
        axis: "", id: state.sessionId, epoch: state.sessionEpoch, frame: frame };
      state.touching = true;
    }, { passive: true });
    container.addEventListener("touchmove", function (event) {
      if (!gesture) return;
      // 多指、换会话、节点重建或权限变化均终止这次手势，不能落到另一条终端上。
      if (event.touches.length !== 1 || !state.touching || !liveRequest(gesture.id, gesture.epoch) ||
          state.history.active || state.pane !== "screen" || !container.contains(gesture.frame) ||
          document.body.classList.contains("mobile-reading") || writeReason(false) || contentSelection() || (touchMode && !touchWheel)) { end(); return; }
      var touch = event.touches[0], dx = touch.clientX - gesture.x, dy = touch.clientY - gesture.y;
      if (!gesture.axis) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE_SLOP) return;
        gesture.axis = Math.abs(dy) >= Math.abs(dx) * SWIPE_RATIO ? "y" : "x";
      }
      if (gesture.axis !== "y") return;
      // 实时画面竖滑始终走电脑滚轮，不能因手机本地滚动空间而切成历史阅读。
      event.preventDefault();
      var delta = touch.clientY - gesture.lastY, steps = Math.floor(Math.abs(delta) / SWIPE_STEP);
      if (!steps) return;
      queueWheel(delta > 0 ? -1 : 1, steps);
      gesture.lastY += (delta > 0 ? 1 : -1) * steps * SWIPE_STEP;
    }, { passive: false });
    function end() {
      gesture = null;
      state.touching = false;
    }
    container.addEventListener("touchend", end, { passive: true });
    container.addEventListener("touchcancel", end, { passive: true });
  }

  /** 拉这一屏的下一帧。停在其他页上、或页面不可见时不发请求。 */
  function loadTerminal() {
    var id = state.sessionId, epoch = state.sessionEpoch;
    if (!id || state.view !== "session" || state.pane !== "screen" || !currentSession() || !currentSession().connected || document.visibilityState === "hidden") return Promise.resolve();
    if (live.ready()) return Promise.resolve();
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
   * 保留滚动容器，仅更新当前画面；回看时保留冻结副本并提示新内容。
   */
  function paintTerminal() {
    if (state.view !== "session" || state.pane !== "screen" || state.commandsOpen) return;
    var h = state.history, frame = root.querySelector(".terminal-frame");
    if (h.active && h.view.rows) { if (h.view.seq !== state.terminal.seq || h.view.epoch !== state.terminal.epoch) h.pending = 1; syncReaderControls(); return; }
    if (contentSelection()) { selectionDeferred = true; return; }
    if (touchHolding) { touchPaintPending = true; return; }
    h.view = C.copyTerminal(state.terminal);
    if (!frame) return paint();
    frame.__restoring = true; if (refreshHistoryCache()) readerHistory(frame); repaintTerminal(frame, h.view);
    if (!touchMode) frame.scrollTop = frame.scrollHeight;
    frame.__top = frame.scrollTop;
    window.requestAnimationFrame(function () { frame.__restoring = false; });
  }

  /** 下一拍隔多久：有滚轮在途就等它、刚滑过快、刚变过中速、久无变化最慢。 */
  function terminalPollGap() {
    if (live.ready()) return 5000;
    if (state.terminal.needsFull) return 0;
    if (Date.now() < interactiveUntil) return 750;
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
    if (!state.token || !state.sessionId || state.view !== "session" || state.pane !== "screen" || !currentSession() || !currentSession().connected) return;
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

  function wakeTerminal() {
    interactiveUntil = Date.now() + 4000; state.quietPolls = 0;
    // The write response already carries a frame. Wake the idle timer without racing a GET.
    if (state.view === "session" && state.pane === "screen" && !live.ready()) scheduleTerminalBeat(750);
  }
  function writeFeedback() {
    return state.terminal.rows ? { since: state.terminal.seq, epoch: state.terminal.epoch || undefined } : {};
  }
  function acceptWriteFrame(result, id, epoch, request) {
    if (!liveRequest(id, epoch)) return;
    if (result && result.frame && C.applyFrame(state.terminal, result.frame, request)) {
      state.lastFrameAt = Date.now(); state.terminal.error = ""; paintTerminal();
    }
    interactiveUntil = Date.now() + 4000;
    if (state.pane === "screen" && !live.ready()) scheduleTerminalBeat(result && result.frame ? 750 : 0);
  }
  function mapWrite(promise, callback) {
    var mapped = promise.then(callback); mapped.dispatched = promise.dispatched; return mapped;
  }
  function executeKeyBatch(job) {
    if (!liveRequest(job.id, job.epoch)) throw writeError("sequence-cancelled", "会话已切换");
    var reason = writeReason(false); if (reason) throw writeError("write-blocked", reason);
    var request = ++state.frameRequest;
    return mapWrite(api.key(job.id, job.key, newOperationId(), job.repeat, writeFeedback()), function (res) {
      acceptWriteFrame(res, job.id, job.epoch, request); return res;
    });
  }
  function mergeKeyBatch(previous, next) {
    if (previous.id === next.id && previous.epoch === next.epoch && previous.key === next.key &&
        ["up", "down", "left", "right"].indexOf(next.key) >= 0 && previous.repeat < 8) {
      return { id: previous.id, epoch: previous.epoch, key: previous.key, repeat: previous.repeat + 1 };
    }
    return null;
  }
  function executeTextBatch(job) {
    if (!liveRequest(job.id, job.epoch)) throw writeError("sequence-cancelled", "会话已切换");
    var reason = writeReason(false); if (reason) throw writeError("write-blocked", reason);
    var request = ++state.frameRequest;
    return mapWrite(api.input(job.id, job.text, newOperationId(), "insert", writeFeedback()), function (res) {
      acceptWriteFrame(res, job.id, job.epoch, request); return res;
    });
  }
  function mergeTextBatch(previous, next) {
    if (previous.id === next.id && previous.epoch === next.epoch && new TextEncoder().encode(previous.text + next.text).length <= 4096) {
      return { id: previous.id, epoch: previous.epoch, text: previous.text + next.text };
    }
    return null;
  }
  function startTerminalPoll() {
    stopTerminalPoll();
    if (state.token && state.sessionId && state.pane === "screen" && document.visibilityState !== "hidden") {
      live.open("/api/sessions/" + encodeURIComponent(state.sessionId) + "/terminal", state.token);
    }
    // 立刻来一拍：切到画面页时用户就站在那儿等，不该先干等 2 秒。
    scheduleTerminalBeat(0);
  }

  function stopTerminalPoll() {
    live.close();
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
      onFocus: function () { state.inputExpanded = true; syncCompose(); },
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
      el("button", { type: "button", class: "compose-insert", "aria-label": "插入文字，不按回车", title: "把草稿填入远端，不按回车", onClick: function () { sendInput("insert"); } }, [icon("chevronRight", 16), el("span", { text: "插入文字" })]),
      el("button", { type: "button", class: "compose-collapse", "aria-label": "收起输入", onClick: function () {
        state.inputExpanded = false; input.blur(); syncCompose();
      } }, [icon("chevronDown", 18)])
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
      open: false, hot: "", motionTimer: 0, motionRevision: 0
    };
    var current = compose;
    keypad.addEventListener("animationend", function (event) {
      if (event.target !== keypad || compose !== current) return;
      if (event.animationName === "key-hide" && keypad.dataset.motionState === "leaving") {
        finishKeypadClose(current, current.motionRevision);
      } else if (event.animationName === "key-reveal" && current.open && keypad.dataset.motionState === "entering") {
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

  function finishKeypadClose(current, revision) {
    // 旧节点或上一轮收起的回调不能影响重新打开的面板。
    if (compose !== current || current.open || current.motionRevision !== revision) return;
    if (current.motionTimer) window.clearTimeout(current.motionTimer);
    current.motionTimer = 0;
    current.keypad.hidden = true;
    delete current.keypad.dataset.motionState;
    // 退场期间仍占据布局；真正隐藏后再回收终端预留的高度。
    measureCompose();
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
    // 焦点在框里时不回写 value：那会把光标顶到末尾，正在打的字中间再也插不进。
    // 例外：框里显示的是另一个会话的草稿（点系统通知等程序性切换，焦点没离开输入框）。
    // 不强制换掉，就会显示 A 的字却发出 B 的草稿，或把 A 的字写进 B。
    var owner = state.sessionId;
    if (compose.input.value !== text && (document.activeElement !== compose.input || compose.owner !== owner)) {
      compose.input.value = text;
    }
    compose.owner = owner;

    compose.input.style.height = "auto";
    compose.input.style.height = Math.min(112, Math.max(44, compose.input.scrollHeight)) + "px";

    // 键区展开 / 收起：一次切换只做一次，切完重新量高度（`.screen` 的留白跟着变）。
    var open = !!state.keys.open;
    document.body.classList.toggle("has-keypad", open);
    var approvalOnly = state.pane === "approval" && !state.commandsOpen;
    compose.approvalOnly = approvalOnly;
    composeRoot.classList.toggle("approval-compose", approvalOnly);
    compose.toggleLabel.hidden = !approvalOnly;
    compose.commands.hidden = approvalOnly;
    compose.quick.hidden = open || (!state.inputExpanded && !approvalOnly && !state.commandsOpen);
    compose.inner.hidden = open || approvalOnly;
    if (compose.open !== open) {
      var current = compose, revision = ++current.motionRevision;
      current.open = open;
      if (current.motionTimer) window.clearTimeout(current.motionTimer);
      current.motionTimer = 0;
      if (open) {
        current.keypad.hidden = false;
        current.keypad.dataset.motionState = "entering";
      } else if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        finishKeypadClose(current, revision);
      } else {
        current.keypad.hidden = false;
        current.keypad.dataset.motionState = "leaving";
        // animationend normally closes it; this timeout covers interrupted or unsupported CSS animation.
        current.motionTimer = window.setTimeout(function () {
          finishKeypadClose(current, revision);
        }, 220);
      }
      current.toggle.className = "keytoggle" + (open ? " on" : "");
      current.toggle.setAttribute("aria-pressed", open ? "true" : "false");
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
    compose.hint.hidden = !hint || (approvalOnly && !sessionQueue(session.id).blocked()) ||
      (!state.inputExpanded && !open && !state.input.error && !state.input.sent && !writeReason(false));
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
    measureCompose();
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
    if (height > 0) document.documentElement.style.setProperty("--compose-h", height + "px");
    var frame = root.querySelector(".terminal-frame");
    if (frame && !state.history.active) { frame.scrollTop = frame.scrollHeight; frame.__top = frame.scrollTop; }
    syncReaderControls();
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
    wakeTerminal();
    // 只有纯移动类按键可以不等前一条回执；Enter 之类提交键必须等，见 core.js::PIPELINE_KEYS。
    sessionQueue(id).runBatch(executeKeyBatch, { id: id, epoch: epoch, key: name, repeat: 1 }, mergeKeyBatch,
      C.isPipelinedKey(name) ? { pipeline: true } : null).then(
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
      wakeTerminal(); var request = ++state.frameRequest;
      return api.input(id, text, input.operationId, action, writeFeedback()).then(function (res) {
        acceptWriteFrame(res, id, epoch, request); return res;
      });
    }, action === "insert" ? { pipeline: true } : null).then(
      function () {
        // 回执更新它所属的草稿；切走后也要结算成功，避免重新打开时残留已发送正文。
        if (state.drafts[id] !== input || input.revision !== revision) return;
        input.sending = false;
        input.text = "";
        input.operationId = "";
        input.sent = action === "insert" ? "已插入，未按回车" : "已发送";
        if (state.input !== input) return;
        state.inputExpanded = false;
        if (compose) {
          compose.input.value = "";
          // A completed mobile submission should release the soft keyboard and restore the reading space.
          if (document.activeElement === compose.input) compose.input.blur();
        }
        syncCompose();
        // 立即拉一帧，不用等下一个 2 秒才看到它出现。
        // The acknowledged write schedules its own prompt refresh.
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
        // unreachable（网关 5xx）同样保留：请求可能已转给电脑。这组码必须与 core.js 写队列
        // 「锁住等核对」的那组一致，否则核对后原样重发会换新操作号、电脑无法去重。
        if (["execution-unknown", "network", "timeout", "unreachable"].indexOf(err.code) < 0) {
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
    var query = (state.commandSearch || "").trim(), lowered = query.toLowerCase();
    var matches = COMMANDS.filter(function (command) { return !query || commandMatches(command, query); });
    if (!matches.length) {
      list.replaceChildren(el("li", { class: "command-empty", role: "status", text: "没有匹配的命令，试试命令名、别名或用途。" }));
      list.scrollTop = state.commandScrollTop;
      return;
    }
    var blocked = !!writeReason(true) || state.input.sending;
    list.replaceChildren.apply(list, matches.map(function (command) {
      function contains(value) { return !!query && String(value || "").toLowerCase().indexOf(lowered) >= 0; }
      var nameHit = contains(command.name);
      var aliasHit = !!query && (command.aliases || []).some(contains);
      // Compact mode hides help text; keep the field that actually produced the match.
      var detailHit = !!query && !nameHit && !aliasHit && contains(command.detail);
      var hit = aliasHit ? " command-hit-alias" : detailHit ? " command-hit-detail" : "";
      var aliases = command.aliases && command.aliases.length ? "，别名 " + command.aliases.join("、") : "";
      var button = el("button", {
        type: "button", class: "command-option" + (command.caution ? " command-caution" : "") + hit,
        "aria-label": command.name + "，" + command.detail + aliases,
        "data-focus": "command:" + command.name, disabled: blocked,
        onClick: function () { selectCommand(command.name); }
      }, [
        el("span", { class: "command-copy" }, [
          el("code", { text: command.name }),
          el("small", { class: "command-detail", text: command.detail }),
          command.aliases.length ? el("small", { class: "command-alias", text: "别名：" + command.aliases.join("、") }) : null
        ]),
        el("span", { class: "command-group", text: command.group })
      ]);
      return el("li", {}, [button]);
    }));
    list.scrollTop = state.commandScrollTop;
  }

  function commandPanel() {
    function dismiss() {
      dismissSheet(dialog, function () { if (commandSheet === dialog) closeCommands(); });
    }
    var search = el("input", {
      type: "search", class: "command-search", placeholder: "搜索命令、别名或用途",
      "aria-label": "搜索常用命令", "data-focus": "command-search", autocomplete: "off",
      value: state.commandSearch, onInput: function (event) {
        state.commandSearch = event.target.value;
        state.commandScrollTop = 0; list.scrollTop = 0;
        updateCommandList(list);
      }
    });
    var list = el("ul", { class: "commands-list", "aria-label": "Claude Code 常用命令", tabindex: 0, onScroll: function () { state.commandScrollTop = list.scrollTop; } });
    updateCommandList(list);
    var dialog = el("dialog", { class: "commands-panel command-sheet p1-dialog p1-sheet", "aria-labelledby": "commands-title", onCancel: function (event) { event.preventDefault(); dismiss(); } }, [
      el("button", { type: "button", class: "p1-grab", "aria-label": "展开底部面板", "aria-expanded": "false" }),
      el("header", { class: "commands-heading p1-header" }, [
        el("div", { class: "commands-title" }, [el("h2", { id: "commands-title", tabindex: "-1", text: "Claude Code 命令" }), el("small", { text: "16 个常用命令" })]),
        el("button", { type: "button", class: "command-close p1-close", "aria-label": "关闭常用命令", "data-focus": "command-close", onClick: dismiss }, [el("i", { text: "×", "aria-hidden": "true" })])
      ]),
      el("p", { class: "commands-hint", text: "选择后只填入草稿，不会自动发送；可补充参数后手动发送。" }),
      el("label", { class: "command-search-wrap" }, [icon("search", 17), search]),
      list,
      el("p", { class: "command-footnote", text: "命令是否可用取决于当前 Claude Code 版本与环境。" })
    ]);
    // 搜索框会把 Escape 用作清空；命令面板内统一让它先关闭弹层。
    dialog.addEventListener("keydown", function (event) {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault(); dismiss();
    }, true);
    bindMobileSheet(dialog, dismiss);
    return dialog;
  }

  var commandSheet = null, commandDialog = null, commandDialogFocus = null, afterCommandDismiss = null;
  function syncCommandAvailability() {
    if (!commandSheet) return;
    var blocked = !!writeReason(true) || state.input.sending;
    Array.prototype.forEach.call(commandSheet.querySelectorAll(".command-option"), function (option) { option.disabled = blocked; });
  }
  function syncCommandSheet() {
    var trigger = compose && compose.commands;
    if (trigger) trigger.setAttribute("aria-expanded", state.commandsOpen ? "true" : "false");
    if (state.commandsOpen) {
      if (!commandSheet) {
        commandSheet = commandPanel();
        document.body.appendChild(commandSheet);
        if (commandSheet.showModal) commandSheet.showModal(); else commandSheet.setAttribute("open", "");
        var list = commandSheet.querySelector(".commands-list");
        if (list) list.scrollTop = state.commandScrollTop;
        var heading = commandSheet.querySelector("#commands-title");
        if (heading) heading.focus({ preventScroll: true });
      }
      syncCommandAvailability();
      return;
    }
    if (!commandSheet) return;
    var old = commandSheet; commandSheet = null;
    if (old.open && old.close) old.close();
    old.remove();
    if (trigger && state.view === "session") trigger.focus({ preventScroll: true });
  }

  function openCommands() {
    if (state.commandsOpen) { closeCommands(); return; }
    state.keys.open = false;
    state.digits = false;
    state.commandSearch = "";
    state.commandScrollTop = 0;
    state.commandsOpen = true;
    rememberRoute(true);
    viewSession();
  }

  function closeCommands(after) {
    if (!state.commandsOpen) { if (after) after(); return; }
    if (after) afterCommandDismiss = { token: state.token, sessionId: state.sessionId, run: after };
    if (!restoringRoute && routeDepth > 0 && window.history.state && window.history.state.panel === "commands") {
      window.history.go(-1); return;
    }
    state.commandsOpen = false; state.commandPending = null;
    rememberRoute(false); viewSession(); syncCommandSheet();
    var pending = afterCommandDismiss; afterCommandDismiss = null;
    if (pending && pending.token === state.token && pending.sessionId === state.sessionId) pending.run();
  }

  function selectCommand(name) {
    var command = COMMANDS.filter(function (item) { return item.name === name; })[0];
    if (!command || writeReason(true) || state.input.sending) return;
    if ((state.input.text || "").trim() && state.input.text.trim() !== command.name) {
      confirmCommandReplace(command.name);
      return;
    }
    closeCommands(function () { fillInput(command.name); });
  }
  function closeCommandDialog(replace) {
    if (!commandDialog) return;
    var dialog = commandDialog;
    var pending = state.commandPending;
    commandDialog = null; state.commandPending = null; dialog.remove();
    if (replace && pending && pending.sessionId === state.sessionId && pending.revision === state.input.revision && pending.text === state.input.text && !writeReason(true)) {
      commandDialogFocus = null;
      closeCommands(function () {
        if (pending.token !== state.token || pending.sessionId !== state.sessionId || pending.revision !== state.input.revision || pending.text !== state.input.text) return;
        fillInput(pending.name);
      });
      return;
    }
    var returnFocus = commandDialogFocus; commandDialogFocus = null;
    if (returnFocus && returnFocus.isConnected) returnFocus.focus({ preventScroll: true });
  }

  function confirmCommandReplace(name) {
    if (commandDialog) return;
    commandDialogFocus = document.activeElement;
    state.commandPending = { name: name, text: state.input.text, revision: state.input.revision, sessionId: state.sessionId, token: state.token };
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
    wakeTerminal();
    sessionQueue(id).runBatch(executeTextBatch, { id: id, epoch: epoch, text: text }, mergeTextBatch, { pipeline: true }).then(function () {
    }, function (err) {
      if (!liveRequest(id, epoch)) return;
      if (err.status === 401) { disconnected(); return; }
      // 与按键板报错一致：5 秒后自动消失，只清自己这条（期间换成别的错就不动）。
      var shown = state.keys.error = C.errorText(err); syncCompose();
      clearTimeout(state.keys.errorTimer);
      state.keys.errorTimer = setTimeout(function () {
        if (state.keys.error === shown) { state.keys.error = ""; syncCompose(); }
      }, 5000);
    });
  }

  function liveKeyboardTarget(event) {
    return !event.defaultPrevented && !(p1 && p1.reading()) && state.view === "session" && state.pane === "screen" && !state.history.active &&
      event.target.closest && !event.target.closest("button,input,textarea,select,a,[contenteditable=true]") && event.target.closest(".terminal-frame");
  }
  function terminalKeyboardHint() {
    return terminalTabNavigation ? "Tab 切换页面焦点 · Ctrl+M 恢复终端按键" : "Ctrl+M 切换页面焦点模式，再按 Tab 离开终端";
  }
  document.addEventListener("keydown", function (event) {
    if (liveKeyboardTarget(event)) document.body.classList.add("has-terminal-keyboard");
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
    var target = hit.turn !== undefined ? root.querySelector('[data-turn="' + hit.turn + '"]') : root.querySelectorAll('[data-snap="' + (hit.n || 0) + '"] .term-line')[hit.row];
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
      closeHistory(); pauseReader(); startTerminalPoll(); viewSession(); return;
    }
    startTerminalPoll(); f.busy = true; updateSearchStatus();
    api.history(id, null, hit.n).then(function (res) {
      if (!liveRequest(id, epoch) || revision !== searchRevision || searchState !== f) return;
      var snap = (res.snaps || [])[0];
      if (!snap || snap.n !== hit.n) throw writeError("history-unavailable", "这屏历史已不再保留，请重新搜索");
      historySeq++;
      pauseReader();
      state.history.n = snap.n; state.history.stack = [{ n: snap.n, view: historyView(snap) }];
      state.history.more = !!res.more; state.history.loading = false; state.history.error = ""; state.history.empty = false;
      state.history.fetched = true; state.history.cacheVersion = readerVersion();
      f.busy = false; viewSession();
    }).catch(function (err) {
      if (!liveRequest(id, epoch) || revision !== searchRevision || searchState !== f) return;
      if (err.status === 401) { disconnected(); return; }
      f.busy = false; f.error = err.code === "history-unavailable" ? "这屏历史已不再保留，请重新搜索" : C.errorText(err); viewSession();
    });
  }

  function switchSessionPane(pane) {
    var alreadyHere = state.pane === pane && !state.commandsOpen;
    state.commandsOpen = false;
    state.pane = pane;
    // Explicit navigation cancels history reads and delayed search reveals.
    closeHistory();
    if (pane === "screen") startTerminalPoll(); else stopTerminalPoll();
    rememberRoute(false);
    viewSession();
    if (alreadyHere && pane === "approval") {
      var heading = root.querySelector("#approval-title");
      if (heading) heading.focus({ preventScroll: true });
    }
  }

  function viewSession() {
    var session = currentSession();
    if (!session) { closeSession(); return; }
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
        onClick: function () { switchSessionPane(pane); }
      }, [glyph, label]);
    }

    var tabs = el("div", { class: "session-tabs", role: "group", "aria-label": "会话视图" }, [
      tab("screen", "画面", "查看终端画面", icon("terminal", 16)),
      tab("record", "记录", "查看会话记录", icon("message", 16)),
      el("button", { type: "button", class: "session-search-trigger", "aria-label": "搜索终端与记录", "aria-pressed": searchState.open ? "true" : "false", onClick: toggleSearch }, [icon("search", 16)]),
      el("button", { type: "button", class: "screen-copy", "aria-label": "复制当前画面", onClick: copyScreen }, [icon("copy", 16), el("span", { class: "sr-only", text: "复制" })]),
      el("button", { type: "button", class: "screen-touch", "aria-label": "开启触控点按", "aria-pressed": "false", "data-focus": "touch",
        title: "点按此画面", hidden: state.pane !== "screen" || touchMode, onClick: toggleTouch }, [icon("hand", 16), el("span", { class: "screen-touch-label", text: "点按" })]),
      hasApproval ? tab("approval", state.approval.status === "done" ? "审批结果" : "待审批 1", "查看待审批操作", icon("shield", 16), "warn") : null,
      el("span", { class: "session-tabs-spacer", text: (state.device || {}).permission === "read" ? "只读" : "" }),
      el("button", { type: "button", class: "screen-full", "aria-label": "全屏阅读", onClick: function () { p1.fullscreen(); } }, [icon("expand", 18)])
    ]);
    var content;
    if (state.pane === "approval") content = approvalCard(session);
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
    var screenPrint = [state.terminal.error];
    // 顶栏只放对话名：那里横向只剩不到 200px，再排两段两边都会被截断。
    var header = top({ back: closeSession, backLabel: "返回会话列表", title: session.title || session.label });
    header.querySelector(".p2-trigger").remove();
    header.classList.add("session-top");
    header.appendChild(el("button", { type: "button", class: "p1-more", "aria-label": "更多会话操作", "data-focus": "session-more", onClick: p1.menu }, [icon("more", 20)]));
    var terminalSequence = state.terminal.seq;
    show(screen([header, el("div", { class: "conversation" }, [offlineBanner(), tabs, searchState.open ? searchBar() : null, content])]), "session", JSON.stringify([state.offline, state.entry, (state.device || {}).permission, session, record, state.approval, state.pane, state.unread, searchState, screenPrint]), function () {
      var liveFrame = root.querySelector(".live-panel .terminal-frame");
      if (liveFrame) {
        if (!state.history.view.rows) state.history.view = C.copyTerminal(state.terminal);
        if (!state.history.active && state.terminal.seq !== terminalSequence) repaintTerminal(liveFrame, state.terminal);
        if (!state.history.active && !touchMode) liveFrame.scrollTop = liveFrame.scrollHeight;
        syncReaderControls();
      }
      var hit = searchState.matches[searchState.index];
      if (searchState.open && !state.commandsOpen && !searchState.busy && !searchState.error && hit &&
        (hit.turn !== undefined ? state.pane === "record" : state.pane === "screen" && (hit.n ? state.history.stack.some(function (item) { return item.n === hit.n; }) : true))) highlightSearchHit(hit);
    });
    syncCommandSheet();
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
        appearanceSetting()
      ]),
      el("div", { class: "device-controls" }, [handoffCard(), el("p", { class: "security" }, [icon("shield", 16), "密钥留在电脑，可随时撤销访问。"]), el("button", { type: "button", class: "btn danger logout", "data-focus": "logout", onClick: confirmLogout }, [icon("power", 17), "退出此设备"])])
    ])]), "device", JSON.stringify([state.offline, state.entry, state.computer, device, state.lan, state.handoffError, !!state.handoffPending, state.appearance]));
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

  // ── 电脑操作 ────────────────────────────────────────────
  function appName(exe) { return exe.replace(/\.exe$/i, ""); }
  // 电脑端重启后编号从头来，带上时间才不会张冠李戴
  function deskKey(step) { return step.id + ":" + step.timeMs; }
  function openDesktop() { p1.reset(); activeOverlay = ""; rememberRoute(true, "desktop"); viewDesktop(); loadDesktop(); }
  function loadDesktop() {
    var desk = state.desk;
    if (desk.busy) return;
    desk.busy = true;
    api.desktop().then(function (data) {
      desk.control = data.control; desk.steps = data.steps; desk.error = "";
      var images = Object.create(null);
      desk.steps.forEach(function (step) { var key = deskKey(step); if (key in desk.images) images[key] = desk.images[key]; });
      desk.images = images;
      return loadDeskImages(desk);
    }).catch(function (err) {
      if (err.code !== "aborted") desk.error = C.errorText(err);
    }).then(function () {
      desk.busy = false;
      if (desk === state.desk && state.view === "desktop") viewDesktop();
    });
  }
  /** 从新到旧一张一张取，外网慢时也能先看到最新那步。 */
  function loadDeskImages(desk) {
    if (desk !== state.desk || state.view !== "desktop") return undefined;
    viewDesktop();
    var next = desk.steps.filter(function (step) { return step.hasImage && !(deskKey(step) in desk.images); })[0];
    if (!next) return undefined;
    return api.desktopImage(next.id).then(function (data) { return data.image; }, function (err) {
      // 连不上就停，下一轮再取；已经被清掉的不再问
      if (err.status !== 404) throw err;
      return "";
    }).then(function (image) { desk.images[deskKey(next)] = image; return loadDeskImages(desk); });
  }
  function deskStep(step) {
    var image = state.desk.images[deskKey(step)];
    var time = new Date(step.timeMs).toLocaleTimeString("zh-CN", { hour12: false });
    return el("li", {}, [
      el("b", { text: step.title }),
      el("small", { class: step.ok ? "" : "bad", text: [appName(step.app), time, step.note].join(" · ") }),
      image ? el("button", { type: "button", class: "desk-shot", "aria-label": "放大截图：" + step.title, "data-focus": "shot:" + step.id, onClick: function () { zoomShot(image); } }, [el("img", { src: image, alt: "" })]) : null
    ]);
  }
  function viewDesktop() {
    var desk = state.desk, now = state.desktop, canStop = (state.device || {}).permission === "approve";
    var rows = (desk.steps || []).map(deskStep);
    if (now && now.running) rows.unshift(el("li", {}, [el("b", { text: now.title }), el("small", { text: appName(now.app) + " · 正在进行" })]));
    if (!rows.length) rows.push(el("li", {}, [el("small", { text: desk.error || (desk.steps ? "最近没有电脑操作。" : "正在读取…") })]));
    var foot = !desk.control
      ? [el("button", { type: "button", class: "btn outline", disabled: true, text: "AI 已停止操作电脑" }), el("p", { class: "note", text: "要恢复，请在电脑的 cc-bridge 设置里重新选「可以操作」。" })]
      : canStop
        ? [el("button", { type: "button", class: "btn danger", disabled: state.offline, "data-focus": "desk-stop", text: "停止 AI 操作电脑", onClick: confirmStop })]
        : [el("p", { class: "note", text: "这台手机只有查看权限，请在电脑上停止。" })];
    show(screen([top({ back: backFromDevice, backLabel: "返回会话列表", title: "电脑操作" }), el("div", { class: "desk-page" }, [
      offlineBanner(), el("ol", { class: "desk-list" }, rows), el("div", { class: "desk-foot" }, foot)
    ])]), "desktop", JSON.stringify([state.offline, now, desk.steps, desk.control, desk.error, canStop, Object.keys(desk.images)]));
    rememberRoute(false);
  }
  /** 与退出确认框共用 `exitDialog`：同时只会有一个，系统返回键关闭也走同一条路。 */
  function showDialog(attrs, children, reopen) {
    openOverlay(reopen);
    exitDialog = el("dialog", Object.assign({ "aria-modal": "true", onCancel: function (event) { event.preventDefault(); dismissOverlay(); } }, attrs), children);
    document.body.appendChild(exitDialog);
    if (typeof exitDialog.showModal === "function") exitDialog.showModal();
    else exitDialog.setAttribute("open", "");
  }
  function zoomShot(image) {
    if (exitDialog) return;
    showDialog({ class: "desk-zoom", "aria-label": "截图", onClick: dismissOverlay }, [el("img", { src: image, alt: "" })], function () { zoomShot(image); });
  }
  function confirmStop() {
    if (exitDialog) return;
    var desk = state.desk;
    var feedback = el("p", { class: "bad", role: "alert", hidden: true });
    var cancel = el("button", { type: "button", class: "btn outline", text: "取消", onClick: dismissOverlay });
    var stop = el("button", { type: "button", class: "btn danger", text: "停止", onClick: function () {
      stop.disabled = true; feedback.hidden = true;
      api.stopDesktop().then(function () {
        desk.control = false;
        if (stop.isConnected) dismissOverlay();
      }, function (err) {
        if (err.status === 401) { closeExit(); disconnected(); return; }
        stop.disabled = false; feedback.hidden = false;
        feedback.textContent = err.code === "execution-unknown" ? "没收到电脑的回复，可以再按一次停止。" : C.errorText(err);
      });
    } });
    showDialog({ class: "exit-dialog", role: "alertdialog", "aria-labelledby": "stop-title" }, [
      el("h2", { id: "stop-title", text: "停止 AI 操作电脑？" }),
      el("p", { text: "正在做的操作会立即停下。之后 AI 只能看，要在电脑上才能重新允许操作。" }),
      feedback, el("div", { class: "dialog-actions" }, [cancel, stop])
    ], confirmStop);
    cancel.focus();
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
    else if (state.view === "desktop") viewDesktop();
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
    // 渲染抛异常也要续上下一轮：否则一次意外就让列表与状态永久停更。
    Promise.all(jobs).then(scheduleNextPoll, function (err) {
      if (window.console) console.error("[poll]", err);
      scheduleNextPoll();
    });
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
      // 盯着电脑操作看时要更跟手
      state.timer = setTimeout(poll, state.view === "desktop" ? 2000 : POLL_MS);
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
    if (route.view === "desktop") { p1.reset(); viewDesktop(); loadDesktop(); return; }
    if (route.view !== "session" || !currentSession()) { closeSession(); return; }
    var panel = route.panel || "";
    var wasHistory = state.history.active;
    state.pane = ["screen", "record", "approval"].indexOf(route.pane) >= 0 ? route.pane : "screen";
    state.commandsOpen = panel === "commands";
    state.keys.open = panel === "keys";
    state.history.active = panel === "history" && state.pane === "screen";
    if (!state.history.active) closeHistory();
    if (state.pane === "screen") startTerminalPoll();
    else stopTerminalPoll();
    viewSession();
    if (state.pane === "record") loadTranscript();
    if (state.history.active && !wasHistory) {
      if (!state.history.fetched) loadHistory(null, true);
      else updateHistoryDom(true);
    }
  }

  window.addEventListener("popstate", function (event) {
    if (!state.token) return;
    var route = event.state, overlay = route && overlayRoutes[route.overlay];
    var afterCommand = afterCommandDismiss; afterCommandDismiss = null;
    p1.close(); p2.close(); closeExit(); activeOverlay = "";
    routeDepth = route && route.ccBridgeMobile === true && Number.isSafeInteger(route.depth) ? route.depth : 0;
    restoringRoute = true;
    try {
      restoreRoute(route);
      // 面板可能是老版本登记的、没有恢复回调：先确认可调用，否则一处异常会把后面的
      // rememberRoute 与 dismiss 回调全部跳掉。
      if (overlay && typeof overlay.reopen === "function" && overlay.token === state.token && (!overlay.sessionId || overlay.sessionId === state.sessionId && currentSession())) { activeOverlay = route.overlay; overlay.reopen(); }
    } finally { restoringRoute = false; }
    rememberRoute(false);
    var after = afterOverlayDismiss; afterOverlayDismiss = null;
    if (after && after.token === state.token) after.run();
    if (afterCommand && afterCommand.token === state.token && afterCommand.sessionId === state.sessionId) afterCommand.run();
  });

  // 从 bfcache 回到这一页（跳到直连地址打不开、按了返回）：`show()` 不会重跑，
  // 跳转前挂上的「正在切换」会原样留着，把按钮永久锁死。回来就作废它。
  window.addEventListener("pageshow", function (event) {
    if (!event.persisted || !state.handoffPending) return;
    state.handoffPending = null;
    state.handoffError = "";
    paint();
  });

  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") {
      stopPolling();
      live.close();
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

  // A half-height sheet on a short (or keyboard-shrunk) phone leaves little room for
  // fixed chrome. Compact mode keeps the same 50% height but hides command help text
  // so at least one command row stays reachable above the list.
  function sheetMode() {
    var style = document.documentElement.style;
    var height = parseFloat(style.getPropertyValue("--app-height")) || window.innerHeight;
    if (window.innerWidth >= 768 && height > 500) return "";
    var half = parseFloat(style.getPropertyValue("--sheet-half-height")) || height * 0.5;
    var limits = getComputedStyle(document.documentElement);
    var compactBelow = parseFloat(limits.getPropertyValue("--sheet-compact-height")) || 320;
    var ultraBelow = parseFloat(limits.getPropertyValue("--sheet-ultra-height")) || 200;
    if (half > 0 && half < ultraBelow) return "ultra";
    if (half > 0 && half < compactBelow) return "compact";
    return "";
  }
  function applySheetMode(panel, mode) {
    panel.classList.toggle("sheet-compact", mode === "compact" || mode === "ultra");
    panel.classList.toggle("sheet-ultra", mode === "ultra");
  }
  function syncSheetModes() {
    var mode = sheetMode();
    Array.prototype.forEach.call(document.querySelectorAll(".p1-dialog.p1-sheet"), function (panel) {
      applySheetMode(panel, mode);
    });
  }

  // Keep the shell and fixed composer aligned with both keyboard and browser-chrome viewport changes.
  var viewport = window.visualViewport;
  var viewportFitFrame = 0;
  var viewportFitTimer = 0;
  var fitViewport = function () {
    // 缩放后的 CSS 高度要还原成布局尺度；平移偏移不等于键盘遮挡。
    var scale = viewport ? viewport.scale || 1 : 1;
    var height = viewport ? viewport.height * scale : window.innerHeight;
    var offset = viewport && Math.abs(scale - 1) <= 0.01 ? viewport.offsetTop : 0;
    // 软键盘弹出时 iOS 只缩视觉视口、布局视口不动 ⇒ `position:fixed;bottom:0` 的元素
    // 会被键盘盖住。两者之差就是键盘占掉的高度，把输入条按它顶上去。
    // Android（键盘会让布局视口一起缩）算出来是 0，不影响。
    var covered = viewport ? Math.max(
      0,
      Math.round(document.documentElement.clientHeight - height - offset)
    ) : 0;
    if (!(height > 0)) return;
    var style = document.documentElement.style;
    var nextHeight = Math.round(height) + "px", nextHalfHeight = Math.round(height * 0.5) + "px", nextBottom = covered + "px";
    // 过渡补测时数值通常不变，避免反复布局和把终端滚回底部。
    if (style.getPropertyValue("--app-height") === nextHeight && style.getPropertyValue("--sheet-half-height") === nextHalfHeight && style.getPropertyValue("--compose-bottom") === nextBottom) return;
    style.setProperty("--app-height", nextHeight);
    style.setProperty("--sheet-half-height", nextHalfHeight);
    style.setProperty("--compose-bottom", nextBottom);
    // Keyboard transitions can settle after blur; remeasure the composer with the final viewport.
    measureCompose(); syncReaderControls(); syncSheetModes();
  };
  var scheduleViewportFit = function () {
    if (!viewportFitFrame) viewportFitFrame = window.requestAnimationFrame(function () {
      viewportFitFrame = 0;
      fitViewport();
    });
    // 一些手机先发 resize/失焦，再结束键盘动画，最终数值变化没有新事件。
    // 只在过渡后 1.2 秒内有限补测；系统收键盘仍保留输入焦点时也能恢复。
    if (viewportFitTimer) window.clearTimeout(viewportFitTimer);
    var step = 0, delays = [80, 160, 240, 320, 400];
    var settle = function () {
      fitViewport();
      step++;
      viewportFitTimer = step < delays.length ? window.setTimeout(settle, delays[step]) : 0;
    };
    viewportFitTimer = window.setTimeout(settle, delays[0]);
  };
  window.addEventListener("resize", function () { syncTabletWorkspace(); measureCompose(); syncSheetModes(); });
  if (viewport) {
    var viewportChanged = function () { fitViewport(); scheduleViewportFit(); };
    viewport.addEventListener("resize", viewportChanged, { passive: true });
    viewport.addEventListener("scroll", viewportChanged, { passive: true });
  }
  window.addEventListener("resize", scheduleViewportFit, { passive: true });
  window.addEventListener("orientationchange", scheduleViewportFit);
  window.addEventListener("pageshow", scheduleViewportFit);
  document.addEventListener("focusout", function (event) {
    var target = event.target;
    if (!target || !/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
    scheduleViewportFit();
  });
  fitViewport();
  // 跟踪原生触摸起止，避免手指尚未离开时自动恢复实时。
  // 不绑在画面元素上——它每 2 秒被 `paint()` 重建一次，绑上去第一帧之后就失效了。
  attachTerminalSwipe(root);
  attachTerminalTap(root);
  boot();
})();
