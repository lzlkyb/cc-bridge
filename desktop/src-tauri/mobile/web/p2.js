/* Task reminders consume the desktop's bounded event journal, never infer completion from pixels. */
(function (root) {
  "use strict";
  root.CCBP2 = function (env) {
    var el = env.el, state = env.state, rows = [], position = null, token = "", revision = 0;
    var dialog = null, body = null, opener = null, toast = null, toastTimer = 0;
    var registration = null, enabling = false, enabled = false, detail = "", gap = false, navigation = 0;
    var KEY = "ccBridge.mobileNotifications", JOURNAL = "ccBridge.mobileActivity", TAG = "ccb-mobile-activity";
    var names = { approval: "等待审批", completed: "任务已完成", disconnected: "终端已断开" };
    try { enabled = localStorage.getItem(KEY) === "on"; } catch (error) { /* This tab only. */ }
    function save() { try { if (enabled) localStorage.setItem(KEY, "on"); else localStorage.removeItem(KEY); } catch (error) { /* This tab only. */ } }
    function unread() { return rows.filter(function (item) { return !item.read; }).length; }
    function sync() {
      Array.prototype.forEach.call(document.querySelectorAll(".p2-trigger"), function (node) {
        var count = unread(); node.setAttribute("aria-label", "任务提醒，" + count + "条未读");
        node.querySelector(".p2-count").textContent = count > 9 ? "9+" : count || "";
      });
    }
    function trigger() {
      var node = el("button", { type: "button", class: "p2-trigger", "aria-label": "任务提醒，" + unread() + "条未读", "data-focus": "activity", onClick: open }, [env.icon("bell", 18), el("span", { class: "p2-count", text: unread() > 9 ? "9+" : unread() || "" })]);
      return node;
    }
    function close() {
      navigation++;
      if (!dialog) return;
      var old = dialog; dialog = null; body = null;
      if (old.open && old.close) old.close();
      old.remove();
      if (opener && opener.isConnected) opener.focus({ preventScroll: true });
      opener = null;
    }
    function dismiss() {
      function finishDismiss() { if (env.dismissOverlay) env.dismissOverlay(); else close(); }
      if (env.dismissSheet) env.dismissSheet(dialog, finishDismiss); else finishDismiss();
    }
    function removeToast() { clearTimeout(toastTimer); toastTimer = 0; if (toast) toast.remove(); toast = null; }
    function announce(events) {
      removeToast();
      var latest = events[events.length - 1];
      toast = el("aside", { class: "p2-toast", "aria-label": "新任务提醒" }, [
        el("button", { type: "button", class: "p2-toast-open", onClick: function () { removeToast(); open(); } }, [
          el("b", { text: events.length > 1 ? events.length + " 条新提醒" : names[latest.kind] }),
          el("span", { role: "status", text: latest.label })
        ]), el("button", { type: "button", class: "p2-toast-dismiss", "aria-label": "收起提醒", onClick: removeToast }, [env.icon("close", 16)])
      ]);
      document.body.appendChild(toast); toastTimer = setTimeout(removeToast, 7000);
    }
    function supported() { return !!root.isSecureContext && typeof root.Notification !== "undefined" && !!navigator.serviceWorker; }
    function permissionText() {
      if (detail) return detail;
      if (!supported()) return "此浏览器暂不支持系统通知，页内提醒正常。可使用支持通知的 HTTPS 浏览器；iPhone 需添加到主屏幕后打开。";
      if (root.Notification.permission === "denied") return "系统通知已被浏览器阻止，可在浏览器设置中允许；页内提醒正常。";
      return enabled && root.Notification.permission === "granted" ? "系统通知已开启。页面活跃时接收，返回页面后补齐期间的提醒。" : "当前使用页内提醒。需要系统通知时再开启。";
    }
    function worker() {
      if (registration) return Promise.resolve(registration);
      return navigator.serviceWorker.register("/mobile-notifications-sw.js", { scope: "/" }).then(function () {
        return new Promise(function (resolve, reject) {
          var timer = setTimeout(function () { reject(new Error("activation-timeout")); }, 12000);
          navigator.serviceWorker.ready.then(function (ready) { clearTimeout(timer); resolve(ready); }, function (error) { clearTimeout(timer); reject(error); });
        });
      });
    }
    function systemNotify(events) {
      if (!enabled || !supported() || root.Notification.permission !== "granted") return;
      var generation = revision, auth = state.token, latest = events[events.length - 1];
      worker().then(function (ready) {
        if (generation !== revision || auth !== state.token || !enabled) return;
        registration = ready;
        // Keep remote commands, session names and bearer credentials off the lock screen.
        return ready.showNotification("CC Bridge · " + (events.length > 1 ? events.length + " 条新提醒" : names[latest.kind]), {
          body: "打开查看终端状态。网页关闭或冻结后不保证实时提醒。", tag: TAG,
          data: { sessionId: latest.sessionId }, silent: true
        });
      }).catch(function () {
        if (generation !== revision || auth !== state.token) return;
        enabled = false; save(); detail = "系统通知暂不可用，页内提醒仍正常。可稍后重新开启。"; render();
      });
    }
    function setSystem() {
      if (enabling) return;
      detail = "";
      if (enabled) { enabled = false; revision++; save(); closeSystem(); render(); return; }
      if (!supported() || root.Notification.permission === "denied") { render(); return; }
      var generation = revision, auth = state.token; enabling = true;
      // Permission must be requested directly from this user gesture, before awaiting worker setup.
      var request;
      try { request = root.Notification.requestPermission(); } catch (error) { request = Promise.reject(error); }
      render();
      Promise.resolve(request).then(function (permission) {
        if (generation !== revision || auth !== state.token) return;
        if (permission !== "granted") { detail = "系统通知未开启，页内提醒正常。"; return; }
        return worker().then(function (ready) {
          if (generation !== revision || auth !== state.token) return;
          registration = ready; enabled = true; save();
        });
      }).catch(function () { if (generation === revision && auth === state.token) detail = "系统通知暂不可用，页内提醒仍正常。可稍后重试。"; }).then(function () {
        if (generation === revision && auth === state.token) { enabling = false; render(); }
      });
    }
    function closeSystem() {
      if (registration && typeof registration.getNotifications === "function") registration.getNotifications({ tag: TAG }).then(function (items) { items.forEach(function (item) { item.close(); }); }).catch(function () { /* Already gone. */ });
    }
    function navigate(item) {
      if (!state.token) return;
      if (state.offline) { detail = "连接恢复后可进入会话，提醒已保留。"; render(); return; }
      var generation = revision, auth = state.token, journey = ++navigation, host = dialog;
      env.refreshSessions().then(function () {
        if (generation !== revision || auth !== state.token || journey !== navigation || dialog !== host) return;
        if (state.offline) { detail = "连接恢复后可进入会话，提醒已保留。"; render(); return; }
        var session = state.sessions.filter(function (row) { return row.id === item.sessionId; })[0];
        if (!session) { detail = "这个会话已关闭，提醒保留供核对。"; render(); return; }
        item.read = true; saveJournal(); sync(); close(); removeToast();
        function enter() {
          if (generation !== revision || auth !== state.token || state.offline) return;
          var target = state.sessions.filter(function (row) { return row.id === item.sessionId; })[0];
          if (!target) return;
          var agent = target.agent || {};
          if (item.kind === "approval" && target.connected && agent.state === "blocked" && agent.kind === "permission") env.openApproval(target.id);
          else env.openSession(target.id);
        }
        if (env.dismissOverlay) env.dismissOverlay(true, enter); else enter();
      }).catch(function (error) {
        if (generation !== revision || auth !== state.token || journey !== navigation || dialog !== host) return;
        if (error.code === "aborted") return;
        if (error.status === 401) { clear(); env.disconnected(); return; }
        detail = "暂时无法读取会话，请恢复连接后重试。"; render();
      });
    }
    /* 统一行语言（与 p1 共用 app.css 的 .p1-rows 块）。
       提醒项不再是一条条全宽度列表行，而是卡片 + 未读竖条：已读/未读只差一个 7px 圆点时，
       手机上扫一眼根本分不出来。「全部标为已读」从占一整行的大按钮改成组标题右侧的小字 ——
       它是顺手动作，不是这张面板的正事。
       🔴 `.p2-event` / `.p2-setting` 是脚本选择器（check-mobile-web.mjs 数 `.p2-event` 个数、
       量 `.p2-setting button` 的位置），类名不能改。 */
    function render() {
      sync(); if (!body) return;
      var focus = document.activeElement && document.activeElement.getAttribute("data-reminder"), scroll = body.scrollTop;
      var read = el("button", { type: "button", class: "ss-gact", text: "全部标为已读", "aria-label": "全部标为已读", onClick: function () { rows.forEach(function (item) { item.read = true; }); saveJournal(); removeToast(); render(); } });
      read.disabled = !unread(); read.setAttribute("data-reminder", "read");
      var list = el("ul", { class: "p2-list ss-card", "aria-label": "任务状态提醒" });
      rows.slice().reverse().forEach(function (item) {
        var at = new Date(item.at).toLocaleString([], { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
        var row = el("button", { type: "button", class: "p2-event " + (item.read ? "read" : "unread"), "data-reminder": String(item.id), onClick: function () { navigate(item); } }, [
          el("span", { class: "p2-event-copy" }, [el("b", { text: names[item.kind] }), el("span", { text: item.label }), el("small", { text: at + (item.read ? " · 已读" : " · 未读") })]),
          el("span", { class: "ss-chev", "aria-hidden": "true" })
        ]); list.appendChild(el("li", {}, [row]));
      });
      var systemLabel = enabling ? "正在开启…" : enabled && supported() && root.Notification.permission === "granted" ? "关闭系统通知" : "开启系统通知";
      var system = el("button", { type: "button", class: "p1-action p2-system", text: systemLabel, "aria-label": systemLabel, onClick: setSystem });
      system.disabled = enabling || !supported() || root.Notification.permission === "denied"; system.setAttribute("data-reminder", "system");
      body.replaceChildren(
        el("p", { class: "ss-gtitle" }, [el("span", { text: "最近提醒" }), read]),
        rows.length ? list : el("p", { class: "p2-empty muted", text: "暂时没有新提醒。首次打开从当前状态开始记录。" }),
        gap ? el("p", { class: "ss-foot", text: "离开时间较长，仅保留最近的提醒；请同时核对当前会话状态。" }) : el("span", {}),
        el("section", { class: "p2-setting", "aria-label": "系统通知" }, [
          el("p", { class: "ss-gtitle" }, [el("span", { text: "系统通知" })]),
          el("p", { class: "ss-foot", role: "status", text: permissionText() }),
          el("p", { class: "ss-foot", text: "网页关闭或被系统冻结后不保证实时提醒。通知只显示状态，不展示任务内容。" }),
          // 按钮放最后：说明文字若排在它下面，短屏滚到底时按钮会被推到视口上方，
          // 用户以为「没有开启入口」。`check-mobile-web.mjs` 正是按这一点断言的。
          system
        ]));
      body.scrollTop = scroll;
      if (focus) { var target = Array.prototype.find.call(body.querySelectorAll("[data-reminder]"), function (node) { return node.getAttribute("data-reminder") === focus; }); if (target) target.focus({ preventScroll: true }); }
    }
    function open() {
      if (!state.token || dialog) return;
      removeToast(); opener = document.activeElement;
      if (env.openOverlay) env.openOverlay(open);
      body = el("div", { class: "p2-body" });
      var dismissButton = el("button", { type: "button", class: "p1-close", "aria-label": "关闭提醒", onClick: dismiss }, [el("i", { text: "×", "aria-hidden": "true" })]);
      dialog = el("dialog", { class: "p1-dialog p1-sheet p1-rows p2-dialog", "aria-labelledby": "p2-title", onCancel: function (event) { event.preventDefault(); dismiss(); } }, [
        el("button", { type: "button", class: "p1-grab", "aria-label": "展开底部面板", "aria-expanded": "false" }),
        el("header", { class: "p1-header" }, [el("h2", { id: "p2-title", text: "任务提醒" }), dismissButton]), body
      ]);
      if (env.sheetInteractions) env.sheetInteractions(dialog, dismiss);
      document.body.appendChild(dialog); render();
      if (dialog.showModal) dialog.showModal(); else dialog.setAttribute("open", "");
      dismissButton.focus({ preventScroll: true });
    }
    function validReminder(item, upper) {
      return item && Number.isSafeInteger(item.id) && item.id > 0 && item.id <= upper &&
        Object.prototype.hasOwnProperty.call(names, item.kind) && typeof item.sessionId === "string" &&
        typeof item.label === "string" && Number.isFinite(item.at) && item.at >= 0 && item.at <= 8640000000000000;
    }
    function deviceId() { return (state.device || {}).id; }
    function saveJournal() {
      if (!deviceId() || !position) return;
      try { localStorage.setItem(JOURNAL, JSON.stringify({ device: deviceId(), position: position, rows: rows, gap: gap })); }
      catch (error) { /* Private browsing keeps reminders in this tab. */ }
    }
    function restoreJournal(activity) {
      try {
        var saved = JSON.parse(localStorage.getItem(JOURNAL) || "null");
        if (!saved || !deviceId() || saved.device !== deviceId() || !saved.position ||
            saved.position.epoch !== activity.epoch || !Number.isSafeInteger(saved.position.cursor) ||
            saved.position.cursor < 0 || saved.position.cursor > activity.cursor || !Array.isArray(saved.rows)) return;
        position.cursor = saved.position.cursor;
        rows = saved.rows.slice(-50).filter(function (item) { return validReminder(item, position.cursor); });
        gap = !!saved.gap;
      } catch (error) { /* Start with the server baseline if local storage is unavailable. */ }
    }
    function receive(activity) {
      if (!state.token || !activity || typeof activity.epoch !== "string" || !Number.isSafeInteger(activity.cursor) || activity.cursor < 0) return;
      if (token !== state.token || !position || position.epoch !== activity.epoch) {
        revision++; close(); removeToast(); rows = []; gap = false; detail = ""; enabling = false; token = state.token;
        position = { epoch: activity.epoch, cursor: activity.cursor };
        // The first response identifies the pairing. The next poll can use its saved cursor to catch up.
        restoreJournal(activity);
        saveJournal(); sync(); return;
      }
      if (activity.cursor < position.cursor) return;
      var fresh = (Array.isArray(activity.events) ? activity.events : []).filter(function (item) {
        return validReminder(item, activity.cursor) && item.id > position.cursor;
      }).sort(function (a, b) { return a.id - b.id; }).filter(function (item, index, all) { return !index || all[index - 1].id !== item.id; }).map(function (item) {
        return { id: item.id, kind: item.kind, sessionId: item.sessionId, label: item.label.slice(0, 256), at: item.at, read: false };
      });
      var gapChanged = !gap && !!activity.truncated;
      if (position.cursor !== activity.cursor || fresh.length || gapChanged) {
        position.cursor = activity.cursor; gap = gap || !!activity.truncated;
        rows = rows.concat(fresh).slice(-50); saveJournal();
      }
      if (fresh.length || gapChanged) render();
      if (fresh.length) { if (!dialog) announce(fresh); systemNotify(fresh); }
    }
    function clear() {
      revision++; close(); removeToast(); closeSystem(); rows = []; position = null; token = ""; detail = ""; gap = false; enabled = false; enabling = false; save(); registration = null; sync();
      try { localStorage.removeItem(JOURNAL); } catch (error) { /* No local journal to clear. */ }
    }
    if (navigator.serviceWorker) navigator.serviceWorker.addEventListener("message", function (event) {
      if (!event.source || !event.source.scriptURL || new URL(event.source.scriptURL, location.href).origin !== location.origin || new URL(event.source.scriptURL, location.href).pathname !== "/mobile-notifications-sw.js") return;
      if (!event.data || event.data.type !== "ccb:activity" || typeof event.data.sessionId !== "string") return;
      // 点通知就算「看到了」。原来这里直接跳转，未读计数要等用户再进提醒面板点一次才清；
      // 审批直达也一并交给 `queueNotification` → `openSession(..., pendingEntry)` 处理。
      var seen = rows.slice().reverse().filter(function (row) { return row.sessionId === event.data.sessionId; })[0];
      if (seen && !seen.read) { seen.read = true; saveJournal(); removeToast(); render(); }
      if (env.openNotification) { env.openNotification(event.data.sessionId); return; }
      if (!state.token) return;
      var item = rows.slice().reverse().filter(function (row) { return row.sessionId === event.data.sessionId; })[0];
      open(); navigate(item || { sessionId: event.data.sessionId, kind: "completed" });
    });
    return { cursor: function () { return token === state.token ? position : null; }, receive: receive, trigger: trigger, open: open, close: close, clear: clear };
  };
})(window);
