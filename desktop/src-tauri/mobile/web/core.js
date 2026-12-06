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
    function call(method, path, body, needsAuth) {
      var headers = { Accept: "application/json" };
      var init = { method: method, headers: headers, credentials: "omit", cache: "no-store" };
      if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      if (needsAuth) {
        var token = opts.getToken();
        if (!token) return Promise.reject(apiError("no-token", 401, "尚未配对"));
        headers["Authorization"] = "Bearer " + token;
      }
      return opts.fetchFn(path, init).then(
        function (res) {
          return res.text().then(function (text) {
            var data = null;
            try {
              data = text ? JSON.parse(text) : null;
            } catch (err) {
              data = null;
            }
            if (!res.ok) {
              // 对方没给我们的 JSON 错误体时，只能按状态码猜：
              // 503 / 408 是入口自己的超时；其余 5xx 多半是隧道边缘在说「联系不上源站」。
              var code = (data && data.error) || "http";
              if (!data) {
                if (res.status === 503 || res.status === 408) code = "timeout";
                else if (res.status >= 500) code = "unreachable";
              }
              var err = apiError(
                code,
                res.status,
                (data && data.message) || "请求失败（" + res.status + "）"
              );
              // 服务端随错误带给用户的补充说明（比如「为什么读不到会话记录」）。
              err.detail = (data && data.detail) || "";
              throw err;
            }
            return data;
          });
        },
        function () {
          // 不透传底层错误：里面可能带网络细节，界面上也只需要一句人话。
          throw apiError("network", 0, "联系不上电脑");
        }
      );
    }

    return {
      pairInfo: function (code) {
        // 带上码：电脑只对「手里拿着当前那张码」的人报主机名（这个接口在鉴权之前）。
        var query = code ? "?code=" + encodeURIComponent(code) : "";
        return call("GET", "/api/pair/info" + query);
      },
      pair: function (code) {
        return call("POST", "/api/pair", { code: code });
      },
      state: function () {
        return call("GET", "/api/state", undefined, true);
      },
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
      approve: function (id, action, approvalId) {
        return call(
          "POST",
          "/api/sessions/" + encodeURIComponent(id) + "/approval",
          { action: action, approvalId: approvalId },
          true
        );
      },
      /**
       * 拉一个会话的**当前一屏**。`since` 是手里那一帧的 `seq`：一样就只回一句
       * `{seq, unchanged:true}`（几乎不占流量），落后一帧给增量，落后更多给整屏。
       */
      terminal: function (id, since) {
        var query = since ? "?since=" + encodeURIComponent(since) : "";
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
      history: function (id, before) {
        var query = before ? "?before=" + encodeURIComponent(before) : "";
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
      input: function (id, text, operationId) {
        return call(
          "POST",
          "/api/sessions/" + encodeURIComponent(id) + "/input",
          { text: text, operationId: operationId },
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
      wheel: function (id, direction, steps, since) {
        return call(
          "POST",
          "/api/sessions/" + encodeURIComponent(id) + "/wheel",
          { direction: direction, steps: steps, since: since || undefined },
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
      key: function (id, key, operationId) {
        return call(
          "POST",
          "/api/sessions/" + encodeURIComponent(id) + "/key",
          { key: key, operationId: operationId },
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
    if (!agent) return { tone: "neutral", text: "Claude Code 未上报状态" };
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
      seq: 0,
      cols: 0,
      rows: 0,
      lines: {},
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
  function applyFrame(view, frame) {
    // `rows` 不是数字的响应不是帧：老版本的 `{"status":"forwarded"}`、错误体都长这样。
    // 拿它当帧会算出「尺寸变了」并把整屏清空——画面直接变白。
    if (!frame || frame.unchanged || !(frame.rows > 0)) return false;
    var resized = view.rows !== frame.rows || view.cols !== frame.cols;
    if (frame.full || resized) view.lines = {};
    var changed = frame.changed || [];
    var lines = frame.lines || {};
    for (var i = 0; i < changed.length; i++) {
      var y = changed[i];
      view.lines[y] = lines[y] || [];
    }
    // 让画面页只换变了的行。`null` = 整屏（首帧、尺寸变化、或服务端标了 full）——
    // 那种情况行数也会变，页面本来就该整块重来。
    view.dirty = frame.full || resized ? null : changed.slice();
    view.seq = frame.seq || 0;
    view.cols = frame.cols || 0;
    view.rows = frame.rows || 0;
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
    if (at < 0) return { turns: kept.concat(fresh), changed: true };
    var same = kept.length - at === fresh.length;
    for (var j = 0; same && j < fresh.length; j++) {
      same = sameTurn(kept[at + j], fresh[j]);
    }
    return { turns: kept.slice(0, at).concat(fresh), changed: !same };
  }

  function permissionLabel(permission) {
    return permission === "approve" ? "查看记录 + 审批" : "仅查看记录";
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
        return "只能发送纯文本：换行、Tab、方向键不能通过手机发送。";
      case "input-too-long":
        return "这句话太长了，请分成几条发送。";
      case "unknown-key":
        // 只会在手机页比电脑端新的时候出现：新版手机认得某个键、旧版电脑不认。
        return "电脑端不认这个按键，请把 CC Bridge 更新到最新版。";
      case "desktop-unavailable":
        return "电脑端没有响应，请到电脑上处理。";
      case "busy":
        return "上一条还在处理，请稍后再试。";
      case "keys-busy":
        // 键不串行，只有「几百个键全悬着、电脑端一条都没回」才会走到这里。
        // 不能复用 busy 那句「上一条还在处理」——键根本没有「上一条」在等。
        return "按键太多，电脑端还没处理完，请稍后再试。";
      case "no-token":
        return "尚未配对，请先扫码。";
      case "bad-request":
        return "请求格式不对，请刷新页面后重试。";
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
        notice: "它正在干活：Esc 打断这一步，Ctrl+C 直接杀掉"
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

  root.CCB = Object.freeze({
    STORAGE_KEY: STORAGE_KEY,
    parseHash: parseHash,
    createApi: createApi,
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
    pathTail: pathTail,
    sessionKeyOf: sessionKeyOf,
    mergeTurns: mergeTurns,
    errorText: errorText,
    normalizePanMode: normalizePanMode,
    panModeLabel: panModeLabel,
    swipeIntent: swipeIntent
  });
})(typeof window !== "undefined" ? window : this);
