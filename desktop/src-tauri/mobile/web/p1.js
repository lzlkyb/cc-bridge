/* Low-frequency mobile tools. Their dialog stays outside the polled terminal DOM. */
(function (root) {
  "use strict";
  root.CCBP1 = function (env) {
    var state = env.state, el = env.el, api = env.api, dialog = null, body = null;
    var attempts = Object.create(null), reading = false, font = 12, openedAt = null;
    try { var saved = Number(localStorage.getItem("ccBridge.mobileFontSize")); if (saved >= 10 && saved <= 22) font = saved; } catch (e) { /* Private browsing keeps the default. */ }
    function applyFont() { document.documentElement.style.setProperty("--mobile-terminal-font", font + "px"); if (env.readerLayout) env.readerLayout(); }
    applyFont();
    // 长行折行默认开：只记「关」，读不到当默认。渲染侧只认 body 上的 class（app.js `wrapLines`）。
    var wrap = true;
    try { wrap = localStorage.getItem("ccBridge.mobileWrap") !== "off"; } catch (e) { /* Private browsing keeps the default. */ }
    function applyWrap() { document.body.classList.toggle("mobile-wrap", wrap); if (env.readerLayout) env.readerLayout(); }
    function changeWrap(enabled) {
      wrap = !!enabled; applyWrap();
      try { localStorage.setItem("ccBridge.mobileWrap", wrap ? "on" : "off"); } catch (e) { /* This session only. */ }
    }
    applyWrap();
    function canWrite() { return !!state.token && !state.offline && (state.device || {}).permission === "approve"; }
    function live(id, epoch, token) { return !!dialog && state.sessionId === id && state.sessionEpoch === epoch && state.token === token; }
    function button(label, action, disabled, extra) {
      return el("button", { type: "button", class: "p1-action" + (extra ? " " + extra : ""), text: label, "aria-label": label, disabled: !!disabled, onClick: action });
    }
    function close() {
      if (!dialog) return;
      var old = dialog; dialog = null; body = null;
      if (old.open && old.close) old.close();
      old.remove();
      if (openedAt && openedAt.isConnected) openedAt.focus({ preventScroll: true });
      openedAt = null;
    }
    function dismiss() { if (env.dismissOverlay) env.dismissOverlay(true); else close(); }
    function finish(action) {
      close();
      if (env.dismissOverlay) env.dismissOverlay(true, action); else action();
    }
    function open(title, reopen) {
      close(); openedAt = document.activeElement;
      if (env.openOverlay) env.openOverlay(reopen);
      body = el("div", { class: "p1-body" });
      dialog = el("dialog", { class: "p1-dialog p1-sheet", "aria-labelledby": "p1-title", onCancel: function (event) { event.preventDefault(); dismiss(); } }, [
        el("button", { type: "button", class: "p1-grab", "aria-label": "展开底部面板", "aria-expanded": "false" }),
        el("header", { class: "p1-header" }, [el("h2", { id: "p1-title", text: title }), button("关闭工具面板", dismiss)]), body
      ]);
      if (env.sheetInteractions) env.sheetInteractions(dialog, dismiss);
      document.body.appendChild(dialog);
      if (dialog.showModal) dialog.showModal(); else dialog.setAttribute("open", "");
      dialog.querySelector(".p1-header button").focus({ preventScroll: true });
      return body;
    }
    function note(host, message, bad) {
      var old = host.querySelector(".p1-status"); if (old) old.remove();
      host.appendChild(el("p", { class: "p1-status msg " + (bad ? "bad" : "muted"), role: "status", text: message }));
    }
    function failure(host, err) {
      if (err.status === 401) { close(); env.disconnected(); return; }
      if (host.isConnected) note(host, err.message || env.errorText(err), true);
    }
    function act(payload, host, trigger) {
      if (!canWrite()) { note(host, "当前无法操作，请检查连接和设备权限", true); return Promise.resolve(); }
      var token = state.token, signature = JSON.stringify(payload);
      var operation = attempts[signature] || (attempts[signature] = env.operationId());
      trigger.disabled = true; note(host, "正在处理…");
      return api.sessionAction(Object.assign({}, payload, { operationId: operation })).then(function (result) {
        delete attempts[signature];
        if (state.token !== token) return;
        var active = host.isConnected;
        if (active) close();
        var epoch = state.sessionEpoch, id = state.sessionId;
        // 操作已成功，刷新失败不影响下一步：更晚发出的轮询先到时 refreshSessions 会以 aborted 拒绝（状态已由
        // 轮询应用），若落进下面的 catch，面板已关、什么提示都没有，也不会进入新建的会话。
        return env.refreshSessions().catch(function () {}).then(function () {
          var closed = payload.action === "close" && !state.sessionId;
          if (state.token !== token || !active || state.sessionEpoch !== epoch || state.sessionId !== id && !closed) return;
          finish(function () {
            if (state.token !== token) return;
            if (payload.action === "close" || result.stateReady === false) env.closeSession();
            else if (result.sessionId && result.sessionId !== state.sessionId) env.openSession(result.sessionId);
            else env.render();
          });
        });
      }).catch(function (err) {
        // Keep the same operation number after a lost response; never create a second terminal.
        if (["execution-unknown", "network", "timeout", "unreachable", "busy"].indexOf(err.code) < 0) delete attempts[signature];
        if (state.token === token) {
          failure(host, err);
          if ((err.code === "execution-unknown" || err.code === "busy" && err.recovery) && host.isConnected && !host.querySelector(".p1-reconcile")) {
            var recovery = err.recovery || Object.assign({}, payload, { operationId: operation });
            host.appendChild(el("p", { class: "note", text: "先关闭面板查看会话列表或电脑终端，确认操作结果。仍需操作时再恢复；恢复不会撤销已经完成的操作。" }));
            var reconcile = button("已核对，恢复操作", function () {
              if (!canWrite()) return;
              reconcile.disabled = true;
              api.sessionAction(Object.assign({}, recovery, { reconcile: true })).then(function () {
                if (state.token !== token) return;
                delete attempts[signature];
                var oldPayload = Object.assign({}, recovery); delete oldPayload.operationId;
                delete attempts[JSON.stringify(oldPayload)];
                if (host.isConnected) { reconcile.remove(); note(host, "已恢复，可重新操作"); trigger.disabled = !canWrite(); }
              }).catch(function (error) { if (state.token === token) { failure(host, error); if (reconcile.isConnected) reconcile.disabled = !canWrite(); } });
            }, !canWrite(), "p1-reconcile");
            host.appendChild(reconcile);
          }
        }
      }).then(function () { if (trigger.isConnected) trigger.disabled = !canWrite(); });
    }
    function newSession(event) {
      // Safari does not focus a button on pointer activation; retain the real opener.
      if (event && event.currentTarget) event.currentTarget.focus({ preventScroll: true });
      var host = open("新建终端会话", newSession), token = state.token; note(host, "正在读取电脑保存的连接…");
      api.connections().then(function (result) {
        if (!host.isConnected || state.token !== token) return;
        host.replaceChildren();
        var query = el("input", { type: "search", class: "p1-input", placeholder: "搜索连接", "aria-label": "搜索已保存连接" });
        var list = el("div", { class: "p1-connection-list" });
        function render() {
          var rows = (result.connections || []).filter(function (item) { return [item.name, item.host, item.group].join(" ").toLowerCase().indexOf(query.value.toLowerCase()) >= 0; });
          list.replaceChildren();
          rows.forEach(function (item) {
            var trigger = button("新建：" + (item.name || item.host), function () {
              Array.prototype.forEach.call(list.querySelectorAll("button"), function (b) { b.disabled = true; });
              query.disabled = true;
              act({ action: "create", connectionId: item.id }, host, trigger).then(function () {
                if (host.isConnected) { query.disabled = false; render(); }
              });
            }, !canWrite());
            trigger.appendChild(el("small", { text: [item.group, item.host].filter(Boolean).join(" · ") })); list.appendChild(trigger);
          });
          if (!rows.length) list.appendChild(el("p", { class: "muted", text: result.connections.length ? "没有匹配的连接" : "电脑尚未保存 SSH 连接，请先在电脑端添加。" }));
        }
        query.addEventListener("input", render); host.appendChild(query); host.appendChild(list); render();
      }).catch(function (err) { failure(host, err); });
    }
    function rename(session) {
      var host = open("重命名会话", function () { rename(env.currentSession()); });
      var input = el("input", { class: "p1-input", maxlength: 64, value: session.label, "aria-label": "会话名称" });
      var save = button("保存名称", function () {
        var label = input.value.trim();
        if (!label) { note(host, "请输入会话名称", true); return; }
        input.disabled = true;
        act({ action: "rename", sessionId: session.id, label: label }, host, save).then(function () { if (input.isConnected) input.disabled = false; });
      }, !canWrite());
      host.appendChild(el("label", { text: "会话名称" }, [input])); host.appendChild(save); input.focus();
    }
    function confirmClose(session) {
      var host = open("关闭终端会话", function () { confirmClose(env.currentSession()); });
      host.appendChild(el("p", { text: "关闭“" + session.label + "”也会关闭电脑上的对应终端，可能中断正在运行的程序。" }));
      var confirm = button("确认关闭会话", function () { act({ action: "close", sessionId: session.id }, host, confirm); }, !canWrite(), "bad");
      host.appendChild(button("保留会话", dismiss)); host.appendChild(confirm);
    }
    function setReading(value) {
      reading = !!value; document.body.classList.toggle("mobile-reading", reading);
      var old = document.getElementById("p1-reading-tools"); if (old) old.remove();
      if (reading) {
        if (env.stopTouch) env.stopTouch();
        var hadCommands = state.commandsOpen;
        close(); state.keys.open = false; state.commandsOpen = false;
        if (hadCommands) env.render();
        document.body.appendChild(el("div", { id: "p1-reading-tools", class: "p1-reading-tools" }, [
          button("退出全屏阅读", function () { setReading(false); }), button("阅读显示", fontPanel)
        ]));
      }
      env.syncCompose(); env.measureCompose();
    }
    function changeFont(value) {
      font = Math.max(10, Math.min(22, value)); applyFont();
      try { localStorage.setItem("ccBridge.mobileFontSize", String(font)); } catch (e) { /* Keep the session preference in memory. */ }
    }
    function fontPanel() {
      var host = open("阅读显示", fontPanel), size = el("output", { text: font + " px", "aria-live": "polite" });
      function update(delta) { changeFont(delta === 0 ? 12 : font + delta); size.textContent = font + " px"; less.disabled = font <= 10; more.disabled = font >= 22; }
      var less = button("减小字号", function () { update(-1); }, font <= 10);
      var more = button("增大字号", function () { update(1); }, font >= 22);
      host.appendChild(el("div", { class: "p1-font-controls" }, [less, size, more]));
      host.appendChild(button("恢复默认字号", function () { update(0); }));
      // 折行开着时「适合宽度」没有意义（本来就不横滑），置灰保留，免得用户以为功能没了。
      var fit = button(document.body.classList.contains("mobile-fit") ? "恢复可读字号" : "适合宽度", function () {
        var enabled = document.body.classList.toggle("mobile-fit"); fit.textContent = enabled ? "恢复可读字号" : "适合宽度";
        if (env.readerLayout) env.readerLayout();
      }, wrap);
      var wrapButton;
      // 名字固定成「长行折行」，开关状态走 aria-pressed + 文案后缀：读屏念一次就懂，测试也不用追着改。
      function syncWrapButton() {
        wrapButton.textContent = "长行折行：" + (wrap ? "开" : "关");
        wrapButton.setAttribute("aria-pressed", wrap ? "true" : "false");
        fit.disabled = wrap;
        fit.title = wrap ? "已按屏幕宽度折行，不需要再缩放字号" : "";
      }
      wrapButton = button("长行折行", function () { changeWrap(!wrap); syncWrapButton(); });
      syncWrapButton();
      host.appendChild(wrapButton);
      host.appendChild(fit);
      host.appendChild(el("p", { class: "note", text: "宽度够时仍是一行，超出手机宽度才折行；关掉后改为左右滑动查看。" }));
      host.appendChild(el("p", { class: "note", text: "仅调整手机阅读显示，不改变电脑终端行列。" }));
    }
    function menu(event) {
      if (event && event.currentTarget) event.currentTarget.focus({ preventScroll: true });
      var session = env.currentSession(); if (!session) return;
      var host = open("会话工具", menu), writable = canWrite();
      host.parentNode.classList.add("p1-menu");
      function row(label, glyph, action, disabled, extra) {
        var control = button(label, action, disabled, extra);
        control.replaceChildren(env.icon(glyph, 20), el("span", { class: "p1-row-label", text: label }), env.icon("chevronRight", 20));
        host.appendChild(control); return control;
      }
      host.appendChild(el("h3", { class: "p1-group", text: "当前会话" }));
      if (env.notifications) row("任务提醒", "bell", function () { finish(env.notifications); });
      if (env.openKeys) row("特殊按键", "keyboard", function () { close(); env.openKeys(); });
      if (env.touchStatus) {
        var touch = env.touchStatus();
        var touchControl = row(touch.on ? "关闭触控点按" : "触控点按", "hand", function () { finish(env.toggleTouch); }, !touch.on && !!touch.reason && !touch.transient);
        touchControl.setAttribute("aria-pressed", touch.on ? "true" : "false");
        if (touch.reason) { touchControl.title = touch.reason; host.appendChild(el("p", { class: "note", text: touch.reason })); }
      }
      row("查看文件", "folder", files, !session.connected || state.offline);
      row("全屏阅读", "expand", function () { finish(function () { setReading(true); }); });
      row("阅读显示", "type", fontPanel);
      if (env.remoteScroll) {
        // 后退再前进时路由恢复靠这个回调重开面板；漏了它 `overlay.reopen()` 会抛异常，
        // 后面的 rememberRoute 与回调全部被跳过（面板再也回不来）。
        var remoteScrollPanel = function () {
          var target = open("远端翻页", remoteScrollPanel);
          target.appendChild(el("p", { class: "note", text: "下面的按钮和实时画面上的上下滑动都会发送电脑滚轮。读取更早画面后，滑动用于本地阅读。" }));
          target.appendChild(button("向远端画面上翻", function () { env.remoteScroll(-1); }, !canWrite()));
          target.appendChild(button("向远端画面下翻", function () { env.remoteScroll(1); }, !canWrite()));
        };
        row("远端翻页", "scroll", remoteScrollPanel);
      }
      host.appendChild(el("h3", { class: "p1-group", text: "会话管理" }));
      row("重命名会话", "edit", function () { rename(session); }, !writable);
      if (!session.connected) {
        var reconnect = row("重新连接会话", "refresh", function () { act({ action: "reconnect", sessionId: session.id }, host, reconnect); }, !writable);
      }
      row("关闭会话", "close", function () { confirmClose(session); }, !writable, "bad");
    }
    function join(dir, name) { return (dir === "/" ? "" : dir.replace(/\/$/, "")) + "/" + name; }
    function files(initialPath, selectedFile) {
      var session = env.currentSession(); if (!session || !session.connected) return;
      var directory = typeof initialPath === "string" ? initialPath : session.cwd || "";
      var id = session.id, epoch = state.sessionEpoch, token = state.token, host = open("会话文件", function () { files(directory); });
      var revision = 0, busyUpload = false, directoryReady = false, lastSuccess = "";
      function current() { return host.isConnected && live(id, epoch, token); }
      function fillInto(where, path) {
        if (!current() || !canWrite()) return;
        if (env.fillPath(path) === false) { note(where, "输入尚未就绪，请稍后重试。", true); return; }
        finish(function () {
          if (state.sessionId === id && state.sessionEpoch === epoch && state.token === token && canWrite() && env.focusCompose) env.focusCompose();
        });
      }
      function badName(name) { return !name || name === "." || name === ".." || /[\/\\]/.test(name); }
      // 同目录改名：只换名字不挪位置，撞名由电脑端拒绝（不覆盖）。
      function renameForm(where, path, name, after) {
        var input = el("input", { class: "p1-input", value: name, "aria-label": "新名字", autocapitalize: "off", spellcheck: "false", "data-write": "1" });
        var submit = el("button", { type: "submit", text: "确认改名", "aria-label": "确认改名", disabled: !canWrite(), "data-write": "1" });
        return el("form", { class: "p1-directory-form", onSubmit: function (event) {
          event.preventDefault();
          var next = input.value.trim();
          if (next === name) return;
          if (badName(next)) { note(where, "请输入新的名字，不能含 / 或 \\", true); return; }
          submit.disabled = true; note(where, "正在改名…");
          api.renameEntry(id, path, next).then(function (result) { if (current()) after(result.path); })
            .catch(function (err) { if (current()) failure(where, err); })
            .then(function () { if (submit.isConnected) submit.disabled = !canWrite(); });
        } }, [input, submit]);
      }
      // 删除要点两次：手机上误触太容易，而远端删除撤不回来。目录只删空的。
      function deleteControls(where, path, label, isDir, after) {
        var confirmRow = el("div", { class: "p1-confirm", hidden: true });
        var ask = button(isDir ? "删除此目录" : "删除文件", function () {
          ask.hidden = true; confirmRow.hidden = false;
          note(where, isDir ? "只能删除空目录，删除后不能恢复。" : "删除后不能恢复。", true);
        }, !canWrite(), "bad");
        var yes = button("确认删除“" + label + "”", function () {
          yes.disabled = true; note(where, "正在删除…");
          api.deleteEntry(id, path).then(function () { if (current()) after(); })
            .catch(function (err) { if (current()) { failure(where, err); if (yes.isConnected) yes.disabled = !canWrite(); } });
        }, !canWrite(), "bad");
        ask.setAttribute("data-write", "1"); yes.setAttribute("data-write", "1");
        var no = button("取消删除", function () {
          confirmRow.hidden = true; ask.hidden = false;
          var status = where.querySelector(".p1-status"); if (status) status.remove();
        });
        confirmRow.appendChild(no); confirmRow.appendChild(yes);
        return [ask, confirmRow];
      }
      function parentOf(path) { return path.replace(/\/+$/, "").split("/").slice(0, -1).join("/") || "/"; }
      function fileActions(path, entry) {
        var target = open("文件操作", function () { files(directory, { path: path, entry: entry }); }), name = entry.name; host = target; revision++;
        target.appendChild(el("code", { class: "p1-file-path", text: path }));
        target.appendChild(button("返回目录", function () { if (env.dismissOverlay) env.dismissOverlay(false); else load(directory); }));
        if (entry.isSymlink) {
          target.appendChild(el("p", { class: "note", text: "符号链接：目标类型尚未确认，可尝试按目录打开。" }));
          target.appendChild(button("按目录打开", function () { files(path); }));
        }
        target.appendChild(button("复制文件路径", function (event) { env.copy(path, event.currentTarget); }));
        target.appendChild(button("填入输入框", function () { fillInto(target, path); }, !canWrite()));
        var preview = el("pre", { class: "p1-preview", tabindex: 0, "aria-label": "文本文件预览", hidden: true });
        var previewButton = button("预览文本", function () {
          previewButton.disabled = true; note(target, "正在读取文本…"); var readRevision = ++revision;
          api.previewFile(id, path).then(function (result) {
            if (!current() || readRevision !== revision) return;
            preview.textContent = result.text; preview.hidden = false;
            note(target, result.truncated ? "仅预览前 128 KB，下载可查看完整文件。" : "文本预览");
          }).catch(function (err) { if (current() && readRevision === revision) failure(target, err); })
            .then(function () { if (previewButton.isConnected) previewButton.disabled = false; });
        });
        target.appendChild(previewButton);
        var download = button("下载文件", function () {
          download.disabled = true; note(target, "正在准备下载…");
          api.downloadFile(id, path).then(function (blob) {
            if (!current()) return;
            var url = URL.createObjectURL(blob), link = el("a", { href: url, download: name });
            document.body.appendChild(link); link.click(); link.remove();
            setTimeout(function () { URL.revokeObjectURL(url); }, 60000); note(target, "已交给浏览器下载");
          }).catch(function (err) { if (current()) failure(target, err); }).then(function () { if (download.isConnected) download.disabled = false; });
        }, entry.size > 8 * 1024 * 1024);
        target.appendChild(download); target.appendChild(preview);
        // 改名与删除收在折叠区里：低频，而且不该和「填入」「下载」挤在一起被误点。
        var tools = el("details", { class: "p1-dir-tools" }, [el("summary", { text: "改名或删除" })]);
        // 成功后沿返回路由回到目录（重新读取），不再压一层：否则按返回会回到已删或已改名的文件。
        // 期间用户若已离开这个面板，就不再动导航。
        function backToDirectory() {
          if (host !== target) return;
          if (env.dismissOverlay) env.dismissOverlay(false); else files(directory);
        }
        tools.appendChild(renameForm(target, path, name, backToDirectory));
        deleteControls(target, path, name, false, backToDirectory).forEach(function (node) { tools.appendChild(node); });
        target.appendChild(tools);
        if (entry.size > 8 * 1024 * 1024) note(target, "文件超过 8 MB，请在电脑端下载。");
      }
      // 当前目录的操作：新建子目录；非根目录还能改名、删除（仅空目录）。折叠起来不占列表的位置。
      function directoryTools(path) {
        var tools = el("details", { class: "p1-dir-tools" }, [el("summary", { text: "目录操作" })]);
        // 异步回调返回时，用户可能已点开某个文件（host 换成了文件操作面板）：那时不再刷新目录。
        var panel = host;
        function stillHere() { return current() && host === panel; }
        var input = el("input", { class: "p1-input", "aria-label": "新文件夹名字", placeholder: "新文件夹名字", autocapitalize: "off", spellcheck: "false", disabled: !canWrite(), "data-write": "1" });
        var create = el("button", { type: "submit", text: "新建", "aria-label": "新建文件夹", disabled: !canWrite(), "data-write": "1" });
        tools.appendChild(el("form", { class: "p1-directory-form", onSubmit: function (event) {
          event.preventDefault();
          var name = input.value.trim();
          if (badName(name)) { note(host, "请输入文件夹名字，不能含 / 或 \\", true); return; }
          create.disabled = true; note(host, "正在新建文件夹…");
          api.makeDir(id, join(path, name)).then(function () { if (stillHere()) load(path); })
            .catch(function (err) { if (stillHere()) failure(host, err); })
            .then(function () { if (create.isConnected) create.disabled = !canWrite(); });
        } }, [input, create]));
        if (path !== "/") {
          var label = path.replace(/\/+$/, "").split("/").pop();
          tools.appendChild(renameForm(host, path, label, function (renamed) { if (stillHere()) load(renamed); }));
          deleteControls(host, path, label, true, function () { if (stillHere()) load(parentOf(path)); }).forEach(function (node) { tools.appendChild(node); });
        }
        return tools;
      }
      function directoryNavigation(path) {
        var route = el("input", { class: "p1-input", value: path, "aria-label": "远端目录", autocapitalize: "off", spellcheck: "false" });
        host.appendChild(el("form", { class: "p1-directory-form", onSubmit: function (event) { event.preventDefault(); load(route.value); } }, [route, el("button", { type: "submit", text: "前往", "aria-label": "前往目录" })]));
        host.appendChild(button("上级目录", function () { load(parentOf(route.value)); }, path === "/"));
      }
      // `uploaded`：刚上传完的文件路径。目录刷新后在顶部给一个「填入输入框」，不用再在列表里找它。
      function load(path, uploaded) {
        if (!current() || busyUpload) return;
        var request = ++revision;
        directoryReady = false;
        if (!host.querySelector(".p1-directory-form")) { host.replaceChildren(); directoryNavigation(path); }
        host.querySelector('[aria-label="远端目录"]').value = path;
        host.querySelector('[aria-label="上级目录"]').disabled = path === "/";
        Array.prototype.forEach.call(host.querySelectorAll('.p1-file-list button,.p1-upload,.p1-dir-tools button,.p1-dir-tools input'), function (node) { node.disabled = true; });
        Array.prototype.forEach.call(host.querySelectorAll(".p1-retry"), function (node) { node.remove(); });
        note(host, "正在读取目录…");
        api.files(id, path).then(function (result) {
          if (!current() || request !== revision) return;
          directoryReady = true;
          directory = result.path; lastSuccess = directory; host.replaceChildren(); directoryNavigation(directory);
          if (uploaded) {
            var name = uploaded.split("/").pop();
            host.appendChild(el("p", { class: "note", role: "status", text: "已上传“" + name + "”，可以把路径填入输入框交给 AI。" }));
            var fill = button("填入输入框：" + name, function () { fillInto(host, uploaded); }, !canWrite());
            fill.setAttribute("data-write", "1"); host.appendChild(fill);
          }
          var picker = el("input", { type: "file", class: "p1-upload", "aria-label": "上传文件或图片", disabled: !canWrite(), "data-write": "1" });
          picker.addEventListener("change", function () {
            var file = picker.files && picker.files[0]; if (!file || !current() || !canWrite() || busyUpload || !directoryReady) return;
            if (!file.size || file.size > 8 * 1024 * 1024) { note(host, file.size ? "文件超过 8 MB，请在电脑端上传。" : "请选择有内容的文件", true); picker.value = ""; return; }
            busyUpload = true; var uploadHost = host, destination = directory;
            Array.prototype.forEach.call(host.querySelectorAll("button,input"), function (control) { control.disabled = true; });
            note(host, "正在上传“" + file.name + "”…");
            api.uploadFile(id, join(destination, file.name), file).then(function (result) {
              if (!current()) return; busyUpload = false;
              load(destination, (result && result.path) || join(destination, file.name));
            }).catch(function (err) {
              // 恢复按钮：写类看当前权限（上传期间可能已断网或被降为只读），根目录的「上级目录」保持禁用。
              if (current()) {
                failure(uploadHost, err);
                Array.prototype.forEach.call(host.querySelectorAll("button,input"), function (control) {
                  control.disabled = control.hasAttribute("data-write") ? !canWrite() : control.getAttribute("aria-label") === "上级目录" && directory === "/";
                });
                picker.value = "";
              }
            }).then(function () { busyUpload = false; });
          });
          host.appendChild(el("label", { class: "p1-upload-label", text: "上传文件或图片（最多 8 MB）" }, [picker]));
          host.appendChild(directoryTools(directory));
          var list = el("div", { class: "p1-file-list", role: "list", "aria-label": "远端文件列表" });
          (result.entries || []).forEach(function (entry) {
            var isDir = entry.isDir || entry.linkTargetIsDir, full = join(directory, entry.name);
            var trigger = button((entry.isSymlink ? "链接：" : isDir ? "目录：" : "文件：") + entry.name, function () { if (isDir) load(full); else fileActions(full, entry); });
            trigger.appendChild(el("small", { text: entry.isSymlink ? "符号链接" : isDir ? "目录" : Math.ceil(entry.size / 1024) + " KB" })); list.appendChild(trigger);
          });
          host.appendChild(list);
          if (!result.entries.length) note(host, "这个目录是空的");
          if (result.truncated) note(host, "条目较多，仅显示前 500 项，可输入更具体的目录。");
        }).catch(function (err) {
          if (!current() || request !== revision) return;
          // A failed destination must not leave an upload targeting the old directory.
          // 目录操作同理：不能对着旧目录新建、改名或删除。
          Array.prototype.forEach.call(host.querySelectorAll('.p1-file-list button,.p1-upload,.p1-dir-tools button,.p1-dir-tools input'), function (node) { node.disabled = node.classList.contains('p1-upload') || !!node.closest('.p1-dir-tools'); });
          failure(host, err);
          if (!host.isConnected) return;
          host.appendChild(button("重试读取目录", function () { load(path); }, false, "p1-retry"));
          if (lastSuccess) {
            host.appendChild(el("p", { class: "p1-retry note", text: "保留上次成功目录：" + lastSuccess }));
            host.appendChild(button("返回上次目录", function () { load(lastSuccess); }, false, "p1-retry"));
          }
          var list = host.querySelector('.p1-upload-label,.p1-file-list');
          Array.prototype.forEach.call(host.querySelectorAll('.p1-status,.p1-retry'), function (node) { host.insertBefore(node, list); });
        });
      }
      if (selectedFile) fileActions(selectedFile.path, selectedFile.entry);
      else load(directory);
    }
    document.addEventListener("keydown", function (event) { if (reading && event.key === "Escape" && !dialog) { event.preventDefault(); setReading(false); } });
    return { fullscreen: function () { finish(function () { setReading(true); }); }, menu: menu, newSession: newSession, close: close, reading: function () { return reading; }, reset: function () { close(); document.body.classList.remove("mobile-fit"); if (reading) setReading(false); }, clear: function () { close(); attempts = Object.create(null); if (reading) setReading(false); } };
  };
})(window);
