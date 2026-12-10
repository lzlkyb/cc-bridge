/* Low-frequency mobile tools. Their dialog stays outside the polled terminal DOM. */
(function (root) {
  "use strict";
  root.CCBP1 = function (env) {
    var state = env.state, el = env.el, api = env.api, dialog = null, body = null;
    // 字号上下限：上限 30px 是留给 100 列的 TUI 的——12px 时一行要滑一屏多，双指放大得够得着。
    var attempts = Object.create(null), reading = false, font = 12, openedAt = null;
    var FONT_MIN = 10, FONT_MAX = 30, FONT_DEFAULT = 12;
    try { var saved = Number(localStorage.getItem("ccBridge.mobileFontSize")); if (saved >= FONT_MIN && saved <= FONT_MAX) font = saved; } catch (e) { /* Private browsing keeps the default. */ }
    function applyFont() { document.documentElement.style.setProperty("--mobile-terminal-font", font + "px"); if (env.readerLayout) env.readerLayout(); }
    function persistFont() { try { localStorage.setItem("ccBridge.mobileFontSize", String(font)); } catch (e) { /* Keep the session preference in memory. */ } }
    applyFont();
    // 长行折行默认关：只记「开」，读不到当默认。渲染侧只认 body 上的 class（app.js `wrapLines`）。
    // 默认关是因为折行会把 TUI 的列对齐打散：表格列错位、长标识符被腰斩、画线行折成多行。
    // 要保真就得能原生横滑，所以默认走横向滚动，需要折行的人自己打开。
    var wrap = false;
    try { wrap = localStorage.getItem("ccBridge.mobileWrap") === "on"; } catch (e) { /* Private browsing keeps the default. */ }
    function applyWrap() { document.body.classList.toggle("mobile-wrap", wrap); if (env.readerLayout) env.readerLayout(); }
    function changeWrap(enabled) {
      wrap = !!enabled; applyWrap();
      try { localStorage.setItem("ccBridge.mobileWrap", wrap ? "on" : "off"); } catch (e) { /* This session only. */ }
      // 画线行是按折行状态在渲染时决定「原文 / 一条边」的，只切 class 不会重造已有行；
      // 重画一次，关掉折行后原文才能立刻回来（否则空壳 `.term-rule` 会一直留到下一帧）。
      if (env.readerRepaint) env.readerRepaint();
    }
    applyWrap();
    function canWrite() { return !!state.token && !state.offline && (state.device || {}).permission === "approve"; }
    function live(id, epoch, token) { return !!dialog && state.sessionId === id && state.sessionEpoch === epoch && state.token === token; }

    /* ── 行语言工厂 ──────────────────────────────────────────────────────
       一个面板里只允许四种行，全部走下面这几个 helper，不再手写 .p1-action：
         可点行      row(label, action, opts)          右侧 chevron
         开关行      row(label, action, {switch, pressed})
         静态行      row(label, null, {value})          右侧只写值/原因，无 chevron
         危险行      row(label, action, {danger})       文字/图标/chevron 全转 --bad
       opts 另支持 {icon, sub, disabled, off}。
       🔴 aria-label 必须与可见文字一致：mobileP1.test.ts 有 93 处按名找按钮，
       check-mobile-web.mjs 用 getByRole('button',{name}) 精确匹配，改名即红。
       两处例外是「可见文字里带变量」的行（新建：<连接名>、确认删除“X”）—— 它们本来就靠
       aria-label 承载完整语义。 */
    function rowLabel(text, sub) {
      var node = el("span", { class: "ss-row-label" });
      if (sub) { node.appendChild(el("b", { text: text })); node.appendChild(el("small", { text: sub })); }
      else node.textContent = text;
      return node;
    }
    function row(label, action, opts) {
      var options = opts || {};
      var node = el(action ? "button" : "div", {
        type: action ? "button" : null,
        class: "ss-row" + (options.danger ? " ss-danger" : "") + (action ? "" : " ss-static") + (options.off ? " ss-off" : ""),
        "aria-label": action ? label : null, disabled: action ? !!options.disabled : null, onClick: action || null
      }, [
        options.icon ? el("span", { class: "ss-ico" }, [env.icon(options.icon, 20)]) : null,
        rowLabel(label, options.sub),
        options.switch === true ? el("span", { class: "ss-switch", "aria-hidden": "true" }) : null,
        options.value ? el("span", { class: "ss-hint", text: options.value }) : null,
        action && options.switch !== true && !options.value ? el("span", { class: "ss-chev", "aria-hidden": "true" }) : null
      ]);
      if (options.switch === true) node.setAttribute("aria-pressed", options.pressed ? "true" : "false");
      return node;
    }
    function group(title, action) { return el("p", { class: "ss-gtitle" }, action ? [el("span", { text: title }), action] : [el("span", { text: title })]); }
    function card(children) { return el("section", { class: "ss-card" }, children); }
    function foot(text) { return el("p", { class: "ss-foot", text: text }); }
    /* 输入行：左侧图标 + 输入框 + 右侧**文字**动作。动作不做成方块按钮 —— 一行里再出现
       第二个软块就回到「到处都是能点的方块」的老样子。输入框保持 16px，否则 iOS 聚焦会放大整页。 */
    function field(icon, input, actionButton) {
      return el("div", { class: "ss-field" }, [icon ? el("span", { class: "ss-ico" }, [env.icon(icon, 20)]) : null, input, actionButton || null]);
    }
    function textAction(text, label, action, disabled) {
      return el("button", { type: action ? "button" : "submit", class: "ss-go", text: text, "aria-label": label || text, disabled: !!disabled, onClick: action || null });
    }
    /* 主/次/危险按钮，只用于表单提交与危险确认。三个形态各只有一种用途：
       实心 = 这条面板的正事；描边 = 退路；实心红 = 不可撤销。 */
    function actions(list, one) { return el("div", { class: "ss-actions" + (one ? " ss-one" : "") }, list); }
    function outlineButton(label, action, disabled) {
      return el("button", { type: "button", class: "ss-btn ss-outline", text: label, "aria-label": label, disabled: !!disabled, onClick: action });
    }
    function badButton(label, action, disabled) {
      return el("button", { type: "button", class: "ss-btn ss-bad", text: label, "aria-label": label, disabled: !!disabled, onClick: action });
    }
    function solidButton(label, action, disabled) {
      return el("button", { type: "button", class: "ss-btn ss-solid", text: label, "aria-label": label, disabled: !!disabled, onClick: action });
    }
    function toolsSummary(label) {
      return el("summary", {}, [
        el("span", { class: "ss-ico" }, [env.icon("edit", 20)]),
        el("span", { class: "ss-row-label", text: label }),
        el("span", { class: "ss-chev", "aria-hidden": "true" })
      ]);
    }

    function close() {
      if (!dialog) return;
      var old = dialog; dialog = null; body = null;
      if (old.open && old.close) old.close();
      old.remove();
      if (openedAt && openedAt.isConnected) openedAt.focus({ preventScroll: true });
      openedAt = null;
    }
    function dismiss() {
      function finishDismiss() { if (env.dismissOverlay) env.dismissOverlay(true); else close(); }
      if (env.dismissSheet) env.dismissSheet(dialog, finishDismiss); else finishDismiss();
    }
    function finish(action) {
      close();
      if (env.dismissOverlay) env.dismissOverlay(true, action); else action();
    }
    function open(title, reopen, extra, back) {
      close(); openedAt = document.activeElement;
      if (env.openOverlay) env.openOverlay(reopen);
      body = el("div", { class: "p1-body" });
      // 关闭入口画成 × 圆钮：与标题同级的文字链看起来像副标题。
      var closeControl = el("button", { type: "button", class: "p1-close", "aria-label": "关闭工具面板", onClick: dismiss }, [el("i", { text: "×", "aria-hidden": "true" })]);
      var backControl = back ? el("button", { type: "button", class: "p1-back", "aria-label": "返回目录", onClick: back }, [env.icon("chevronLeft", 18)]) : null;
      dialog = el("dialog", { class: "p1-dialog p1-sheet p1-rows" + (extra ? " " + extra : ""), "aria-labelledby": "p1-title", onCancel: function (event) { event.preventDefault(); dismiss(); } }, [
        el("button", { type: "button", class: "p1-grab", "aria-label": "展开底部面板", "aria-expanded": "false" }),
        el("header", { class: "p1-header" }, [backControl, el("h2", { id: "p1-title", text: title }), closeControl]), body
      ]);
      if (env.sheetInteractions) env.sheetInteractions(dialog, dismiss);
      document.body.appendChild(dialog);
      if (dialog.showModal) dialog.showModal(); else dialog.setAttribute("open", "");
      closeControl.focus({ preventScroll: true });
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
            host.appendChild(foot("先关闭面板查看会话列表或电脑终端，确认操作结果。仍需操作时再恢复；恢复不会撤销已经完成的操作。"));
            var reconcile = solidButton("已核对，恢复操作", function () {
              if (!canWrite()) return;
              reconcile.disabled = true;
              api.sessionAction(Object.assign({}, recovery, { reconcile: true })).then(function () {
                if (state.token !== token) return;
                delete attempts[signature];
                var oldPayload = Object.assign({}, recovery); delete oldPayload.operationId;
                delete attempts[JSON.stringify(oldPayload)];
                if (host.isConnected) { reconcile.remove(); note(host, "已恢复，可重新操作"); trigger.disabled = !canWrite(); }
              }).catch(function (error) { if (state.token === token) { failure(host, error); if (reconcile.isConnected) reconcile.disabled = !canWrite(); } });
            }, !canWrite());
            reconcile.classList.add("p1-reconcile");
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
        var query = el("input", { type: "search", placeholder: "搜索连接", "aria-label": "搜索已保存连接" });
        var list = el("div", { class: "p1-connection-list" });
        function render() {
          var rows = (result.connections || []).filter(function (item) { return [item.name, item.host, item.group].join(" ").toLowerCase().indexOf(query.value.toLowerCase()) >= 0; });
          list.replaceChildren();
          rows.forEach(function (item) {
            var label = "新建：" + (item.name || item.host);
            var trigger = row(label, function () {
              Array.prototype.forEach.call(list.querySelectorAll("button"), function (b) { b.disabled = true; });
              query.disabled = true;
              act({ action: "create", connectionId: item.id }, host, trigger).then(function () {
                if (host.isConnected) { query.disabled = false; render(); }
              });
            }, { icon: "monitor", sub: [item.group, item.host].filter(Boolean).join(" · "), disabled: !canWrite() });
            list.appendChild(trigger);
          });
          if (!rows.length) list.appendChild(foot(result.connections.length ? "没有匹配的连接" : "电脑尚未保存 SSH 连接，请先在电脑端添加。"));
        }
        query.addEventListener("input", render);
        host.appendChild(card([field("search", query)]));
        host.appendChild(group("已保存的连接"));
        host.appendChild(card([list]));
        host.appendChild(foot("点一行就在电脑上新建终端；想取消按返回或右上角。"));
        render();
      }).catch(function (err) { failure(host, err); });
    }

    function rename(session) {
      var host = open("重命名会话", function () { rename(env.currentSession()); });
      var input = el("input", { maxlength: 64, value: session.label, "aria-label": "会话名称" });
      var save = textAction("保存名称", "保存名称", function () {
        var label = input.value.trim();
        if (!label) { note(host, "请输入会话名称", true); return; }
        input.disabled = true;
        act({ action: "rename", sessionId: session.id, label: label }, host, save).then(function () { if (input.isConnected) input.disabled = false; });
      }, !canWrite());
      host.appendChild(group("新名称"));
      host.appendChild(card([field("edit", input, save)]));
      if (session.cwd) host.appendChild(card([row("当前连接", null, { icon: "terminal", sub: session.cwd, value: "只改显示名" })]));
      host.appendChild(foot("改的只是手机上显示的名字，电脑端的标签与进程不受影响。"));
      input.focus();
    }

    /* 危险确认：图标 + 标题 + 后果说明 + 底部双按钮（描边「保留会话」/ 实心红「确认关闭会话」）。
       原来两个按钮同尺寸同底色，只有一个字是红的，并排放在一起手指一滑就点错 ——
       危险操作和退路必须长得不一样，而且要把「后果」写出来。 */
    function confirmClose(session) {
      var host = open("关闭终端会话", function () { confirmClose(env.currentSession()); });
      var confirm = badButton("确认关闭会话", function () { act({ action: "close", sessionId: session.id }, host, confirm); }, !canWrite());
      host.appendChild(card([
        el("div", { class: "ss-verify" }, [
          el("div", { class: "ss-verify-head" }, [
            el("span", { class: "ss-sym" }, [env.icon("alert", 22)]),
            el("div", {}, [
              el("h3", { text: "关闭“" + session.label + "”？" }),
              el("p", { text: "电脑上对应的终端也会一起关闭，正在运行的程序会被中断，且不能撤销。" })
            ])
          ]),
          actions([outlineButton("保留会话", dismiss), confirm])
        ])
      ]));
      host.appendChild(foot("只是不想在手机上看到，可以按浏览器返回；会话仍留在电脑上。"));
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
          el("button", { type: "button", class: "p1-action", text: "退出全屏阅读", "aria-label": "退出全屏阅读", onClick: function () { setReading(false); } }),
          el("button", { type: "button", class: "p1-action", text: "阅读显示", "aria-label": "阅读显示", onClick: fontPanel })
        ]));
      }
      env.syncCompose(); env.measureCompose();
    }
    // persist=false 供双指缩放用：手势每动一下都改字号，但只在抬手时落一次盘。
    function changeFont(value, persist) {
      font = Math.max(FONT_MIN, Math.min(FONT_MAX, value)); applyFont();
      if (persist !== false) persistFont();
    }
    // 长行折行的预览样张：按 12px 下「正好两行」挑的长度，再长会在默认字号就硬切，看着像 bug。
    var PREVIEW_LINE = "> /desktop/src-tauri/mobile/web/app.css --diff --color=never ";
    // 长按连发：12 → 30 要按 18 次，手机上太累。按住 420ms 起每 80ms 走一步；
    // 长按期间抬手会再发一次 click，必须吞掉，否则一次长按最后会多跳一格。
    // 键盘激活（没有 pointerdown）照旧走 click，所以不会因为这条逻辑失灵。
    function hold(control, step) {
      var timer = 0, repeating = false, swallow = false;
      function tick() { repeating = true; step(); timer = setTimeout(tick, 80); }
      function stop() { if (timer) { clearTimeout(timer); timer = 0; } if (repeating) { repeating = false; swallow = true; } }
      control.addEventListener("pointerdown", function (event) {
        if (control.disabled || (event.pointerType === "mouse" && event.button)) return;
        swallow = false; timer = setTimeout(tick, 420);
      });
      ["pointerup", "pointercancel", "pointerleave"].forEach(function (name) { control.addEventListener(name, stop); });
      control.addEventListener("keydown", function () { swallow = false; });
      control.addEventListener("click", function () { if (swallow) { swallow = false; return; } step(); });
    }
    function fontPanel() {
      var host = open("阅读显示", fontPanel, "sheet-settings");
      var size = el("output", { text: font + " px", "aria-live": "polite" });
      var less = el("button", { type: "button", "aria-label": "减小字号", text: "−" });
      var more = el("button", { type: "button", "aria-label": "增大字号", text: "+" });
      function syncStepper() {
        size.textContent = font + " px";
        less.disabled = font <= FONT_MIN; more.disabled = font >= FONT_MAX;
      }
      function update(delta) { changeFont(delta === 0 ? FONT_DEFAULT : font + delta); syncStepper(); }
      hold(less, function () { if (font > FONT_MIN) update(-1); });
      hold(more, function () { if (font < FONT_MAX) update(1); });
      syncStepper();
      // 折行开关的状态文案放进 .sr-only 视觉隐藏层：textContent 仍是「长行折行：开/关」，
      // mobileP1.test.ts 的精确比对照旧成立，读屏靠 aria-pressed 念状态。
      var wrapLabel = el("span", { class: "ss-row-label", text: "长行折行" });
      var wrapState = el("span", { class: "sr-only", text: "：关" });
      wrapLabel.appendChild(wrapState);
      var wrapButton = el("button", { type: "button", class: "ss-row", "aria-label": "长行折行", onClick: function () { changeWrap(!wrap); syncWrap(); } }, [
        wrapLabel, el("span", { class: "ss-switch", "aria-hidden": "true" })
      ]);
      // 「适合宽度」在折行开启时没有意义（本来就不横滑）。以前只靠 opacity:.55 置灰，
      // 在近乎白的底上完全看不出来 → 右侧直接写原因，但仍保留真的 disabled 属性（测试按它判）。
      // aria-label 跟着可见文字走（「适合宽度」↔「恢复可读字号」），否则读屏念的与屏幕上的不一致。
      var fitting = document.body.classList.contains("mobile-fit");
      var fitText = fitting ? "恢复可读字号" : "适合宽度";
      var fitLabel = el("span", { class: "ss-row-label", text: fitText });
      var fitHint = el("span", { class: "ss-hint" });
      var fitChev = el("span", { class: "ss-chev" });
      var fit = el("button", { type: "button", class: "ss-row", "aria-label": fitText, onClick: function () {
        fitting = document.body.classList.toggle("mobile-fit");
        fitText = fitting ? "恢复可读字号" : "适合宽度";
        fitLabel.textContent = fitText; fit.setAttribute("aria-label", fitText);
        if (env.readerLayout) env.readerLayout();
      } }, [fitLabel, fitHint, fitChev]);
      function syncFit() {
        fit.disabled = wrap; fit.classList.toggle("ss-off", wrap);
        // 禁用时右侧换成原因小字，箭头收起来（箭头＝「点了会跳走」，禁用时不能这么暗示）。
        fitHint.textContent = wrap ? "折行时不需要" : "";
        fitChev.hidden = wrap;
      }
      function syncWrap() {
        wrapState.textContent = wrap ? "：开" : "：关";
        wrapButton.setAttribute("aria-pressed", wrap ? "true" : "false");
        // 预览文本的换行方式跟着开关走（不折行时就是真实的「右侧被截掉」）。
        if (host.parentNode) host.parentNode.setAttribute("data-wrap", wrap ? "on" : "off");
        syncFit();
      }
      host.appendChild(el("div", { class: "ss-preview", "aria-hidden": "true" }, [
        el("p", { class: "ss-preview-text", text: PREVIEW_LINE }),
        el("div", { class: "ss-preview-meta" }, [el("span", { text: "预览（按当前字号）" }), el("span", { text: "不改变电脑终端" })])
      ]));
      host.appendChild(group("显示"));
      host.appendChild(card([
        el("div", { class: "ss-row" }, [el("span", { class: "ss-row-label", text: "字号" }), el("span", { class: "ss-stepper" }, [less, size, more])]),
        row("恢复默认字号", function () { update(0); })
      ]));
      host.appendChild(group("排版"));
      host.appendChild(card([wrapButton, fit]));
      syncWrap();
      host.appendChild(foot("默认整屏左右滑动，正文也不折行；在终端画面上双指捏合可放大字号。打开长行折行后按屏幕宽度折行、不再横滑。"));
      host.appendChild(foot("仅调整手机阅读显示，不改变电脑终端行列。"));
    }

    function remoteScrollPanel() {
      var target = open("远端翻页", remoteScrollPanel);
      target.appendChild(group("发给电脑的滚轮"));
      target.appendChild(card([
        row("向远端画面上翻", function () { env.remoteScroll(-1); }, { icon: "arrowUp", sub: "等价于在画面上向下滑", disabled: !canWrite() }),
        row("向远端画面下翻", function () { env.remoteScroll(1); }, { icon: "arrowDown", sub: "等价于在画面上向上滑", disabled: !canWrite() })
      ]));
      target.appendChild(group("说明"));
      target.appendChild(card([row("读取更早画面后", null, { icon: "scroll", sub: "滑动改为在本机翻看，不再发给电脑", value: "自动切换" })]));
      target.appendChild(foot("按钮和画面上的上下滑动都会发送电脑滚轮；只有读到更早的画面时才轮到本机滚动。"));
    }

    function menu(event) {
      if (event && event.currentTarget) event.currentTarget.focus({ preventScroll: true });
      var session = env.currentSession(); if (!session) return;
      var host = open("会话工具", menu, "p1-menu"), writable = canWrite();
      var current = card([]);
      function add(node) { current.appendChild(node); return node; }
      var touch = env.touchStatus ? env.touchStatus() : null;
      add(row("查看文件", files, { icon: "folder", disabled: !session.connected || state.offline }));
      if (env.openKeys) add(row("特殊按键", function () { close(); env.openKeys(); }, { icon: "keyboard" }));
      add(row("阅读显示", fontPanel, { icon: "type" }));
      add(row("全屏阅读", function () { finish(function () { setReading(true); }); }, { icon: "expand" }));
      if (touch) {
        var touchControl = add(row(touch.on ? "关闭触控点按" : "触控点按", function () { finish(env.toggleTouch); },
          { icon: "hand", switch: true, pressed: touch.on, disabled: !touch.on && !!touch.reason && !touch.transient }));
        if (touch.reason) touchControl.title = touch.reason;
      }
      if (env.remoteScroll) add(row("远端翻页", remoteScrollPanel, { icon: "scroll" }));
      if (env.notifications) add(row("任务提醒", function () { finish(env.notifications); }, { icon: "bell" }));
      host.appendChild(group("当前会话"));
      host.appendChild(current);
      // 「触控点按」不可点时把原因写出来，不让它变成一条没有解释的灰行。
      if (touch && touch.reason) host.appendChild(foot(touch.reason));

      var manage = card([]);
      manage.appendChild(row("重命名会话", function () { rename(session); }, { icon: "edit", disabled: !writable }));
      if (!session.connected) {
        var reconnect = row("重新连接会话", function () { act({ action: "reconnect", sessionId: session.id }, host, reconnect); }, { icon: "refresh", disabled: !writable });
        manage.appendChild(reconnect);
      }
      manage.appendChild(row("关闭会话", function () { confirmClose(session); }, { icon: "close", danger: true, disabled: !writable }));
      host.appendChild(group("会话管理"));
      host.appendChild(manage);
    }

    function join(dir, name) { return (dir === "/" ? "" : dir.replace(/\/$/, "")) + "/" + name; }

    function files(initialPath, selectedFile, resume) {
      var session = env.currentSession(); if (!session || !session.connected) return;
      var directory = typeof initialPath === "string" ? initialPath : session.cwd || "";
      var position = resume;
      var id = session.id, epoch = state.sessionEpoch, token = state.token;
      var host = open("会话文件", function () { files(directory, null, position); }, resume && resume.expanded ? "sheet-expanded" : "");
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
        var input = el("input", { value: name, "aria-label": "新名字", autocapitalize: "off", spellcheck: "false", "data-write": "1" });
        var submit = textAction("确认改名", "确认改名", null, !canWrite());
        var form = el("form", { class: "p1-directory-form", onSubmit: function (event) {
          event.preventDefault();
          var next = input.value.trim();
          if (next === name) return;
          if (badName(next)) { note(where, "请输入新的名字，不能含 / 或 \\", true); return; }
          submit.disabled = true; note(where, "正在改名…");
          api.renameEntry(id, path, next).then(function (result) { if (current()) after(result.path); })
            .catch(function (err) { if (current()) failure(where, err); })
            .then(function () { if (submit.isConnected) submit.disabled = !canWrite(); });
        } }, [field("edit", input, submit)]);
        submit.setAttribute("data-write", "1");
        return form;
      }
      // 删除要点两次：手机上误触太容易，而远端删除撤不回来。目录只删空的。
      function deleteControls(where, path, label, isDir, after) {
        var confirmRow = el("div", { class: "p1-confirm", hidden: true });
        var ask = badButton(isDir ? "删除此目录" : "删除文件", function () {
          ask.hidden = true; confirmRow.hidden = false;
          note(where, isDir ? "只能删除空目录，删除后不能恢复。" : "删除后不能恢复。", true);
        }, !canWrite());
        var yes = badButton("确认删除“" + label + "”", function () {
          yes.disabled = true; note(where, "正在删除…");
          api.deleteEntry(id, path).then(function () { if (current()) after(); })
            .catch(function (err) { if (current()) { failure(where, err); if (yes.isConnected) yes.disabled = !canWrite(); } });
        }, !canWrite());
        ask.setAttribute("data-write", "1"); yes.setAttribute("data-write", "1");
        var no = outlineButton("取消删除", function () {
          confirmRow.hidden = true; ask.hidden = false;
          var status = where.querySelector(".p1-status"); if (status) status.remove();
        });
        confirmRow.appendChild(no); confirmRow.appendChild(yes);
        return [actions([ask], true), confirmRow];
      }
      function parentOf(path) { return path.replace(/\/+$/, "").split("/").slice(0, -1).join("/") || "/"; }

      function fileActions(path, entry) {
        var target = open("文件操作", function () { files(directory, { path: path, entry: entry }, position); }, null, function () {
          if (env.dismissOverlay) env.dismissOverlay(false);
          else files(directory, null, position);
        }), name = entry.name; host = target; revision++;
        target.appendChild(card([row(name, null, { icon: entry.isSymlink ? "alert" : "file", sub: path, value: Math.ceil(entry.size / 1024) + " KB" })]));
        if (entry.isSymlink) {
          target.appendChild(group("符号链接"));
          target.appendChild(card([row("目标类型尚未确认", null, { icon: "alert", value: "可按目录打开" })]));
          target.appendChild(card([row("按目录打开", function () { files(path); }, { icon: "folder" })]));
        }
        target.appendChild(group("可以直接做的"));
        var quick = card([]);
        var preview = el("pre", { class: "p1-preview", tabindex: 0, "aria-label": "文本文件预览", hidden: true });
        var previewButton = row("预览文本", function () {
          previewButton.disabled = true; note(target, "正在读取文本…"); var readRevision = ++revision;
          api.previewFile(id, path).then(function (result) {
            if (!current() || readRevision !== revision) return;
            preview.textContent = result.text; preview.hidden = false;
            note(target, result.truncated ? "仅预览前 128 KB，下载可查看完整文件。" : "文本预览");
          }).catch(function (err) { if (current() && readRevision === revision) failure(target, err); })
            .then(function () { if (previewButton.isConnected) previewButton.disabled = false; });
        }, { icon: "type" });
        var download = row("下载文件", function () {
          download.disabled = true; note(target, "正在准备下载…");
          api.downloadFile(id, path).then(function (blob) {
            if (!current()) return;
            var url = URL.createObjectURL(blob), link = el("a", { href: url, download: name });
            document.body.appendChild(link); link.click(); link.remove();
            setTimeout(function () { URL.revokeObjectURL(url); }, 60000); note(target, "已交给浏览器下载");
          }).catch(function (err) { if (current()) failure(target, err); }).then(function () { if (download.isConnected) download.disabled = false; });
        }, { icon: "arrowDown", disabled: entry.size > 8 * 1024 * 1024 });
        quick.appendChild(row("填入输入框", function () { fillInto(target, path); }, { icon: "terminal", sub: "把安全的引用路径写进草稿", disabled: !canWrite() }));
        quick.appendChild(row("复制文件路径", function (event) { env.copy(path, event.currentTarget); }, { icon: "copy" }));
        quick.appendChild(previewButton);
        quick.appendChild(download);
        target.appendChild(quick);
        target.appendChild(preview);
        // 改名与删除收在折叠区里：低频，而且不该和「填入」「下载」挤在一起被误点。
        var tools = el("details", { class: "ss-tools" }, [toolsSummary("改名或删除")]);
        // 成功后沿返回路由回到目录（重新读取），不再压一层：否则按返回会回到已删或已改名的文件。
        // 期间用户若已离开这个面板，就不再动导航。
        function backToDirectory() {
          if (host !== target) return;
          if (env.dismissOverlay) env.dismissOverlay(false); else files(directory);
        }
        tools.appendChild(el("div", { class: "ss-inner" }, [renameForm(target, path, name, backToDirectory)]
          .concat(deleteControls(target, path, name, false, backToDirectory))));
        target.appendChild(tools);
        if (entry.size > 8 * 1024 * 1024) note(target, "文件超过 8 MB，请在电脑端下载。");
      }

      // 当前目录的操作：新建子目录；非根目录还能改名、删除（仅空目录）。折叠起来不占列表的位置。
      function directoryTools(path) {
        var tools = el("details", { class: "ss-tools" }, [toolsSummary("目录操作")]);
        // 异步回调返回时，用户可能已点开某个文件（host 换成了文件操作面板）：那时不再刷新目录。
        var panel = host;
        function stillHere() { return current() && host === panel; }
        var input = el("input", { "aria-label": "新文件夹名字", placeholder: "新文件夹名字", autocapitalize: "off", spellcheck: "false", disabled: !canWrite(), "data-write": "1" });
        var create = textAction("新建", "新建文件夹", null, !canWrite());
        create.setAttribute("data-write", "1");
        var inner = el("div", { class: "ss-inner" }, [
          el("form", { class: "p1-directory-form", onSubmit: function (event) {
            event.preventDefault();
            var name = input.value.trim();
            if (badName(name)) { note(host, "请输入文件夹名字，不能含 / 或 \\", true); return; }
            create.disabled = true; note(host, "正在新建文件夹…");
            api.makeDir(id, join(path, name)).then(function () { if (stillHere()) load(path); })
              .catch(function (err) { if (stillHere()) failure(host, err); })
              .then(function () { if (create.isConnected) create.disabled = !canWrite(); });
          } }, [field("folder", input, create)])
        ]);
        if (path !== "/") {
          var label = path.replace(/\/+$/, "").split("/").pop();
          inner.appendChild(renameForm(host, path, label, function (renamed) { if (stillHere()) load(renamed); }));
          deleteControls(host, path, label, true, function () { if (stillHere()) load(parentOf(path)); }).forEach(function (node) { inner.appendChild(node); });
        }
        tools.appendChild(inner);
        return tools;
      }

      /* 顶部导航：一行路径（右侧「前往」）+ 一行三个动作（上传 / 上级目录 / 目录操作）。
         原来是「路径输入 + 前往 + 上级目录 + 上传 + 目录操作」各占一整行，吃掉屏幕一半，
         列表得往下滚才能看到第一个文件。 */
      function directoryNavigation(path) {
        var route = el("input", { value: path, "aria-label": "远端目录", autocapitalize: "off", spellcheck: "false" });
        var parent = el("button", { type: "button", class: "ss-btn ss-outline p1-parent", text: "上级目录", "aria-label": "上级目录", disabled: path === "/", onClick: function () { load(parentOf(route.value)); } });
        var picker = el("input", { type: "file", class: "p1-upload", "aria-label": "上传文件或图片", disabled: !canWrite(), "data-write": "1" });
        picker.addEventListener("change", function () { onPick(picker); });
        var uploadLabel = el("label", { class: "p1-upload-label", text: "上传文件或图片" }, [picker]);
        host.appendChild(el("form", { class: "p1-directory-form", onSubmit: function (event) { event.preventDefault(); load(route.value); } }, [
          card([field("folder", route, textAction("前往", "前往目录"))])
        ]));
        host.appendChild(el("div", { class: "p1-file-tools" }, [uploadLabel, parent]));
      }
      function onPick(picker) {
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
      }

      /* 批量禁用会写数据的控件（列表行、上传、折叠区里的改名/删除）。
         右上角 ×、上级目录、路径输入框不在此列：读目录期间用户仍要能退、能改路径。
         失败分支也走这一套（不恢复成可用）：目标目录本来就没读成功。 */
      function setBusy(target, busy) {
        Array.prototype.forEach.call(target.querySelectorAll('.p1-file-list button,.p1-upload,.ss-tools button,.ss-tools input'), function (node) { node.disabled = busy; });
        var label = target.querySelector('.p1-upload-label'); if (label) label.classList.toggle("is-off", busy);
      }

      // `uploaded`：刚上传完的文件路径。目录刷新后在顶部给一个「填入输入框」，不用再在列表里找它。
      function load(path, uploaded) {
        if (!current() || busyUpload) return;
        var request = ++revision;
        directoryReady = false;
        if (!host.querySelector(".p1-directory-form")) { host.replaceChildren(); directoryNavigation(path); }
        host.querySelector('[aria-label="远端目录"]').value = path;
        // 「上级目录」不参与批量禁用：目录读取失败时它就是唯一的退路，而且根目录那一条
        // 由它自己的 disabled 判定负责（path === "/"）。切换途中的重复点按由 revision 挡住。
        var parentButton = host.querySelector('[aria-label="上级目录"]'); if (parentButton) parentButton.disabled = path === "/";
        setBusy(host, true);
        Array.prototype.forEach.call(host.querySelectorAll(".p1-retry"), function (node) { node.remove(); });
        note(host, "正在读取目录…");
        api.files(id, path).then(function (result) {
          if (!current() || request !== revision) return;
          directoryReady = true;
          directory = result.path; lastSuccess = directory; host.replaceChildren(); directoryNavigation(directory);
          if (uploaded) {
            var name = uploaded.split("/").pop();
            host.appendChild(el("p", { class: "note", role: "status", text: "已上传“" + name + "”，可以把路径填入输入框交给 AI。" }));
            var fill = row("填入输入框：" + name, function () { fillInto(host, uploaded); }, { icon: "terminal", disabled: !canWrite() });
            fill.setAttribute("data-write", "1"); host.appendChild(card([fill]));
          }
          // 与设计稿一致：先「工具」（目录操作折叠区），再「当前目录」（列表）。
          // 折叠区收起来只有 48px，不会把列表挤到屏幕外；不收起时它自己展开成卡片内的几行。
          host.appendChild(group("工具"));
          host.appendChild(directoryTools(directory));
          // 列表也包一层卡片：行语言里「行」的定义就是卡片里的行，裸写在 sheet 背景上
          // 会与上面的卡片断裂成两块风格（截图里一眼能看出列表是「浮」着的）。
          // 🔴 `.p1-file-list` 是脚本选择器（算滚动位置、等条目出来），类名不能去掉。
          host.appendChild(group("当前目录"));
          var list = el("div", { class: "p1-file-list ss-card", role: "list", "aria-label": "远端文件列表" });
          var restoreHere = resume && resume.path === directory, previousRow;
          (result.entries || []).forEach(function (entry) {
            var isDir = entry.isDir || entry.linkTargetIsDir, full = join(directory, entry.name);
            var item = row((entry.isSymlink ? "链接：" : isDir ? "目录：" : "文件：") + entry.name, function () {
              if (isDir) { position = null; load(full); return; }
              // 地址和位置只属于当前目录的历史条目，切换会话时不会串用。
              position = { path: directory, top: host.scrollTop, entry: entry.name, expanded: host.parentNode.classList.contains("sheet-expanded") };
              fileActions(full, entry);
            }, { icon: entry.isSymlink ? "alert" : isDir ? "folder" : "file", sub: entry.isSymlink ? "符号链接" : isDir ? "目录" : Math.ceil(entry.size / 1024) + " KB" });
            list.appendChild(item);
            if (restoreHere && entry.name === resume.entry) previousRow = item;
          });
          if (result.entries.length) host.appendChild(list);
          if (!result.entries.length) note(host, "这个目录是空的");
          if (result.truncated) note(host, "条目较多，仅显示前 500 项，可输入更具体的目录。");
          if (restoreHere) {
            host.scrollTop = resume.top;
            if (previousRow) previousRow.focus({ preventScroll: true });
          }
          resume = null;
        }).catch(function (err) {
          if (!current() || request !== revision) return;
          // A failed destination must not leave an upload targeting the old directory.
          // 目录操作同理：不能对着旧目录新建、改名或删除。
          setBusy(host, true);
          failure(host, err);
          if (!host.isConnected) return;
          var retry = row("重试读取目录", function () { load(path); }, { icon: "refresh" });
          // 恢复控件必须跟状态条一起挪到列表上方：留在 `replaceChildren` 之后的默认位置时，
          // 它们会排到 20 条文件之后（实测 y=1732，视口只有 337px），用户根本找不到退路。
          var recovery = card([retry]);
          recovery.classList.add("p1-retry");
          if (lastSuccess) {
            recovery.appendChild(row("返回上次目录", function () { load(lastSuccess); }, { icon: "refresh", sub: lastSuccess }));
          }
          host.appendChild(recovery);
          // 只认 host 的直接子节点当锚点：`.p1-upload-label` 现在在 `.p1-file-tools` 里面，
          // 拿它当 insertBefore 的参照会抛 NotFoundError（状态条反而没插进去）。
          var list = host.querySelector('.p1-file-tools,.p1-file-list');
          Array.prototype.forEach.call(host.querySelectorAll('.p1-status,.p1-retry'), function (node) { host.insertBefore(node, list); });
        });
      }
      if (selectedFile) fileActions(selectedFile.path, selectedFile.entry);
      else load(directory);
    }

    document.addEventListener("keydown", function (event) { if (reading && event.key === "Escape" && !dialog) { event.preventDefault(); setReading(false); } });
    return { fullscreen: function () { finish(function () { setReading(true); }); }, menu: menu, newSession: newSession, close: close, reading: function () { return reading; },
      // 双指缩放的通道：手势期间 setFont 只改字号不落盘，抬手时 commitFont 写一次 localStorage。
      fontSize: function () { return font; }, setFont: function (value) { changeFont(value, false); }, commitFont: persistFont,
      reset: function () { close(); document.body.classList.remove("mobile-fit"); if (reading) setReading(false); }, clear: function () { close(); attempts = Object.create(null); if (reading) setReading(false); } };
  };
})(window);
