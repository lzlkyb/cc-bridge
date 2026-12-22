/*
 * 手机页的纯逻辑：不碰 DOM，只依赖传入的 fetch 与存储访问。
 * 服务端把它和 app.js 一起内联进页面（整站一次请求），单测直接读这个文件求值。
 * 浏览器里挂在 window.CCB；`export` 之类的模块语法这里不用，因为它是以普通脚本内联运行的。
 */
(function (root) {
  "use strict";

  /** 令牌在浏览器存储里的键名。按源隔离：外网入口与局域网直连各存各的。 */
  var STORAGE_KEY = "ccBridge.mobileToken";

  /**
   * 解析地址栏片段：`#code=…`（扫码带来的配对码）、`#handoff=…`（从外网页面切到直连时带的交接票）。
   * 片段不随请求上行，只在这里读。认不出的键一律忽略。
   */
  function parseHash(hash) {
    var out = {};
    String(hash || "").replace(/^#/, "").split("&").forEach(function (pair) {
      if (!pair) return;
      var eq = pair.indexOf("=");
      if (eq < 0) return;
      var key = pair.slice(0, eq);
      var value = pair.slice(eq + 1);
      try {
        value = decodeURIComponent(value.replace(/\+/g, " "));
      } catch (err) {
        return;
      }
      if (key === "code") out.code = value;
      else if (key === "handoff") out.handoff = value;
    });
    return out;
  }

  function apiError(code, status, message) {
    var err = new Error(message);
    err.code = code;
    err.status = status;
    return err;
  }

  /**
   * 接口客户端。所有请求同源相对路径，不带 cookie（令牌走 Authorization 头）。
   * 失败一律抛带 `code` / `status` 的 Error，文案由界面按 code 决定。
   */
  function createApi(opts) {
    var pendingReads = [];
    function call(method, path, body, needsAuth, binary, timeoutMs) {
      if (method === "POST" && opts.transport) {
        var live = opts.transport.request(path, body);
        if (live) return live;
      }
      var headers = { Accept: "application/json" };
      var init = { method: method, headers: headers, credentials: "omit", cache: "no-store" };
      if (body !== undefined) { headers["Content-Type"] = binary ? "application/octet-stream" : "application/json"; init.body = binary ? body : JSON.stringify(body); }
      if (needsAuth) {
        var token = opts.getToken();
        if (!token) return Promise.reject(apiError("no-token", 401, "尚未配对"));
        headers.Authorization = "Bearer " + token;
      }
      var read = method === "GET";
      var controller = typeof AbortController === "function" ? new AbortController() : null;
      if (controller) init.signal = controller.signal;
      return new Promise(function (resolve, reject) {
        var settled = false, started = Date.now();
        var cancel = function () { finish(apiError("aborted", 0, "页面已切换")); if (controller) controller.abort(); };
        var timer = setTimeout(function () {
          // A lost write acknowledgement is not proof that the terminal was untouched.
          finish(apiError(read ? "timeout" : "execution-unknown", 0, read ? "电脑响应超时" : "写入结果未知，请核对终端"));
          if (controller) controller.abort();
        }, timeoutMs || (read ? opts.readTimeoutMs : opts.writeTimeoutMs) || (read ? 12000 : 15000));
        function finish(error, value) {
          if (settled) return;
          settled = true; clearTimeout(timer);
          var at = pendingReads.indexOf(cancel); if (at >= 0) pendingReads.splice(at, 1);
          if (!error && read && (path === "/api/state" || path.indexOf("/api/state?") === 0 || /\/terminal(?:\?|$)/.test(path)) && opts.onTiming && (!needsAuth || headers.Authorization === "Bearer " + opts.getToken())) {
            opts.onTiming(Math.max(1, Date.now() - started));
          }
          if (error) reject(error); else resolve(value);
        }
        if (read) pendingReads.push(cancel);
        Promise.resolve().then(function () { return opts.fetchFn(path, init); }).then(function (res) {
          if (binary && read && res.ok) {
            return res.blob().then(function (blob) {
              if (blob.size > 8 * 1024 * 1024) finish(apiError("file-too-large", 413, "文件超过 8 MB"));
              else finish(null, blob);
            });
          }
          return res.text().then(function (text) {
            var data = null;
            try { data = text ? JSON.parse(text) : null; } catch (error) { /* An upstream HTML error is not JSON. */ }
            if (!res.ok) {
              var code = (data && data.error) || (res.status === 503 || res.status === 408 ? "timeout" : res.status >= 500 ? "unreachable" : "http");
              var err = apiError(code, res.status, (data && data.message) || "请求失败（" + res.status + "）");
              err.detail = (data && data.detail) || ""; err.recovery = data && data.recovery; finish(err);
            } else finish(null, data);
          });
        }).catch(function () { finish(apiError("network", 0, "联系不上电脑")); });
      });
    }

    return {
      cancelReads: function () { pendingReads.slice().forEach(function (cancel) { cancel(); }); },
      connections: function () { return call("GET", "/api/connections", undefined, true); },
      sessionAction: function (body) { return call("POST", "/api/session-actions", body, true, false, 19000); },
      files: function (id, path) { return call("GET", "/api/sessions/" + encodeURIComponent(id) + "/files?path=" + encodeURIComponent(path || ""), undefined, true); },
      previewFile: function (id, path) { return call("GET", "/api/sessions/" + encodeURIComponent(id) + "/file?preview=1&path=" + encodeURIComponent(path), undefined, true); },
      downloadFile: function (id, path) { return call("GET", "/api/sessions/" + encodeURIComponent(id) + "/file?path=" + encodeURIComponent(path), undefined, true, true, 65000); },
      uploadFile: function (id, path, file) { return call("POST", "/api/sessions/" + encodeURIComponent(id) + "/file?path=" + encodeURIComponent(path), file, true, true, 65000); },
      // 文件写操作：不覆盖、不递归（删目录只删空的），见 Rust `http_files_ops`。
      makeDir: function (id, path) { return call("POST", "/api/sessions/" + encodeURIComponent(id) + "/dir?path=" + encodeURIComponent(path), {}, true); },
      renameEntry: function (id, path, name) { return call("POST", "/api/sessions/" + encodeURIComponent(id) + "/rename?path=" + encodeURIComponent(path) + "&name=" + encodeURIComponent(name), {}, true); },
      deleteEntry: function (id, path) { return call("DELETE", "/api/sessions/" + encodeURIComponent(id) + "/entry?path=" + encodeURIComponent(path), undefined, true); },
      pairInfo: function (code) {
        // 带上码：电脑只对「手里拿着当前那张码」的人报主机名（这个接口在鉴权之前）。
        var query = code ? "?code=" + encodeURIComponent(code) : "";
        return call("GET", "/api/pair/info" + query);
      },
      pair: function (code) {
        return call("POST", "/api/pair", { code: code });
      },
      state: function (activity) {
        var query = activity ? "?activityAfter=" + encodeURIComponent(activity.cursor) + "&activityEpoch=" + encodeURIComponent(activity.epoch) : "";
        return call("GET", "/api/state" + query, undefined, true);
      },
      /** AI 最近的电脑操作（新的在前）；截图按步另取，免得每轮都传。 */
      desktop: function () { return call("GET", "/api/desktop", undefined, true); },
      desktopImage: function (id) { return call("GET", "/api/desktop/" + id + "/image", undefined, true); },
      stopDesktop: function () { return call("POST", "/api/desktop/stop", {}, true); },
      logout: function () {
        return call("POST", "/api/device/logout", {}, true);
      },
      /** 在外网页面上申请一张交接票；要带着外网那边的令牌。 */
      handoff: function () {
        return call("POST", "/api/handoff", {}, true);
      },
      /** 到了局域网入口，凭交接票领这一侧的令牌。票本身就是凭证，不带令牌。 */
      lanHandoff: function (ticket) {
        return call("POST", "/api/lan-handoff", { ticket: ticket });
      },
      /**
       * 读一个会话的记录。`known` 是手里那份的版本号（上次回包里的 `rev`）：
       * 远端文件没变时电脑只回「未修改」，不重传一遍。
       */
      transcript: function (id, known) {
        var query = known ? "?known=" + encodeURIComponent(known) : "";
        return call(
          "GET",
          "/api/sessions/" + encodeURIComponent(id) + "/transcript" + query,
          undefined,
          true
        );
      },
      /**
       * 提交一次审批。`action` 是 `"allow"` / `"deny"`；电脑端核对「此刻真的在等你确认」
       * 之后才把键写进终端，最多等 3 秒。失败时错误码说明原因（见 errorText）。
       */
      approve: function (id, action, approvalId, feedback) {
        return call(
          "POST",
          "/api/sessions/" + encodeURIComponent(id) + "/approval",
          Object.assign({ action: action, approvalId: approvalId }, feedback || {}),
          true
        );
      },
      /**
       * 拉一个会话的**当前一屏**。`since` 是手里那一帧的 `seq`：一样就只回一句
       * `{seq, unchanged:true}`（几乎不占流量），落后一帧给增量，落后更多给整屏。
       */
      terminal: function (id, since, epoch) {
        var query = since ? "?since=" + encodeURIComponent(since) : "";
        if (epoch) query += (query ? "&" : "?") + "epoch=" + encodeURIComponent(epoch);
        return call(
          "GET",
          "/api/sessions/" + encodeURIComponent(id) + "/terminal" + query,
          undefined,
          true
        );
      },
      /**
       * 往上翻一屏历史。`before` 是手里那一屏的编号，不传就是最新一屏。
       * 回包 `{ snaps: [...], more }`；`snaps` 空 = 到底了（不是错误）。
       */
      history: function (id, before, n) {
        var query = n ? "?n=" + encodeURIComponent(n) : before ? "?before=" + encodeURIComponent(before) : "";
        return call(
          "GET",
          "/api/sessions/" + encodeURIComponent(id) + "/history" + query,
          undefined,
          true
        );
      },
      /**
       * 往终端里发一句话。电脑端会用**实时的**程序状态核对「现在能不能打字」，
       * 通过之后才写进 PTY，最多等 3 秒。失败时原因说明为什么没发（见 errorText）。
       */
      search: function (id, query) {
        return call("GET", "/api/sessions/" + encodeURIComponent(id) + "/search?q=" + encodeURIComponent(query), undefined, true);
      },
      input: function (id, text, operationId, action, feedback) {
        var body = Object.assign({ text: text, operationId: operationId }, feedback || {});
        if (action === "insert") body.action = action;
        return call(
          "POST",
          "/api/sessions/" + encodeURIComponent(id) + "/input",
          body,
          true
        );
      },
      /**
       * 让远端画面翻页。`direction` 是 `-1`（上翻，看更早）或 `1`（下翻）；
       * `steps` 是合并后的格数（1–8）。电脑端只回「已转交」，**不等它滚完**：
       * 滚轮可丢可合并，等一次隧道往返（0.5–1.2 秒）会把滑动变成一顿一顿的。
       */
      /**
       * 滚一格。`since` 是手里那一帧的编号：服务端等这一滚结算成新的一屏再回，
       * 所以**响应就是画面**，不必再单独拉一次 `/terminal`（那是最贵的一条往返）。
       * 不带 `since`（没画面时）就只发滚动、拿回最新整屏。
       */
      wheel: function (id, direction, steps, since, epoch) {
        return call(
          "POST",
          "/api/sessions/" + encodeURIComponent(id) + "/wheel",
          { direction: direction, steps: steps, since: since || undefined, epoch: epoch || undefined },
          true
        );
      },
      /**
       * 按一个键。`key` 是**符号名**（`esc` / `up` / `shift-tab` …），不是字节——
       * 字节由电脑端的白名单决定，手机端构造不出表外的东西。
       *
       * 与 `input` 的关键差别：**电脑端不判程序状态**。`working` 时按 Esc 就是打断它，
       * `blocked:question` 时方向键和数字就是答案。所以这个调用没有「先看能不能发」这一层。
       */
      mouse: function (id, target, operationId, feedback) {
        return call("POST", "/api/sessions/" + encodeURIComponent(id) + "/mouse",
          Object.assign({ target: target, operationId: operationId }, feedback || {}), true);
      },
      key: function (id, key, operationId, repeat, feedback) {
        return call(
          "POST",
          "/api/sessions/" + encodeURIComponent(id) + "/key",
          Object.assign({ key: key, operationId: operationId }, repeat > 1 ? { repeat: repeat } : {}, feedback || {}),
          true
        );
      }
    };
  }

  /**
   * 会话的状态：一句话加一个色调（ok / warn / bad / neutral）。
   * 只转述 Claude Code 自报的状态（OSC 7501），不猜——没有程序上报就说没有上报。
   */
  function sessionState(session) {
    if (!session.connected) return { tone: "neutral", text: "连接已断开" };
    var agent = session.agent;
    if (!agent) return { tone: "neutral", text: "程序状态未知" };
    switch (agent.state) {
      case "blocked":
        if (agent.kind === "permission") return { tone: "warn", text: "等你确认权限" };
        if (agent.kind === "question") return { tone: "warn", text: "等你回答" };
        if (agent.kind === "auth") return { tone: "warn", text: "等你重新登录" };
        return { tone: "warn", text: "已暂停，等你处理" };
      case "working":
        return {
          tone: "ok",
          text: typeof agent.progress === "number" ? "处理中 " + Math.round(agent.progress) + "%" : "处理中"
        };
      case "done":
        return { tone: "ok", text: "已完成" };
      case "error":
        return { tone: "bad", text: "出错了" };
      case "idle":
        return { tone: "neutral", text: "空闲" };
      default:
        return { tone: "neutral", text: "" };
    }
  }

  /**
   * 现在能不能往这个终端发话。返回 `null` = 可以；否则是给用户看的一句话（输入条置灰）。
   *
   * 与电脑端 `lib/mobileInput.ts::inputBlockedReason` 同一套判定。这里只是**乐观**显示，
   * 真正的闸门在电脑端：它读的是 OSC 7501 的实时值，而这份 `session.agent` 是 300 毫秒
   * 去抖后的快照。两边不一致时以电脑端为准（用户会看到一句「它还在干活」）。
   *
   * 🔴 **未知状态不置灰**：Claude Code 不一定上报 OSC 7501，一律拒绝等于这个功能不存在。
   * 不知道的时候让用户自己发、自己看画面确认，靠 `inputNotice` 提醒。
   */
  function inputBlockedReason(agent) {
    var state = agent && agent.state;
    if (state === "working") return "它还在干活，等它回到输入框";
    if (state === "blocked") {
      if (agent.kind === "permission") return "它在等你确认权限";
      if (agent.kind === "question") return "它有一个问题等你回答";
      if (agent.kind === "auth") return "远端登录已失效";
      return "它卡在某一步等你处理";
    }
    return null;
  }

  /**
   * 「能发，但你可能想知道」的提示。空串 = 没什么要说的。
   * 目前只有一种：这个终端从没上报过状态（含 `clear`——那是删除记录，不是状态）。
   */
  function inputNotice(agent) {
    var state = agent && agent.state;
    if (state === "idle" || state === "done" || state === "error" || state === "working" || state === "blocked") return "";
    return "这个终端没有上报状态，发送后请在电脑上确认它收到了";
  }

  /**
   * 空的一份终端画面。`lines` 是「行号 → spans」，与电脑端 `lib/terminalFrame.ts` 的
   * `FrameUpdate` 同构；`seq` 拿来回传当 `since`。
   */
  function emptyTerminal() {
    return {
      seq: 0, epoch: "", retiredEpochs: [], lastRequest: 0, needsFull: false,
      cols: 0,
      rows: 0,
      lines: {}, grid: {}, rowTokens: {}, mouse: null,
      defaultFg: "",
      defaultBg: "",
      cursor: { x: 0, y: 0, visible: false },
      /** 待重画的行号；`null` = 整屏（页面靠它决定「换哪几行」而不是全建）。 */
      dirty: null,
      error: ""
    };
  }

  /**
   * 把一帧并进画面。返回有没有变化（没变化就不用重画）。
   *
   * 三条不能省的规则：
   * - `unchanged` 的回包一个字段都不该动；
   * - `full` 或尺寸变了必须**先清空**再写，否则缩窄后旧的长行会留着；
   * - `lines` 里显式给了空数组的行要写进去——「这行变空了」和「这行没变」是两件事。
   */
  function applyFrame(view, frame, request) {
    if (!frame) return false;
    var epoch = frame.epoch || "";
    if (view.retiredEpochs.indexOf(epoch) >= 0) return false;
    var reset = epoch !== view.epoch;
    if (reset && request && request < view.lastRequest) return false;
    if (frame.unchanged) { if (reset) view.needsFull = true; return false; }
    if (!(frame.rows > 0) || !(frame.cols > 0)) return false;
    if (!reset && epoch && view.seq && frame.seq <= view.seq) return false;
    if (!frame.full && (reset || !view.seq || frame.seq !== view.seq + 1 || view.cols !== frame.cols || view.rows !== frame.rows)) {
      view.needsFull = true; return false;
    }
    if (reset && view.epoch) { view.retiredEpochs.push(view.epoch); if (view.retiredEpochs.length > 8) view.retiredEpochs.shift(); }
    var resized = view.rows !== frame.rows || view.cols !== frame.cols;
    if (frame.full || resized) { view.lines = {}; view.grid = {}; view.rowTokens = {}; }
    view.grid = view.grid || {}; view.rowTokens = view.rowTokens || {};
    view.mouse = frame.mouse || null;
    var changed = frame.changed || [], lines = frame.lines || {};
    for (var i = 0; i < changed.length; i++) {
      var y = changed[i]; view.lines[y] = lines[y] || [];
      view.grid[y] = frame.grid && frame.grid[y] || [];
      view.rowTokens[y] = frame.rowTokens && frame.rowTokens[y] || "";
    }
    view.dirty = frame.full || resized ? null : changed.slice();
    view.seq = frame.seq || 0; view.epoch = epoch; view.needsFull = false;
    view.lastRequest = Math.max(view.lastRequest || 0, request || 0);
    view.cols = frame.cols; view.rows = frame.rows;
    if (frame.defaultFg) view.defaultFg = frame.defaultFg;
    if (frame.defaultBg) view.defaultBg = frame.defaultBg;
    if (frame.cursor) view.cursor = frame.cursor;
    return true;
  }

  /**
   * 一行的纯文本（没有颜色）。用于复制与无障碍朗读——屏幕上看着有字但读不出来，
   * 对用读屏的人等于这个功能不存在。
   */
  function lineText(spans) {
    return (spans || []).map(function (span) {
      return span[1];
    }).join("");
  }

  /** Freeze the displayed frame separately from the live delta accumulator while reading back. */
  function copyTerminal(view) {
    var copy = Object.assign({}, view, { lines: {}, grid: {}, rowTokens: Object.assign({}, view.rowTokens), mouse: view.mouse && Object.assign({}, view.mouse), cursor: Object.assign({}, view.cursor) });
    Object.keys(view.lines).forEach(function (y) { copy.lines[y] = view.lines[y].map(function (span) { return span.slice(); }); });
    Object.keys(view.grid || {}).forEach(function (y) { copy.grid[y] = view.grid[y].map(function (cell) { return cell.slice(); }); });
    return copy;
  }

  /** Only prose may reflow. Column spacing, borders, code and the active cursor keep their grid. */
  function isWideTerminalRow(text, cursorRow) {
    return !!cursorRow || /[│┃┌┐└┘├┤┬┴┼─━╭╮╰╯]|\S[ \t]{2,}\S|^\s{2,}\S|^\s*[|+].*[|+]|[{};]\s*$/.test(text);
  }

  /**
   * 整行只是一条横向画线（TUI 的分割线、输入框上下边）。
   * 折行模式下这类行必须单独处理：它是「按终端列数铺满」的装饰，按手机宽度折只会把
   * 一条线拆成两三行横线。只认 box-drawing 横线字符，不认 ASCII `-`/`=`——那些常是
   * 用户代码里的内容，替换掉就改写了原文。含角/竖线（`┌│┐`）的框行也不算。
   */
  function isRuleRow(text) {
    var line = String(text || "").replace(/\s+$/, "");
    if (!line || /[^─━═┄┅┈┉╌╍\s]/.test(line)) return false;
    return (line.match(/[─━═┄┅┈┉╌╍]/g) || []).length >= 8;
  }

  /** 路径的最后两段：列表行里靠它区分同一台机器上的几个终端（`/home/dev/work/nc` → `work/nc`）。 */  function pathTail(path) {
    var text = String(path || "");
    var parts = text.split(/[\\/]+/).filter(Boolean);
    return parts.slice(-2).join("/") || text;
  }

  /** 版本号里的会话编号（`<会话编号>:<大小>:<修改时间>`）。换了编号说明远端开了新会话。 */
  function sessionKeyOf(rev) {
    return String(rev || "").split(":")[0];
  }

  /** 认一轮的钥匙：有提问时间用时间，没有就只认发言（回复会边做边长，不能拿来认）。 */
  function turnKey(turn) {
    return turn && turn.at ? "at:" + turn.at : "text:" + (turn ? turn.prompt : "");
  }

  function sameTurn(a, b) {
    return (
      !!a &&
      !!b &&
      a.prompt === b.prompt &&
      a.reply === b.reply &&
      a.images === b.images &&
      a.clipped === b.clipped
    );
  }

  /**
   * 把电脑新给的几轮并进手里那份。电脑每次只给最近几轮，这里是「往后接」：
   * 找到新一批的第一轮在手里出现的位置，从那里起换成新的（最后一轮的回复会边做边长），
   * 之前的原样留着——用户正在往上翻的内容不会挪位。
   * 新一批与手里的接不上（中间隔了十几轮）就直接往后接。
   */
  function mergeTurns(current, incoming) {
    var kept = current || [];
    var fresh = incoming || [];
    if (!fresh.length) return { turns: kept, changed: false };
    var first = turnKey(fresh[0]);
    var at = -1;
    for (var i = kept.length - 1; i >= 0; i--) {
      if (turnKey(kept[i]) === first) {
        at = i;
        break;
      }
    }
    if (at < 0) { var joined = kept.concat(fresh); return joined.length > 200 ? { turns: joined.slice(-200), changed: true, pruned: true } : { turns: joined, changed: true }; }
    var same = kept.length - at === fresh.length;
    for (var j = 0; same && j < fresh.length; j++) {
      same = sameTurn(kept[at + j], fresh[j]);
    }
    var result = kept.slice(0, at).concat(fresh);
    return result.length > 200 ? { turns: result.slice(-200), changed: !same, pruned: true } : { turns: result, changed: !same };
  }

  function permissionLabel(permission) {
    return permission === "approve" ? "终端控制与文件上传" : "只读：终端、记录与文件";
  }

  /** 局域网那一侧的入口地址：`<lanUrl>/pair/#handoff=<票>`。票放在片段里，不随页面请求上行。 */
  function handoffUrl(lanUrl, ticket) {
    return String(lanUrl || "").replace(/\/+$/, "") + "/pair/#handoff=" + encodeURIComponent(ticket);
  }

  /** 「刚刚 / 5 分钟前 / 3 小时前 / 2 天前」；还没发生或读不懂的时间返回空串。 */
  function relativeTime(ms, now) {
    if (typeof ms !== "number" || !isFinite(ms) || ms <= 0) return "";
    var seconds = Math.max(0, Math.floor((now - ms) / 1000));
    if (seconds < 60) return "刚刚";
    if (seconds < 3600) return Math.floor(seconds / 60) + " 分钟前";
    if (seconds < 86400) return Math.floor(seconds / 3600) + " 小时前";
    return Math.floor(seconds / 86400) + " 天前";
  }

  /** 把接口错误翻成给用户看的一句话。 */
  function errorText(err) {
    switch (err && err.code) {
      case "network":
      case "unreachable":
        return "联系不上电脑，请检查网络后重试。远端任务可能仍在运行。";
      case "timeout":
        return "电脑响应超时，请稍后重试。远端任务可能仍在运行。";
      case "expired":
        return "二维码已过期，请在电脑上刷新后重新扫码。";
      case "invalid":
        return "配对码无效或已被使用，请重新扫码。";
      case "unauthorized":
        return "此设备的连接已失效，请从电脑重新扫码配对。";
      case "rate-limited":
        return "操作太频繁，请稍后再试。";
      case "banned":
        return "尝试次数过多，已暂时拒绝连接。";
      case "cross-site":
      case "misdirected":
        return "访问方式不受支持，请用手机相机扫码打开。";
      case "upgrade-unsupported":
        return "这种连接方式暂不支持，请用手机浏览器打开页面。";
      case "tls-required":
        return "电脑端的局域网直连还没有启用 TLS，已暂停；请使用 HTTPS 外网入口。";
      case "operation-conflict":
        return "这条操作已提交过，不能换内容重复发送，请刷新页面后重试。";
      case "execution-unknown":
        return (err && err.message) || "电脑已开始写入，结果无法确认，请查看电脑终端后再操作。";
      case "lan-offline":
        return "电脑没有开启「允许同一网络直连」，暂时切换不了。";
      case "no-lan-address":
        return "没有找到电脑的局域网地址，暂时切换不了。";
      case "handoff-expired":
        return "切换用的票据已过期（60 秒内有效），请回到刚才的页面重新切换。";
      case "handoff-invalid":
        return "切换没有成功，请回到刚才的页面重新切换；不行的话从电脑重新扫码。";
      case "session-not-found":
        return "这个会话已经不在了，请回到列表重新进入。";
      case "screen-unavailable":
        return "这台终端还没有画面（可能刚打开，或已经在电脑上关掉了）。";
      case "history-unavailable":
        // 不是故障：电脑端只在程序重绘时抢屏，刚进会话时本来一屏都没有。
        return "这个会话还没有可回翻的历史（电脑上的程序重绘一屏之后就会出现）。";
      case "remote-unavailable":
        return "暂时读不到这台服务器上的会话记录，稍后会自动重试。";
      case "session-disconnected":
        return "这个终端已断开，在电脑上重连后才能读取会话记录。";
      case "entry-closed":
        return "这个入口已在电脑上关闭，请到电脑上重新打开手机连接。";
      case "read-only":
        // 审批与发消息共用这一个码，文案要说清「两件都做不了」，别只说审批。
        return "此设备仅有查看权限，请在电脑上处理审批或发消息。";
      case "not-waiting":
        // 电脑端会带一句更具体的原因（终端关了 / 断线了 / 已经处理过了），优先用它。
        return (err && err.message) || "这次确认已经结束了，请在电脑上看看。";
      case "not-now":
        // 发消息被前端拦下：原因（还在干活 / 在等你确认 / 状态未知）由电脑端给。
        return (err && err.message) || "现在不方便发送，请稍后再试。";
      case "empty-input":
        return "没有内容可以发送。";
      case "control-chars":
        return "内容含有不支持的控制字符，请使用按键板发送特殊按键。";
      case "input-too-long":
        return "这句话太长了，请分成几条发送。";
      case "unknown-key":
        // 只会在手机页比电脑端新的时候出现：新版手机认得某个键、旧版电脑不认。
        return "电脑端不认这个按键，请把 CC Bridge 更新到最新版。";
      case "desktop-unavailable":
        return "电脑端没有响应，请到电脑上处理。";
      case "busy":
        return "上一条还在处理，请稍后再试。";
      case "invalid-target":
        return "点按位置无效，请刷新终端画面后重试。";
      case "mouse-busy":
        return "点按太多，电脑端还没处理完，请稍后再试。";
      case "keys-busy":
        // 键不串行，只有「几百个键全悬着、电脑端一条都没回」才会走到这里。
        // 不能复用 busy 那句「上一条还在处理」——键根本没有「上一条」在等。
        return "按键太多，电脑端还没处理完，请稍后再试。";
      case "no-token":
        return "尚未配对，请先扫码。";
      case "bad-request":
        return "请求格式不对，请刷新页面后重试。";
      case "invalid-query":
        return "搜索文字不能为空、包含控制字符或超过 128 字节。";
      case "internal":
        return "电脑端出了点问题，请稍后重试。";
      case "not-found":
        return "电脑端不支持这个操作，请把 CC Bridge 更新到最新版。";
      default:
        return (err && err.message) || "出了点问题，请稍后重试。";
    }
  }

  /**
   * 「画面翻页」用哪种方式。默认手势：手机上滑动是本能的，工具条留给觉得
   * 「滑了没反应、不知道滑哪」的人——两种都在设置里选，存这个浏览器。
   */
  function normalizePanMode(value) {
    return value === "bar" ? "bar" : "swipe";
  }

  function panModeLabel(mode) {
    return mode === "bar" ? "工具条" : "手势";
  }

  /**
   * 手指竖向滑动要不要转成远端滚轮。
   *
   * 返回 `-1` / `1` 是滚轮方向（`-1` = 上翻，看更早的内容）；返回 `0` 表示这一下
   * 留给本地滚动。规则只有一句：**本地还能朝这个方向滚，就让本地滚**——画面比
   * 手机屏幕高的时候（横排的终端很少见，但字号调大就会出现），先把手里的内容滚完，
   * 滚到边了才把剩下的位移交给远端。不然用户会觉得「画面自己跳了」。
   *
   * `down` 是手指相对滑动起点的方向（向下为正）。手指往下拨 = 想看更早的内容 = 上翻。
   */
  function swipeIntent(down, atTop, atBottom, canScroll) {
    if (canScroll) {
      if (down && !atTop) return 0;
      if (!down && !atBottom) return 0;
    }
    return down ? -1 : 1;
  }

  /**
   * 此刻哪几个键最该按。只用来**高亮**，不是开关——按什么键都能按、都会发，
   * 电脑端对键的闸门也只看会话在不在（见 `http_write.rs::session_keys`）。
   *
   * 这是从「手机在 TUI 里难操作」那条需求里长出来的：面板上十三个键一样重要时，
   * 用户得先读一遍才知道该按哪个。高亮只是把「此刻的答案」显出来。
   *
   * 返回 `{ hot: [...], notice: "..." }`：`hot` 是符号名数组（与 `KEY_NAMES` 同一套），
   * `notice` 是键区上方那行小字，空串 = 不显示。
   */
  function keyHints(agent) {
    var state = agent && agent.state;
    if (state === "working") {
      return {
        hot: ["esc", "ctrl-c"],
        tone: "warn",
        notice: "它正在干活：Esc 打断这一步，Ctrl+C 发送中断"
      };
    }
    if (state === "blocked") {
      if (agent.kind === "question") {
        return {
          hot: ["up", "down", "left", "right", "enter", "1", "2", "3", "4"],
          tone: "ok",
          notice: "用方向键选，回车确认（或直接按 1–4）"
        };
      }
      if (agent.kind === "permission") {
        return {
          hot: ["esc"],
          tone: "warn",
          notice: "它在等你确认权限：用上面的审批卡，Esc 可以取消"
        };
      }
      if (agent.kind === "auth") {
        return { hot: [], tone: "warn", notice: "远端登录已失效，需要到电脑上重新登录" };
      }
      return { hot: ["esc"], tone: "warn", notice: "它卡在某一步：Esc 试试返回" };
    }
    return { hot: [], tone: "", notice: "" };
  }

  /**
   * 只有这些键可以「抢跑」（不等前一条的回执就发出去）。
   *
   * 判据是**它不会让远端执行任何东西**：只移动光标、翻页、做行编辑。反过来，Enter
   * （含 shift/alt 变体）、数字选项、功能键、Ctrl 组合都可能让远端提交或执行，必须等
   * 前一条写入的回执——否则前一条被拒（比如粘贴超过 4096 字节）之后紧接的 Enter 仍会
   * 落进 PTY，执行的是终端里原有的半截命令，而用户看到的是「发送失败」。
   */
  var PIPELINE_KEYS = ["up", "down", "left", "right", "tab", "shift-tab",
    "backspace", "delete", "home", "end", "page-up", "page-down"];

  function isPipelinedKey(name) {
    return PIPELINE_KEYS.indexOf(name) >= 0;
  }

  /** A failed move cancels its queued Enter; an uncertain write needs explicit reconciliation. */
  function createWriteQueue() {
    var tail = Promise.resolve(), acked = Promise.resolve(), generation = 0, blocked = false, batch = null;
    function enqueue(task, pipeline) {
      var expected = generation;
      // 提交类任务（Enter、发送、审批、点按）必须等此前每一笔都有回执：那笔仍可能被拒绝，
      // 而这一笔一旦发出去就会真的落到远端，事后取消已经来不及。
      var gate = pipeline ? tail : Promise.all([tail, acked]);
      var started = gate.then(function () {
        if (blocked) throw apiError("execution-unknown", 0, "先核对终端，再恢复操作");
        if (expected !== generation) throw apiError("sequence-cancelled", 0, "前序操作未完成，后续按键已取消");
        var result = task();
        return { result: result, pipeline: pipeline && !!(result && result.dispatched) };
      });
      var completed = started.then(function (entry) { return entry.result; }).catch(function (error) {
        if (error.code !== "sequence-cancelled") {
          generation++;
          if (["execution-unknown", "network", "timeout", "unreachable"].indexOf(error.code) >= 0) blocked = true;
        }
        throw error;
      });
      // The live server serializes execution locally; release only the next pipelined send when
      // bytes are on the socket. HTTP writes have no dispatch signal, so retain ACK ordering.
      tail = started.then(function (entry) {
        return entry.pipeline ? Promise.race([completed.catch(function () {}), entry.result.dispatched.catch(function () {})]) : completed.catch(function () {});
      }, function () { return completed.catch(function () {}); });
      acked = completed.catch(function () {});
      return started.then(function (entry) { return entry.result; });
    }
    var queue = {
      run: function (task, options) {
        batch = null;
        return enqueue(task, !!(options && options.pipeline));
      },
      runBatch: function (task, value, merge, options) {
        var combined = batch && batch.task === task && batch.generation === generation && merge(batch.value, value);
        if (combined) { batch.value = combined; return batch.promise; }
        var job = { task: task, value: value, generation: generation };
        job.promise = queue.run(function () { if (batch === job) batch = null; return task(job.value); }, options);
        batch = job; return job.promise;
      },
      blocked: function () { return blocked; },
      resume: function () { generation++; blocked = false; batch = null; }
    };
    return queue;
  }

  function createLatencyMonitor() {
    var samples = [], slow = 0, fast = 0, degraded = false, at = 0;
    return {
      sample: function (ms) {
        if (!Number.isFinite(ms) || ms <= 0) return;
        at = Date.now(); samples.push(ms); if (samples.length > 5) samples.shift();
        slow = ms >= 1000 ? slow + 1 : 0; fast = ms < 800 ? fast + 1 : 0;
        if (slow >= 3) degraded = true; if (fast >= 3) degraded = false;
      },
      status: function () {
        if (!at || Date.now() - at > 30000) return null;
        var sorted = samples.slice().sort(function (a, b) { return a - b; });
        return { ms: Math.round(sorted[Math.floor(sorted.length / 2)]), slow: degraded };
      },
      reset: function () { samples = []; slow = fast = at = 0; degraded = false; }
    };
  }

  function createLiveTransport(opts) {
    var socket = null, ready = false, wanted = null, retry = 0, failures = 0, serial = 0;
    var pending = Object.create(null), waiting = null, heartbeat = 0, deadline = 0, ping = null;
    // 主动关闭时若还有在途写入，先留着连接等回执（closing = 原目标），收齐再断。
    var closing = null;
    // 连上后稳定一段时间才清零退避：服务端若每次 ready 后立刻断开，ready 即清零会变成每秒重连。
    var stable = 0;
    function drop() {
      ready = false; closing = null; clearTimeout(stable); stable = 0; clearTimeout(deadline); clearInterval(heartbeat); deadline = heartbeat = 0; ping = null;
      var old = socket; socket = null; if (old) { old.onopen = old.onmessage = old.onclose = old.onerror = null; old.close(); }
      Object.keys(pending).forEach(function (key) { var item = pending[key]; clearTimeout(item.timer); item.reject(apiError("execution-unknown", 0, "写入结果未知，请核对终端")); });
      pending = Object.create(null);
      if (waiting) { waiting.reject(apiError("sequence-cancelled", 0, "连接已变化，后续按键已取消")); waiting = null; }
    }
    function failed() {
      drop();
      if (opts.onState) opts.onState(false);
      if (wanted && !retry) retry = setTimeout(function () { retry = 0; connect(); }, Math.min(30000, 1000 * Math.pow(2, failures++)));
    }
    function dispatch(item) {
      pending[item.id] = item;
      item.timer = setTimeout(failed, opts.writeTimeoutMs || 15000);
      try {
        socket.send(JSON.stringify({ type: "write", id: item.id, action: item.action, body: item.body }));
        item.dispatched();
      } catch (error) { failed(); }
    }
    function flush() {
      if (!waiting || !ready || Object.keys(pending).length >= 8) return;
      var item = waiting; waiting = null; dispatch(item);
    }
    function sendPing() {
      if (!ready) return;
      if (ping && Date.now() - ping.at > 12000) { failed(); return; }
      if (!ping) { ping = { id: ++serial, at: Date.now() }; try { socket.send(JSON.stringify({ type: "ping", id: ping.id })); } catch (error) { failed(); } }
    }
    function connect() {
      if (!wanted || !opts.createSocket || socket) return;
      var target = wanted;
      try { socket = opts.createSocket(target.path.replace(/\/terminal$/, "/live")); } catch (error) { failed(); return; }
      var current = socket;
      deadline = setTimeout(failed, 5000);
      current.onopen = function () {
        if (socket !== current || wanted !== target) return;
        var frame = opts.getFrame();
        current.send(JSON.stringify({ token: target.token, since: frame.needsFull ? 0 : frame.seq, epoch: frame.needsFull ? "" : frame.epoch }));
      };
      current.onmessage = function (event) {
        if (socket !== current || wanted !== target && closing !== target) return;
        var data; try { data = JSON.parse(event.data); } catch (error) { failed(); return; }
        if (data.type === "ready") {
          clearTimeout(deadline); ready = true;
          clearTimeout(stable); stable = setTimeout(function () { stable = 0; failures = 0; }, 10000);
          heartbeat = setInterval(sendPing, 5000); sendPing();
          if (opts.onState) opts.onState(true);
        } else if (data.type === "pong" && ping && data.id === ping.id) {
          if (opts.onTiming) opts.onTiming(Math.max(1, Date.now() - ping.at)); ping = null;
        } else if (data.type === "frame" && ready) {
          opts.onFrame(data.body);
          if (opts.getFrame().needsFull) current.send(JSON.stringify({ type: "resync" }));
        } else if (data.type === "result") {
          var item = pending[data.id]; if (!item) return;
          delete pending[data.id]; clearTimeout(item.timer);
          if (data.status >= 400) {
            var body = data.body || {}; item.reject(apiError(body.error || "http", data.status, body.message || "操作未完成"));
            if (data.status === 401 || data.status === 403) failed(); else flush();
          } else { item.resolve(data.body); flush(); }
          if (closing === target && !Object.keys(pending).length) drop();
        }
      };
      current.onerror = current.onclose = failed;
    }
    return {
      open: function (path, token) {
        if (wanted && wanted.path === path && wanted.token === token) return;
        // 刚切走又切回同一会话（如从后台回来）：等回执的旧连接还在就直接接着用，在途写入照常拿回执。
        if (closing && socket && closing.path === path && closing.token === token) {
          wanted = closing; closing = null; ready = true;
          heartbeat = setInterval(sendPing, 5000); sendPing();
          if (opts.onState) opts.onState(true);
          return;
        }
        this.close(); wanted = { path: path, token: token }; failures = 0; connect();
      },
      close: function () {
        var target = wanted; wanted = null; clearTimeout(retry); retry = 0;
        // 切后台 / 锁屏 / 切「记录」/ 换会话都会走到这里。已发出的写入很可能马上就有回执，
        // 直接断开会把它们一律判成「结果未知」、锁住写队列。新请求此时已改走 HTTP（ready=false），
        // 每条在途写入仍受自己的超时约束，等不到回执才算未知。
        if (ready && target && socket && Object.keys(pending).length) {
          ready = false; closing = target;
          clearInterval(heartbeat); heartbeat = 0; ping = null;
          if (waiting) { waiting.reject(apiError("sequence-cancelled", 0, "连接已变化，后续按键已取消")); waiting = null; }
          return;
        }
        drop();
      },
      ready: function () { return ready; },
      request: function (path, body) {
        if (!ready || !wanted || path.slice(0, path.lastIndexOf("/")) !== wanted.path.replace(/\/terminal$/, "")) return null;
        var action = path.slice(path.lastIndexOf("/") + 1);
        if (["key", "input", "approval", "wheel", "mouse"].indexOf(action) < 0) return null;
        var item = { id: ++serial, action: action, body: body };
        var result = new Promise(function (resolve, reject) { item.resolve = resolve; item.reject = reject; });
        // 只有「不会让远端执行」的动作可以抢跑；Enter/提交/审批/点按都保持回执屏障。
        if (action === "input" && body.action === "insert" || action === "key" && isPipelinedKey(body.key)) {
          result.dispatched = new Promise(function (resolve) { item.dispatched = resolve; });
        } else item.dispatched = function () {};
        // 滚轮可丢可合并，键盘不能：它**不进那个唯一的等待位**，满载就丢这一格。
        // 否则「8 个按键还在途时滑一下」，随后键入的字符会收到 keys-busy——字符真的丢掉。
        if (action === "wheel") {
          if (waiting || Object.keys(pending).length >= 8) {
            item.reject(apiError("keys-busy", 409, "电脑端还没处理完，这一格滚动已丢弃"));
            return result;
          }
          dispatch(item);
          return result;
        }
        if (waiting) return Promise.reject(apiError("keys-busy", 409, "电脑端还没处理完，请稍后再试"));
        waiting = item; flush(); return result;
      }
    };
  }

  root.CCB = Object.freeze({
    STORAGE_KEY: STORAGE_KEY,
    parseHash: parseHash,
    createApi: createApi,
    createWriteQueue: createWriteQueue,
    isPipelinedKey: isPipelinedKey,
    createLatencyMonitor: createLatencyMonitor,
    createLiveTransport: createLiveTransport,
    permissionLabel: permissionLabel,
    handoffUrl: handoffUrl,
    relativeTime: relativeTime,
    sessionState: sessionState,
    inputBlockedReason: inputBlockedReason,
    inputNotice: inputNotice,
    keyHints: keyHints,
    emptyTerminal: emptyTerminal,
    applyFrame: applyFrame,
    lineText: lineText,
    copyTerminal: copyTerminal,
    isWideTerminalRow: isWideTerminalRow,
    isRuleRow: isRuleRow,
    pathTail: pathTail,
    sessionKeyOf: sessionKeyOf,
    mergeTurns: mergeTurns,
    errorText: errorText,
    normalizePanMode: normalizePanMode,
    panModeLabel: panModeLabel,
    swipeIntent: swipeIntent
  });
})(typeof window !== "undefined" ? window : this);
