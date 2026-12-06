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
  /** 画面的轮询间隔。比页面状态快一倍多：画面是用来「盯着看」的，5 秒一眼太慢。 */
  var TERMINAL_POLL_MS = 2000;
  /** 「画面翻页」偏好存在这个浏览器的哪个键里（`swipe` / `bar`，见设置页）。 */
  var PAN_KEY = "ccBridge.mobilePanMode";
  /** 竖滑每移动这么多像素算一格滚轮。太密会把一次轻滑变成十几格。 */
  var SWIPE_STEP = 28;
  /** 方向判定阈值：小于这个距离的位移既不算横也不算竖（多半是点击时的手抖）。 */
  var SWIPE_SLOP = 10;
  /** 竖滑要明显压过横滑才归竖：否则想横滑看长行时会被判成翻页。 */
  var SWIPE_RATIO = 1.2;
  /** 两次滚轮请求至少隔这么久；间隔内的格数合并成一个请求。 */
  var WHEEL_GAP_MS = 120;
  /** 一个请求最多合并几格，与 Rust `clamp(1, 8)` 一致。 */
  var WHEEL_MAX_STEPS = 8;

  var state = {
    token: "",
    computer: "",
    device: null,
    /** 手里这枚令牌是为哪个入口发的：`tunnel`（外网）或 `lan`（局域网直连）。 */
    entry: "",
    /** 电脑的局域网地址；只有经外网入口连着、且电脑开了直连时才有。 */
    lan: null,
    sessions: [],
    offline: false,
    /** 「切换到直连」没成功时的原因；成功与否都只影响那张卡片。 */
    handoffError: "",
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
    /** 画面的轮询定时器：只在「屏幕」这一页上跑，2 秒一拍。 */
    terminalTimer: 0,
    /**
     * 底部输入条的状态。`text` 是唯一真源——DOM 里的 `value` 只是它的投影，
     * 所以任何一次重画之后都能把用户打了一半的字还原回去。
     */
    input: { text: "", sending: false, error: "", sent: "", operationId: "" },
    timer: 0,
    view: "",
    /** 当前页面最后一次画出来时的内容指纹。 */
    painted: "",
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
    }
  };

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
    state.token = "";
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
    check: "M20 6 9 17l-5-5", lock: "M5 11h14v9H5zM7 11V7a5 5 0 0 1 10 0v4",
    power: "M18.36 6.64a9 9 0 1 1-12.73 0M12 2v10",
    message: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z",
    copy: "M9 9h11v13H7V9zM5 15H2V2h13v3",
    alert: "M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0zM12 9v4M12 17h.01",
    arrowDown: "M12 5v14M5 12l7 7 7-7",
    arrowUp: "M12 19V5M5 12l7-7 7 7"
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
  function show(node, view, fingerprint) {
    if (state.view === view && fingerprint && state.painted === fingerprint) return;
    var sameView = state.view === view;
    // `.terminal-frame` 也在里面：画面每 2 秒重画一次，滚动位置一跳回顶部就没法看了。
    var oldList = root.querySelector(".message-list,.session-list,.approval-detail-list,.terminal-frame");
    if (oldList) state.scrollOffsets[oldList.className] = oldList.scrollTop;
    var focused = document.activeElement;
    var focusKey = sameView && root.contains(focused) ? focused.getAttribute("data-focus") : "";
    state.view = view; state.painted = fingerprint || "";
    root.replaceChildren(node);
    var list = root.querySelector(".message-list,.session-list,.approval-detail-list,.terminal-frame");
    if (list) list.scrollTop = state.scrollOffsets[list.className] || 0;
    if (focusKey) {
      var targets = root.querySelectorAll("[data-focus]");
      for (var i = 0; i < targets.length; i++) if (targets[i].getAttribute("data-focus") === focusKey) targets[i].focus({ preventScroll: true });
    }
    // 输入条在 `#app` 之外，`replaceChildren` 管不到它：页面换了要跟着显示/收起。
    // 这里是**所有页面渲染的唯一出口**，所以放这一处就够（`state.view` 在上一行已更新）。
    syncCompose();
  }
  function screen(children) {
    return el("div", { class: "screen" }, [children[0], el("main", { class: "content" }, children.slice(1))]);
  }
  function top(options) {
    options = options || {};
    return el("header", { class: "top" }, [
      el("div", { class: "who" }, [
        options.back ? el("button", { type: "button", class: "back", "aria-label": options.backLabel || "返回", "data-focus": "back", onClick: options.back }, [icon("chevronLeft", 22)]) : null,
        el("img", { class: "brand", src: document.querySelector('link[rel="icon"]').getAttribute("href"), width: 32, height: 32, alt: "CC Bridge" }),
        el("b", { title: options.title || "CC Bridge", text: options.title || "CC Bridge" })
      ]),
      options.status === false ? null : el("button", { type: "button", class: "connection-status " + (state.offline ? "warn" : "ok"), "aria-label": "查看当前连接", "data-focus": "connection", onClick: viewDevice }, [
        el("span", { class: "connection-label", text: state.offline ? "离线" : state.entry === "lan" ? "直连" : "已连接" }), icon("chevronRight", 13)
      ])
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
      el("div", { class: "permissions" }, [el("h2", { text: "手机访问权限" }), el("span", {}, [icon("check"), "查看会话与记录"]), el("span", {}, [icon(approve ? "check" : "lock"), approve ? "允许或拒绝单次审批" : "不允许提交审批"]), el("p", { class: "security" }, [icon("shield", 16), "密钥留在电脑，可随时撤销访问。"])]),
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
    var previous = currentSession();
    state.computer = data.computerName || state.computer;
    state.device = data.device;
    state.sessions = data.sessions || [];
    state.entry = data.entry || state.entry;
    // 只有经外网入口连着时，局域网地址才有意义（「切换到直连」）；电脑随时可能把直连关掉，所以每次都重取。
    state.lan = state.entry === "tunnel" && Array.isArray(data.lan) ? data.lan : null;
    var current = currentSession();
    // Keep the completed result readable, but release it when the next real request arrives.
    if (state.approval.status === "done" && current && awaitingPermission(current) &&
        (!previous || !awaitingPermission(previous) || (current.agent || {}).msg !== state.approval.operation)) {
      state.approval = { status: "", action: "", error: "" };
    }
  }

  function sessionRow(session) {
    var info = C.sessionState(session);
    return el("button", { type: "button", class: "session", "data-focus": "session:" + session.id, onClick: function () { openSession(session.id); } }, [
      el("span", { class: "session-symbol" }, [icon("terminal", 21)]), el("span", { class: "grow" }, [
        el("b", { text: session.label }), el("small", { text: session.server }), session.cwd ? el("code", { text: session.cwd }) : null,
        info.text ? el("span", { class: "state " + info.tone, text: info.text }) : null
      ]), icon("chevronRight", 16)
    ]);
  }
  function visibleSessions() {
    var query = state.search.trim().toLocaleLowerCase();
    return state.sessions.filter(function (session) {
      var matches = [session.label, session.server, session.cwd || ""].join(" ").toLocaleLowerCase().indexOf(query) >= 0;
      var pending = awaitingPermission(session);
      return matches && (state.filter === "all" || (state.filter === "pending" ? pending : session.connected && session.agent && session.agent.state === "working"));
    });
  }
  function updateSessionList() {
    var list = root.querySelector(".session-list");
    if (!list) return;
    var focused = document.activeElement;
    var focusKey = list.contains(focused) ? focused.getAttribute("data-focus") : "";
    var top = list.scrollTop;
    var rows = visibleSessions().map(sessionRow);
    if (!rows.length) rows.push(el("div", { class: "empty" }, [symbol(state.sessions.length ? "search" : "terminal"), el("h2", { text: state.sessions.length ? "没有匹配的会话" : "暂无会话" }), el("p", { text: state.sessions.length ? "换个搜索词或筛选条件试试。" : "在电脑端打开终端会话后，即可在此查看。" })]));
    list.replaceChildren.apply(list, rows); list.scrollTop = top;
    if (focusKey) {
      var targets = list.querySelectorAll("[data-focus]");
      for (var j = 0; j < targets.length; j++) if (targets[j].getAttribute("data-focus") === focusKey) targets[j].focus({ preventScroll: true });
    }
    var count = root.querySelector(".session-count");
    count.textContent = (state.computer || "我的电脑") + " · " + state.sessions.length + " 个";
    var filters = root.querySelectorAll(".session-filters button");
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
        el("button", { type: "button", class: "btn outline", text: state.handoffError ? "重试直连" : "切换为同一网络直连", disabled: state.offline, "data-focus": "handoff", onClick: startHandoff }),
        state.handoffError ? el("button", { type: "button", class: "btn outline", text: "继续使用外网", onClick: function () { state.handoffError = ""; viewDevice(); } }) : null
      ]),
      !state.handoffError ? el("p", { class: "note", text: "手机与电脑需在同一 Wi-Fi。" }) : null
    ]);
  }


  /** 点「切换」：向外网页面要一张交接票，然后整页跳到局域网地址，由那边凭票发这一侧的令牌。 */
  function startHandoff(event) {
    var button = event.currentTarget;
    button.disabled = true;
    button.textContent = "正在切换…";
    api.handoff().then(
      function (res) {
        if (!state.token) return;
        // 用跳转而不是替换：电脑有多个网卡时地址可能挑错、页面打不开，「后退」还能回到这一页。
        window.location.assign(C.handoffUrl(res.lanUrl, res.ticket));
      },
      function (err) {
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

  function viewApp() {
    var fingerprint = JSON.stringify([state.offline, state.entry, state.computer, state.sessions]);
    // A poll must not recreate the focused search input or dismiss the phone keyboard.
    if (state.view === "app" && root.querySelector(".session-list")) {
      if (state.painted === fingerprint) return;
      state.painted = fingerprint;
      var header = root.querySelector(".top");
      var headerFocused = header.contains(document.activeElement);
      header.replaceWith(top());
      if (headerFocused) root.querySelector(".connection-status").focus({ preventScroll: true });
      var banner = root.querySelector(".offline-banner"); banner.hidden = !state.offline;
      updateSessionList(); return;
    }
    var input = el("input", { type: "search", placeholder: "搜索名称、服务器或目录", "aria-label": "搜索手机会话", autocomplete: "off", onInput: function (event) { state.search = event.target.value; updateSessionList(); } });
    input.value = state.search;
    var filters = [{ value: "all", label: "全部", aria: "筛选全部会话" }, { value: "pending", label: "待审批", aria: "筛选待审批会话" }, { value: "running", label: "进行中", aria: "筛选进行中会话" }].map(function (item) {
      return el("button", { type: "button", "data-filter": item.value, "data-focus": "filter:" + item.value, "aria-label": item.aria, "aria-pressed": state.filter === item.value ? "true" : "false", onClick: function () { state.filter = item.value; updateSessionList(); } }, [item.label, el("span", { text: "0" })]);
    });
    show(screen([top(), el("div", { class: "sessions-page" }, [offlineBanner(), el("div", { class: "section" }, [el("h1", { text: "会话" }), el("small", { class: "session-count" })]), el("label", { class: "search" }, [icon("search", 19), input]), el("div", { class: "session-filters", role: "group", "aria-label": "筛选会话" }, filters), el("div", { class: "session-list", "aria-label": "会话列表", tabindex: 0 })])]), "app", fingerprint);
    updateSessionList();
  }


  // ── 会话页 ──────────────────────────────────────────────
  function currentSession() {
    for (var i = 0; i < state.sessions.length; i++) {
      if (state.sessions[i].id === state.sessionId) return state.sessions[i];
    }
    return null;
  }

  function openSession(id) {
    state.sessionId = id;
    state.scrollOffsets['message-list'] = 0; state.scrollOffsets['approval-detail-list'] = 0; state.scrollOffsets['terminal-frame'] = 0;
    // 默认落在「记录」：那是唯一一定有内容的视图（画面要等电脑端推第一帧，还可能压根没开终端）。
    // 「画面」排在第一个 tab，一眼就能看到，点一下就切过去。
    state.pane = "record"; state.unread = false;
    state.transcript = freshTranscript();
    state.terminal = C.emptyTerminal();
    // 审批卡的状态属于上一个会话：换会话时清掉，别把「已允许」带到另一个终端上。
    state.approval = { status: "", action: "", error: "" };
    // 输入条同理：打了一半的字不该跟着换会话，那是发给上一个终端的。
    state.input = { text: "", sending: false, error: "", sent: "", operationId: "" };
    viewSession();
    // 不等下一轮轮询：一进来就读一次。
    loadTranscript();
  }

  function closeSession() {
    stopTerminalPoll();
    state.sessionId = "";
    state.terminal = C.emptyTerminal();
    // 历史是这台会话的画面，换了会话不能留着（否则「看历史」会先闪一下上一个会话的屏）。
    state.history.active = false;
    state.history.stack = [];
    state.history.view = C.emptyTerminal();
    state.history.n = 0;
    state.input = { text: "", sending: false, error: "", sent: "", operationId: "" };
    viewApp();
  }

  /** 一轮：用户的发言在右，Claude Code 的回答回在左下。 */
  function turnNode(turn) {
    return el("div", { class: "turn" }, [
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
        : "这一种只能在电脑上处理。处理之前它不会继续。";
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
    if (!session || !awaitingPermission(session) || state.offline || (state.device || {}).permission !== "approve" || state.approval.status === "submitting" || state.approval.status === "done") return;
    var id = session.id;
    var operation = (session.agent || {}).msg || "";
    state.approval = { status: "submitting", action: action, error: "", operation: operation };
    paint();
    api.approve(id, action, (session.agent || {}).approvalId).then(
      function () {
        if (!state.token || state.sessionId !== id) return;
        state.approval = { status: "done", action: action, error: "", operation: operation };
        paint();
        // 键已经写进终端：立刻拉一轮，状态很快会从「等你确认」变成「处理中」。
        poll();
      },
      function (err) {
        if (!state.token || state.sessionId !== id) return;
        if (err.status === 401) {
          disconnected();
          return;
        }
        state.approval = { status: "error", action: action, error: C.errorText(err) };
        paint();
      }
    );
  }

  function copyOperation(value, button) {
    var feedback = button.querySelector("span");
    if (!navigator.clipboard || !navigator.clipboard.writeText) { feedback.textContent = "长按复制"; return; }
    navigator.clipboard.writeText(value).then(function () { feedback.textContent = "已复制"; }, function () { feedback.textContent = "长按复制"; });
  }
  function approvalCard(session) {
    var approval = state.approval;
    var done = approval.status === "done";
    var canApprove = (state.device || {}).permission === "approve";
    var disabled = !canApprove || state.offline || approval.status === "submitting" || !awaitingPermission(session);
    var operation = (done ? approval.operation : (session.agent || {}).msg) || "Claude Code 请求确认下一步操作，请核对电脑终端。";
    var details = el("ul", { class: "approval-detail-list", "aria-label": "审批详情列表", tabindex: 0 }, [
      el("li", { class: "operation" }, [el("pre", { text: operation }), el("button", { type: "button", "aria-label": "复制操作内容", "data-focus": "copy", onClick: function (event) { copyOperation(operation, event.currentTarget); } }, [icon("copy", 14), el("span", { "aria-live": "polite", text: "复制" })])]),
      el("li", {}, [el("dl", { class: "approval-scope" }, [kv("执行位置", session.server), kv("工作目录", session.cwd || "未上报"), kv("授权范围", "仅限本次操作")])]),
      approval.status === "error" ? el("li", { class: "msg bad", role: "alert", text: approval.error }) : null
    ]);
    return el("section", { class: "approval", "aria-labelledby": "approval-title" }, [
      el("h2", { id: "approval-title", class: done ? "good" : "warn", tabindex: -1, "data-focus": "approval-title" }, [icon(done ? "check" : "shield", 20), done ? approval.action === "deny" ? "已拒绝本次操作" : "已允许本次操作" : "操作确认"]),
      details,
      done ? el("p", { class: "approval-result", role: "status", text: "已同步到电脑。" }) : el("div", { class: "approval-footer" }, [
        !canApprove ? el("p", { class: "msg warn", text: "只读设备，请在电脑上审批。" }) : state.offline ? el("p", { class: "msg warn", text: "离线，重连后可审批。" }) : null,
        el("div", { class: "approval-actions" }, [el("button", { type: "button", class: "btn outline", text: "拒绝", disabled: disabled, "data-focus": "deny", onClick: function () { submitApproval("deny"); } }), el("button", { type: "button", class: "btn primary", text: approval.status === "submitting" ? "提交中…" : "允许一次", disabled: disabled, "data-focus": "allow", onClick: function () { submitApproval("allow"); } })])
      ])
    ]);
  }


  function missingText(reason) {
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

  /** 终端画面。等宽字体下一列就是一个 `ch`，所以光标按 `cursor.x` 直接定位。 */
  function terminalFrame(term, label) {
    var frame = el("div", { class: "terminal-frame", tabindex: 0, role: "region", "aria-label": label || "终端当前画面" });
    if (!term.rows) {
      frame.appendChild(el("p", { class: "muted", role: "status", text: state.offline ? "离线，画面暂停。" : "正在获取画面…" }));
      return frame;
    }
    // 底色与默认前景跟电脑端的终端主题走：主题是浅色的人不该看到一块黑底。
    if (term.defaultBg) frame.style.backgroundColor = term.defaultBg;
    if (term.defaultFg) frame.style.color = term.defaultFg;
    for (var y = 0; y < term.rows; y++) {
      var spans = term.lines[y] || [];
      var row = el("div", { class: "term-line" }, spans.map(function (span) { return termSpan(span, term); }));
      if (term.cursor && term.cursor.visible && term.cursor.y === y) {
        var caret = el("i", { class: "term-caret", "aria-hidden": "true" });
        caret.style.left = term.cursor.x + "ch";
        row.appendChild(caret);
      }
      frame.appendChild(row);
    }
    return frame;
  }

  /** 画面页底部的翻页条（设置里选「工具条」时才有）。 */
  function termBar() {
    return el("div", { class: "term-bar" }, [
      el("button", { type: "button", "aria-label": "向远端画面上翻", onClick: function () { queueWheel(-1, 3); } }, ["↑ 上翻"]),
      el("button", { type: "button", "aria-label": "向远端画面下翻", onClick: function () { queueWheel(1, 3); } }, ["↓ 下翻"])
    ]);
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
    var term = state.terminal;
    var rows = [offlineBanner()];
    if (term.error) rows.push(el("p", { class: "msg bad", role: "status", text: term.error }));
    rows.push(terminalFrame(term));
    if (state.panMode === "bar") rows.push(termBar());
    rows.push(el("p", { class: "note", text: screenNote() }));
    rows.push(el("button", { type: "button", class: "history-open", "aria-label": "看历史画面", onClick: openHistory }, ["看历史"]));
    return el("div", { class: "record-panel" }, rows);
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
    // 画面页的 2 秒轮询在这里看不到，停掉省流量；回画面时补一帧。
    stopTerminalPoll();
    paint();
    loadHistory(null);
  }

  function closeHistory() {
    var h = state.history;
    h.active = false;
    h.stack = [];
    startTerminalPoll();
    loadTerminal();
    paint();
  }

  /**
   * 拉一屏。`before` 为空 = 最新一屏（进入历史 / 回到最新）；
   * 有值 = 那一屏之前的一屏（更早）。
   */
  function loadHistory(before) {
    var id = state.sessionId;
    var h = state.history;
    if (!id || !h.active) return Promise.resolve();
    // 不拦 `h.loading`：「回到最新」要能穿过正在跑的「更早」。过期响应靠 seq 丢掉。
    var seq = ++historySeq;
    h.loading = true;
    h.error = "";
    return api.history(id, before).then(
      function (res) {
        if (seq !== historySeq) return;
        if (state.sessionId !== id || !h.active) return;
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
        if (state.sessionId !== id || !h.active) return;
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
    var rows = [offlineBanner()];
    rows.push(el("div", { class: "history-bar" }, [
      el("button", { type: "button", class: "history-back", "aria-label": "返回画面", "data-focus": "history-back", onClick: closeHistory }, [icon("chevronLeft", 20)]),
      el("b", { text: "历史" }),
      el("button", { type: "button", class: "history-latest", "aria-label": "回到最新画面", disabled: !h.stack.length, onClick: historyLatest }, ["回到最新"])
    ]));
    if (h.error) rows.push(el("p", { class: "msg bad", role: "status", text: h.error }));
    if (h.empty) rows.push(el("p", { class: "muted", role: "status", text: "还没有可回翻的历史。电脑上的程序重绘一屏之后就会出现。" }));
    rows.push(terminalFrame(h.view, "终端历史画面"));
    rows.push(el("div", { class: "history-nav" }, [
      el("button", { type: "button", "aria-label": "更早的一屏", disabled: !h.n || !h.more || h.loading, onClick: historyOlder }, [h.loading ? "读取中…" : "↑ 更早"]),
      el("button", { type: "button", "aria-label": "更晚的一屏", disabled: !h.stack.length, onClick: historyNewer }, ["↓ 更晚"])
    ]));
    rows.push(el("p", { class: "note", text: "只记录电脑上出现过的画面，不含工具调用细节。完整对话请切「记录」。" }));
    return el("div", { class: "record-panel" }, rows);
  }

  // ── 远端翻页 ─────────────────────────────────────────────
  /**
   * 滚轮请求的合并队列。手指快滑会连着触发十几格，合并成一个请求既省隧道流量，
   * 也不会让请求排队比滑动本身还慢。方向一变就先把上一批发出去。
   */
  var pendingWheel = { dir: 0, steps: 0, timer: 0 };

  function flushWheel() {
    if (pendingWheel.timer) {
      clearTimeout(pendingWheel.timer);
      pendingWheel.timer = 0;
    }
    var dir = pendingWheel.dir;
    var steps = pendingWheel.steps;
    pendingWheel.dir = 0;
    pendingWheel.steps = 0;
    var id = state.sessionId;
    if (!dir || !steps || !id) return;
    // 失败就算了：滚轮可丢，画面不动比弹一句「翻页失败」更容易理解。
    api.wheel(id, dir, steps).catch(function () {});
  }

  function queueWheel(dir, steps) {
    if (pendingWheel.dir && pendingWheel.dir !== dir) flushWheel();
    pendingWheel.dir = dir;
    pendingWheel.steps = Math.min(pendingWheel.steps + (steps || 1), WHEEL_MAX_STEPS);
    if (pendingWheel.steps >= WHEEL_MAX_STEPS) {
      flushWheel();
      return;
    }
    if (!pendingWheel.timer) pendingWheel.timer = setTimeout(flushWheel, WHEEL_GAP_MS);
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
      var t = event.touches[0];
      // 历史页：上下滑是「翻一屏」，**不发给远端滚轮**——那里滚的是历史快照，
      // 让远端画面跟着动会让人以为翻错了东西。
      if (state.history.active) {
        st = { x: t.clientX, y: t.clientY, lastY: t.clientY, axis: "", frame: frame, history: true };
        return;
      }
      if (state.panMode !== "swipe") return;
      st = { x: t.clientX, y: t.clientY, lastY: t.clientY, axis: "", frame: frame };
    }

    function onMove(event) {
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
        return;
      }
      if (st.history) {
        // 一次手势只翻一屏：用**总位移**判，逐次 delta 累加在 DOM 重建后会失真。
        event.preventDefault();
        var total = t.clientY - st.y;
        if (!st.flipped && Math.abs(total) >= SWIPE_STEP * 2) {
          st.flipped = true;
          if (total > 0) historyOlder();
          else historyNewer();
        }
        return;
      }
      var delta = t.clientY - st.lastY;
      if (!delta) return;
      event.preventDefault();
      var frame = st.frame;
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
        queueWheel(intent, 1);
        st.lastY += delta > 0 ? SWIPE_STEP : -SWIPE_STEP;
        delta = t.clientY - st.lastY;
      }
    }

    function onEnd() {
      st = null;
    }

    container.addEventListener("touchstart", onStart, { passive: true });
    container.addEventListener("touchmove", onMove, { passive: false });
    container.addEventListener("touchend", onEnd, { passive: true });
    container.addEventListener("touchcancel", onEnd, { passive: true });
  }

  /** 拉这一屏的下一帧。停在其他页上、或页面不可见时不发请求。 */
  function loadTerminal() {
    var id = state.sessionId;
    if (!id || state.view !== "session" || state.pane !== "screen") return Promise.resolve();
    if (document.visibilityState === "hidden") return Promise.resolve();
    return api.terminal(id, state.terminal.seq).then(
      function (res) {
        if (!state.token || state.sessionId !== id) return;
        // 没变化就什么都不做：`paint()` 会重建 30 行 DOM，静止时不该有这笔开销。
        if (!C.applyFrame(state.terminal, res)) return;
        state.terminal.error = "";
        paint();
      },
      function (err) {
        if (!state.token || state.sessionId !== id) return;
        if (err.status === 401) { disconnected(); return; }
        // 刚打开标签时电脑端还没推第一帧：这不是故障，安静等下一拍。
        if (err.code === "screen-unavailable" && !state.terminal.rows) return;
        state.terminal.error = C.errorText(err);
        paint();
      }
    );
  }

  function startTerminalPoll() {
    stopTerminalPoll();
    state.terminalTimer = setInterval(loadTerminal, TERMINAL_POLL_MS);
  }

  function stopTerminalPoll() {
    clearInterval(state.terminalTimer);
    state.terminalTimer = 0;
  }

  // ── 底部输入条 ───────────────────────────────────────────
  // 方案 §五 ③。三条口径，改之前先看完：
  //
  // ① **整句缓冲、点发送才写**。不做逐字符实时落 PTY——手机上点错、软键盘抢占，
  //    半句话卡在 TUI 输入框里，一个回车就执行了（这个坑已经踩过）。发出去的是
  //    「整句 + 一个回车」一次性写入。
  // ② **能不能发由电脑端定**。这里只按手里的会话快照（`session.agent`，300 毫秒去抖）
  //    做乐观置灰；真正的闸门在电脑端，它读 OSC 7501 的实时值，拒绝理由会回给手机。
  // ③ **这条 DOM 在 `#app` 之外**。画面每 2 秒重画一次（`show()` 会 replaceChildren），
  //    放进 root 里会把输入框一起重建 —— 用户正在打的字和光标位置都会丢。
  var compose = null;

  function buildCompose() {
    var input = el("input", {
      type: "text",
      class: "compose-input",
      "aria-label": "给这个终端发一句话",
      placeholder: "给这个终端发一句话…",
      enterkeyhint: "send",
      autocomplete: "off",
      spellcheck: "false",
      onInput: function () {
        state.input.text = input.value;
        // 改了正文就是新一次操作，不能沿用上一次失败后留下的操作号。
        state.input.operationId = "";
        // 一打字就把上一条的结论清掉：留着「已发送」会看着像当前状态。
        state.input.sent = "";
        state.input.error = "";
        syncCompose();
      },
      onKeydown: function (event) {
        if (event.key === "Enter") { event.preventDefault(); sendInput(); }
      }
    });
    var send = el("button", {
      type: "button", class: "compose-send", "aria-label": "发送", onClick: sendInput
    }, [icon("arrowUp", 18)]);
    var hint = el("p", { class: "compose-hint", role: "status" });
    compose = { input: input, send: send, hint: hint, filled: "" };
    // 提示放在输入框**上面**：它说的是「为什么现在不能发」，视线本来就在框上；
    // 放下方会贴着 home indicator 那条安全区，键盘弹起时又挤在框和键盘之间。
    composeRoot.replaceChildren(hint, el("div", { class: "compose-inner" }, [input, send]));
    syncCompose();
  }

  /**
   * 把 `state` 投影到输入条上。**必须能从 state 完整重建**——它是这条的渲染函数。
   * 只在内容真的变了才碰 DOM：每次打字都重设 value 会把光标顶到末尾。
   */
  function syncCompose() {
    var session = currentSession();
    var visible = !!session && state.view === "session" && !!state.token;
    if (composeRoot.hidden === visible) composeRoot.hidden = !visible;
    if (!visible) {
      document.body.classList.remove("has-compose");
      return;
    }
    document.body.classList.add("has-compose");
    if (!compose) { buildCompose(); return; }

    // 只读设备直接置灰，不必等电脑端回 403：那是同一条规则的两处表达，界面上先说出来。
    var readonly = (state.device || {}).permission === "read";
    var reason = readonly ? "此设备只有查看权限" : C.inputBlockedReason(session.agent);
    var text = state.input.text || "";
    var sending = state.input.sending;
    compose.input.disabled = !!reason || sending;
    compose.send.disabled = !!reason || sending || !text.trim();
    // 焦点在框里时绝不回写 value：那会把光标顶到末尾，正在打的字中间再也插不进。
    if (document.activeElement !== compose.input && compose.input.value !== text) {
      compose.input.value = text;
    }
    var hint = reason
      || state.input.error
      || state.input.sent
      || (sending ? "正在发送…" : C.inputNotice(session.agent));
    var tone = state.input.error ? " bad" : reason ? " warn" : state.input.sent ? " ok" : "";
    var key = hint + "|" + tone;
    if (compose.filled !== key) {
      compose.filled = key;
      compose.hint.className = "compose-hint" + tone;
      compose.hint.textContent = hint;
      // 有话说的时候会多占一行，重新量一次留白。
      measureCompose();
    }
  }

  /** 量一次输入条高度，给 `.screen` 留出物理空间。键盘弹出/收起时高度会变，所以不写死。 */
  function measureCompose() {
    if (!composeRoot || composeRoot.hidden) return;
    var height = Math.round(composeRoot.offsetHeight);
    // 上面再留一点空隙，否则最后一行内容贴着边框。
    if (height > 0) document.documentElement.style.setProperty("--compose-h", height + 20 + "px");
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

  function sendInput() {
    var id = state.sessionId;
    var text = (state.input.text || "").trim();
    if (!id || !text || state.input.sending) return;
    // 没有号才生成：失败后用户原样重试时必须沿用，否则「超时但其实已写入」会执行两次。
    if (!state.input.operationId) state.input.operationId = newOperationId();
    state.input.sending = true;
    state.input.error = "";
    state.input.sent = "";
    syncCompose();
    api.input(id, text, state.input.operationId).then(
      function () {
        // 等回包的这几秒里用户可能已经换了一个会话：过期的回包直接丢。
        if (state.sessionId !== id) return;
        state.input.sending = false;
        state.input.text = "";
        state.input.operationId = "";
        state.input.sent = "已发送";
        if (compose) compose.input.value = "";
        syncCompose();
        // 立即拉一帧，不用等下一个 2 秒才看到它出现。
        loadTerminal();
      },
      function (err) {
        if (state.sessionId !== id) return;
        state.input.sending = false;
        if (err.status === 401) { disconnected(); return; }
        // 明确没执行（忙 / 只读 / 电脑超时取消）就放掉操作号，状态变了可以原样重试；
        // 网络失败和「已经开始、结果未知」必须保留，重试只能拿到上次那次的回执。
        if (err.code !== "execution-unknown" && err.code !== "network" && err.code !== "timeout") {
          state.input.operationId = "";
        }
        state.input.error = C.errorText(err);
        syncCompose();
      }
    );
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
          state.pane = pane;
          // 离开画面、或在历史页里再点「画面」，都回到当前屏：历史是画面的子视图，
          // 点「画面」的语义永远是「看现在」，不是「看我上次翻到的那一屏」。
          if (pane !== "screen" || state.history.active) {
            state.history.active = false;
            state.history.stack = [];
          }
          if (pane === "screen") { startTerminalPoll(); loadTerminal(); } else stopTerminalPoll();
          viewSession();
          if (pane === "approval") {
            var heading = root.querySelector("#approval-title");
            if (heading) heading.focus({ preventScroll: true });
          }
        }
      }, [glyph, label]);
    }

    var tabs = el("div", { class: "session-tabs", role: "group", "aria-label": "会话视图" }, [
      tab("screen", "画面", "查看终端画面", icon("terminal", 16)),
      tab("record", "记录", "查看会话记录", icon("message", 16)),
      hasApproval ? tab("approval", state.approval.status === "done" ? "审批结果" : "待审批 1", "查看待审批操作", icon("shield", 16), "warn") : null,
      el("span", { title: session.server, text: (state.device || {}).permission === "read" ? "只读" : session.server })
    ]);
    var content;
    if (state.pane === "approval") content = approvalCard(session);
    else if (state.pane === "screen") content = viewScreen();
    else {
      var rows = [
        el("div", { class: "meta" }, [session.cwd ? el("code", { text: session.cwd }) : null, !session.connected ? el("span", { text: "终端已断开，显示上次记录。" }) : null]),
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
    // 指纹里带画面/历史那一页的内容：帧更新一帧就要重画，否则屏幕会停在旧内容上。
    // 历史浏览时不看 `terminal.seq`——那 2 秒一拍的轮询已经停了，这一页的内容是
    // 历史屏自己的编号与按钮状态。
    var screenPrint;
    if (state.history.active) {
      screenPrint = ["history", state.history.n, state.history.more, state.history.loading, state.history.error, state.history.empty, state.history.stack.length];
    } else {
      screenPrint = ["screen", state.terminal.seq, state.terminal.error];
    }
    show(screen([top({ back: closeSession, backLabel: "返回会话列表", title: session.label }), el("div", { class: "conversation" }, [offlineBanner(), tabs, content])]), "session", JSON.stringify([state.offline, state.entry, (state.device || {}).permission, session, record, state.approval, state.pane, state.unread, screenPrint]));
  }


  /** 向电脑要这个会话的记录。手里的那份带着版本号一起去；读不成时手里的照旧留着。 */
  function loadTranscript() {
    var id = state.sessionId;
    if (!id) return Promise.resolve();
    return api.transcript(id, state.transcript.rev).then(
      function (res) {
        // 等回包的这几秒里用户可能已经离开或者换了一个会话：过期的回包直接丢。
        if (!state.token || state.sessionId !== id || !res) return;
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
          record.turns = merged.turns;
          record.truncated = !!res.truncated;
          record.missing = "";
          record.error = "";
          record.detail = "";
        } else if (res.status === "unavailable") {
          record.missing = res.reason || "not-found";
        } else if (res.status === "unchanged") {
          /* 手里那份就是最新的 */
        }
        record.loading = false;
        paint();
      },
      function (err) {
        if (!state.token || state.sessionId !== id) return;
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
  }

  var exitDialog = null;
  function viewDevice() {
    var device = state.device || {};
    show(screen([top({ back: state.sessionId ? viewSession : viewApp, backLabel: state.sessionId ? "返回会话记录" : "返回会话列表", title: "当前连接" }), el("div", { class: "device-page" }, [
      offlineBanner(), el("div", { class: "device-details" }, [
        el("div", { class: "computer-intro" }, [symbol("monitor"), el("div", { class: "grow" }, [el("h1", { title: state.computer, text: state.computer || "我的电脑" }), el("p", { class: "note", text: state.offline ? "暂时离线" : "已连接" })])]),
        el("dl", { class: "kv" }, [kv("连接方式", state.entry === "lan" ? "同一网络直连" : "外网连接"), kv("此设备", device.name || "当前浏览器"), kv("访问权限", C.permissionLabel(device.permission)), kv("有效期", "7 天 · 自动续期")]),
        panSetting()
      ]),
      el("div", { class: "device-controls" }, [handoffCard(), el("p", { class: "security" }, [icon("shield", 16), "密钥留在电脑，可随时撤销访问。"]), el("button", { type: "button", class: "btn danger logout", "data-focus": "logout", onClick: confirmLogout }, [icon("power", 17), "退出此设备"])])
    ])]), "device", JSON.stringify([state.offline, state.entry, state.computer, device, state.lan, state.handoffError, state.panMode]));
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
    var cancel = el("button", { type: "button", class: "btn outline", text: "保留连接", onClick: closeExit });
    var confirm = el("button", { type: "button", class: "btn primary", text: "确认退出", onClick: logout });
    exitDialog = el("dialog", { class: "exit-dialog", role: "alertdialog", "aria-modal": "true", "aria-labelledby": "exit-title", "aria-describedby": "exit-description", onCancel: function (event) { event.preventDefault(); closeExit(); }, onKeyDown: function (event) {
      if (event.key === "Escape") { event.preventDefault(); closeExit(); }
      if (event.key === "Tab" && document.activeElement === (event.shiftKey ? cancel : confirm)) { event.preventDefault(); (event.shiftKey ? confirm : cancel).focus(); }
    }, onClick: function (event) {
      if (event.target !== exitDialog) return;
      var rect = exitDialog.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) closeExit();
    } }, [el("h2", { id: "exit-title", text: "退出当前设备？" }), el("p", { id: "exit-description", text: "电脑任务继续运行。此手机再次访问需重新扫码。" }), el("div", { class: "dialog-actions" }, [cancel, confirm])]);
    document.body.appendChild(exitDialog);
    if (typeof exitDialog.showModal === "function") exitDialog.showModal();
    else exitDialog.setAttribute("open", "");
    cancel.focus();
  }
  function logout(event) {
    event.currentTarget.disabled = true;
    api.logout().then(finish, finish);
    function finish() {
      stopPolling(); forgetToken(); state.device = null; state.sessionId = ""; closeExit();
      viewState("已退出此设备", "重新连接时，请从电脑侧栏扫码。");
    }
  }


  /** 重画当前页面；内容没变时 show() 会直接跳过。 */
  function paint() {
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
      api.state().then(
        function (data) {
          if (!state.token) return;
          state.offline = false;
          applyState(data);
          paint();
        },
        function (err) {
          if (!state.token) return;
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
    if (state.view === "session") jobs.push(loadTranscript());
    Promise.all(jobs).then(scheduleNextPoll);
  }

  /** 令牌已失效（过期 / 被撤销 / 换了入口）：没有东西可以再续，停下来告诉他。 */
  function disconnected() {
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

  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") {
      stopPolling();
    } else if (state.token) {
      poll();
    }
  });

  // ── 启动 ────────────────────────────────────────────────
  function boot() {
    stopPolling();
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
    api.state().then(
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
        viewOffline(err);
      }
    );
  }

  // Use the visual viewport so a mobile toolbar or keyboard never pushes controls below the screen.
  if (window.visualViewport) {
    var viewport = window.visualViewport;
    var fitViewport = function () {
      document.documentElement.style.setProperty("--app-height", Math.round(viewport.height) + "px");
      // 软键盘弹出时 iOS 只缩视觉视口、布局视口不动 ⇒ `position:fixed;bottom:0` 的元素
      // 会被键盘盖住。两者之差就是键盘占掉的高度，把输入条按它顶上去。
      // Android（键盘会让布局视口一起缩）算出来是 0，不影响。
      var covered = Math.max(
        0,
        Math.round(document.documentElement.clientHeight - viewport.height - viewport.offsetTop)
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
