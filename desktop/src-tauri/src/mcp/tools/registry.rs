//! Tool registry: the single source of truth for MCP tool routing + input schema.
//!
//! Replaces the hand-written `match` in `http.rs::dispatch_tool` and the hand-written
//! `json!` blocks in `http.rs::get_tool_definitions` (折中半程重构, see
//! `proposals/handwritten_dispatch_refactor_rfc.md`). Each tool self-describes via
//! `#[derive(ToolSchema)]` on its `XxxArgs` (schema auto-derived) plus one
//! `register_tool!` line here (name + description + write-flag). Adding a tool = write the
//! handler + one `register_tool!` line — no duplicated `match` arm or `json!` block.
//!
//! SECURITY: this module only routes. All gates (Bearer, rate-limit, read-only `WRITE_TOOLS`,
//! path whitelist) live OUTSIDE the registry — see `http.rs` and each handler. No gate is
//! weakened here.

use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, OnceLock};

use serde_json::Value;

use crate::config::DesktopLevel;
use crate::state::AppState;

/// Boxed future alias used by tool runners.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Dispatch entry signature (identical to the old `dispatch_tool`, so `batch`'s internal
/// call is unaffected). Higher-ranked over the state reference lifetime.
pub type ToolRunner = for<'a> fn(Value, &'a Arc<AppState>) -> BoxFuture<'a, Result<Value, String>>;

/// A registered MCP tool: how to dispatch it + what schema to advertise.
pub struct ToolSpec {
    pub name: &'static str,
    pub desc: &'static str,
    /// Declared write-flag. This is the single source of truth for the read-only-mode gate:
    /// `http.rs::dispatch_tool` derives its write-tool set from `all_tools()` at runtime
    /// (cached via `OnceLock`), so adding a write tool here automatically enforces
    /// read-only mode — there is no parallel `WRITE_TOOLS` constant to keep in sync.
    pub is_write: bool,
    pub schema: Value,
    /// Dispatch entry. Signature is intentionally identical to the old `dispatch_tool`
    /// so `batch` (which calls `dispatch_tool` internally) is unaffected.
    pub run: ToolRunner,
}

/// Register one tool. Expands to a `ToolSpec` whose runner deserializes `args` into the
/// tool's `XxxArgs` and calls its `handle`. Schema comes from the derived `ToolSchema`.
macro_rules! register_tool {
    ($module:ident, $args:ident, $desc:expr, $is_write:expr $(,)?) => {{
        fn __run(
            args: ::serde_json::Value,
            state: &::std::sync::Arc<crate::state::AppState>,
        ) -> BoxFuture<'_, ::std::result::Result<::serde_json::Value, String>> {
            Box::pin(async move {
                let parsed: crate::mcp::tools::$module::$args =
                    ::serde_json::from_value(args).map_err(|e| e.to_string())?;
                crate::mcp::tools::$module::handle(parsed, state).await
            })
        }
        ToolSpec {
            name: stringify!($module),
            desc: $desc,
            is_write: $is_write,
            schema: crate::mcp::tools::$module::$args::schema(),
            run: __run,
        }
    }};
}

/// stop_command / push_notification 的描述里带平台专属措词。这两段是**发给远程 AI 的**，
/// 说错会让模型对本机能力形成错误认知（同 `http.rs::run_command_description`，
/// 那里已经按平台分了支），所以这里按平台给两份。
///
/// 顺手修正了一个 Windows 侧的陈年错误：描述里写的 `taskkill /T` 并不是实际实现。
/// stop_command 走的是 `child.start_kill()`——Windows 上是 TerminateJobObject，
/// Unix 上是向整个进程组发信号（见 stop_command.rs 与 Cargo.toml 的分平台 feature）。
#[cfg(windows)]
const STOP_COMMAND_DESC: &str = r#"Forcefully terminate a background command's entire process tree (TerminateJobObject on the command's job object, so grandchildren die too) and remove it from the registry."#;
#[cfg(not(windows))]
const STOP_COMMAND_DESC: &str = r#"Forcefully terminate a background command's entire process tree (SIGKILL to the command's whole POSIX process group, so grandchildren die too) and remove it from the registry."#;

// 必须跟着 notifications feature 一起门控：该 feature 关闭时（CI 跑
// --no-default-features）push_notification 工具不注册，常量也就没人用，会报 dead_code。
#[cfg(all(windows, feature = "notifications"))]
const PUSH_NOTIFICATION_DESC: &str = r#"Push a desktop notification to the user. You MUST call this after finishing a LONG task (roughly over a minute: builds, full test runs, batch jobs, long analyses) — the user has likely left the chat, so proactively tell them the outcome. Skip it for short tasks (quick answers, a read or edit or two): every call costs a full extra round trip. The notification appears as a Windows toast. Both title and body are optional — defaults to "CC Bridge" and empty body respectively."#;
#[cfg(all(not(windows), feature = "notifications"))]
const PUSH_NOTIFICATION_DESC: &str = r#"Push a desktop notification to the user. You MUST call this after finishing a LONG task (roughly over a minute: builds, full test runs, batch jobs, long analyses) — the user has likely left the chat, so proactively tell them the outcome. Skip it for short tasks (quick answers, a read or edit or two): every call costs a full extra round trip. The notification appears in the native OS notification centre (macOS Notification Center). If the result says pushed:false with a reason, the notification could NOT be delivered — tell the user the outcome in your reply instead. Both title and body are optional — defaults to "CC Bridge" and empty body respectively."#;

/// 下发给 `tools/list` 的只读工具清单（`annotations.readOnlyHint`）。
///
/// 依据（Claude Code 文档「MCP output limits and warnings」）：标了 `readOnlyHint` 的工具
/// 客户端可以与其他只读调用**并行**执行，远程链路下能省掉串行往返。
///
/// 🔴 **不能用 `ToolSpec.is_write` 反推**：`is_write` 是**只读模式门禁**的真源，语义是
/// 「会不会写盘，要不要在只读模式下拦住」——`stop_command` / `get_command_output` /
/// `wait_command` 都注册为 `false`（只读模式当然不该拦读取和停止），但直接映射会把
/// 「杀整个进程树」也标成只读工具。所以要显式列名单。
///
/// `wait_command` 只读但会**阻塞等待**，标成只读后客户端可能同时发出互相等待的调用，
/// 暂不下发，等上线实测（方案 §3.8）。
pub const READ_ONLY_TOOLS: &[&str] = &[
    "read_files",
    "list_directory",
    "search_files",
    "analyze_file",
    "list_allowed_roots",
    "view_image",
    "get_command_output",
    "mcp_list_servers",
    "change_sets",
    "tabs_context",
    "read_page",
    "get_page_text",
    "find",
    "read_console_messages",
    "read_network_requests",
    "list_apps",
    "request_access",
    "list_granted_applications",
    "app_screenshot",
    "app_snapshot",
    "screenshot",
];

/// 浏览器工具。「浏览器工具」开关关闭时不列进 tools/list，不占模型上下文；
/// 各工具内部仍会再查一次开关（batch 能绕过工具清单直接调）。
/// 某个工具是否列进 tools/list。`get_tool_definitions` 与「清单对齐注册表」的测试共用这一份条件。
pub fn listed(name: &str, journal: bool, browser: bool, desktop: DesktopLevel) -> bool {
    (journal || name != "change_sets")
        && (browser || !BROWSER_TOOLS.contains(&name))
        && (desktop >= DesktopLevel::View || !DESKTOP_TOOLS.contains(&name))
        && (desktop == DesktopLevel::Control || !DESKTOP_ACT_TOOLS.contains(&name))
        && (browser || desktop == DesktopLevel::Control || name != "saved_flow")
}

/// 电脑操作的动手工具，只在「可以操作」档列出；工具内部仍再查一次档位。
pub const DESKTOP_ACT_TOOLS: &[&str] = &[
    "app_click",
    "app_type",
    "app_fill_form",
    "app_batch",
    "app_key",
    "open_application",
    "computer_batch",
    "clipboard_read",
    "clipboard_write",
];

/// 电脑操作工具，「允许 AI 查看电脑上的应用」关闭时不列，做法同浏览器工具。
pub const DESKTOP_TOOLS: &[&str] = &[
    "list_apps",
    "request_access",
    "list_granted_applications",
    "app_screenshot",
    "app_snapshot",
    "screenshot",
    "wait_until",
];

pub const BROWSER_TOOLS: &[&str] = &[
    "tabs_context",
    "tabs_create",
    "tabs_close",
    "preview_start",
    "navigate",
    "read_page",
    "get_page_text",
    "find",
    "computer",
    "form_input",
    "javascript_tool",
    "read_console_messages",
    "read_network_requests",
    "gif_creator",
];

/// 重复执行结果不变的写工具（`annotations.idempotentHint`）。客户端连接中断时可自动重试一次。
///
/// 只放真正幂等的：`create_directory` 重复建同一目录恒成功。`edit_files`（第二次匹配不到
/// `oldString`）、`run_command`（重复执行就是执行两次）、`move_files`（第二次源已不存在）
/// 都不能标。
pub const IDEMPOTENT_TOOLS: &[&str] = &["create_directory"];

/// 某个工具该下发的 `annotations`；两者都没命中时返回 `None`，整个字段不下发
/// （保持与改动前逐字节相同的 tools/list 条目，避免凭空多出空对象）。
pub fn annotations_for(name: &str) -> Option<Value> {
    let mut map = serde_json::Map::new();
    if READ_ONLY_TOOLS.contains(&name) {
        map.insert("readOnlyHint".into(), Value::Bool(true));
    }
    if IDEMPOTENT_TOOLS.contains(&name) {
        map.insert("idempotentHint".into(), Value::Bool(true));
    }
    if map.is_empty() {
        None
    } else {
        Some(Value::Object(map))
    }
}

/// All registered tools. The ONLY place that lists tools — one line per tool.
///
/// ## 🔴 为什么是 `&'static [ToolSpec]` 而不是每次新建 `Vec`
///
/// `schema` 由 `XxxArgs::schema()` **运行时**构建（`macros/src/lib.rs`，每次新建 `Map` 并逐字段
/// insert），30+ 个工具全量重建实测 **491µs（release）/ 2134µs（debug）**。而这是每条
/// `tools/call`、每条 `tools/list`、以及 `batch` 的**每个子操作**都会走的热路径
/// （`http.rs:1130/1288`、`batch.rs:71/184`）——1000 QPS 下约半个 CPU 核纯烧在
/// 「反复生成同一份常量数据」上。同一文件里 `WRITE_SET` 早已用 `OnceLock` 缓存，
/// 这里只是把同一个模式套到列表本身。
///
/// ## 🔴 缓存的合法前提（改动前必读）
///
/// `ToolSpec` 的全部字段都是 `&'static str` / `bool` / `Value` / fn 指针，**没有生命周期
/// 参数，也没有 `Rc`/`RefCell`**，所以 `Vec<ToolSpec>` 放 `OnceLock` 合法且 `Sync`。
///
/// 更要紧的是**语义**前提：这份 schema 必须与「谁在调用」无关。
/// - `run_command` 的描述是**在 `get_tool_definitions` 里按 `shell_type` 替换**的
///   （`http.rs:1288` 那段 `Cow`），不在 `schema` 里 ⇒ 不会串味；
/// - `change_sets` 是按请求过滤掉的（同处 `.filter(|t| journal || ...)`），也是**读侧过滤**。
///
/// 因此：**任何「按会话/配置定制 schema」的新需求，必须继续做成读侧覆盖，不许往
/// `register_tool!` 的 schema 里塞运行时状态**，否则这个缓存会把第一个调用者的配置
/// 固化成所有人的默认值。守卫测试见本文件 `all_tools_is_cached_not_rebuilt`。
pub fn all_tools() -> &'static [ToolSpec] {
    static TOOLS: OnceLock<Vec<ToolSpec>> = OnceLock::new();
    TOOLS.get_or_init(build_tools).as_slice()
}

/// The actual list. Called exactly once per process via [`all_tools`]'s `OnceLock`.
fn build_tools() -> Vec<ToolSpec> {
    vec![
        register_tool!(
            list_allowed_roots,
            ListAllowedRootsArgs,
            r#"List the server's access whitelist (allowed root directories, allowed file extensions, max file size). If an allowed root has a top-level project rules file (AGENTS.md or CLAUDE.md), its content is inlined under projectInstructions — each entry carries a `file` field naming the source (or a path pointer if it exceeds the size cap). Call this FIRST to discover accessible directories and pick up project rules before attempting any file operation."#,
            false
        ),
        register_tool!(
            list_directory,
            ListDirectoryArgs,
            r#"List directory contents with optional recursion and depth limit"#,
            false
        ),
        register_tool!(
            read_files,
            ReadFilesArgs,
            r#"Read one or more files, optionally by line range (1-based, inclusive). Returns UTF-8 text plus the detected encoding and newline style. Encoding auto-detection (GBK/GB18030 heuristic) is a server-side toggle, OFF by default (reads as UTF-8); pass `encoding` (e.g. "gbk") to force a specific decoding regardless of the toggle. Output (default `format:"raw"`): one text block per file — first line = metadata JSON, then the file body verbatim (no JSON escaping). Pass `format:"json"` for a single JSON array instead."#,
            false
        ),
        register_tool!(
            write_files,
            WriteFilesArgs,
            r#"Write or create files. Automatically creates parent directories and backs up before overwriting. Encoding: omit `encoding` and — when overwriting an EXISTING file with server-side encoding auto-detection ON — the file's original encoding is detected and preserved (a GBK file stays GBK instead of being silently converted to UTF-8); otherwise defaults to utf8. Pass `encoding` (e.g. "gbk", "gb18030", "utf-16le") to force a specific on-disk encoding, or "base64" to write raw binary from a base64 string. `diff` ("auto" default | "none" | "stat" | "hunks" | "full") controls how much of the change is echoed back — "auto" returns only a +N/-M line count (the change is already in your own call); ask for "hunks" or "full" only when you need to eyeball the exact change."#,
            true
        ),
        register_tool!(
            edit_files,
            EditFilesArgs,
            r#"Edit files in place by exact string replacement (like native Edit). For each file, `oldString` must match EXACTLY ONCE unless `replaceAll` is true — include enough surrounding context to be unique. When the text is hard to quote exactly (heavy escaping), use line mode instead: `startLine`/`endLine` replace those whole lines with `newString`, and `oldString` only needs to be a short fragment found in those lines. Preserves the file's original encoding (a GBK file stays GBK). Backs up before writing. Far cheaper than rewriting whole files with write_files. Optional `encoding` (e.g. "gbk") forces that decoding for this call, overriding the server's auto-detect toggle — use it for GBK sources instead of changing global settings. Optional `expectCount` asserts how many times `oldString` must occur: a mismatch aborts the whole entry WITHOUT writing and reports the actual count plus line numbers. `diff` ("auto" default | "none" | "stat" | "hunks" | "full") controls how much of the change is echoed back."#,
            true
        ),
        register_tool!(
            create_directory,
            CreateDirectoryArgs,
            r#"Create a directory (and any missing parents). Idempotent: succeeds if it already exists."#,
            true
        ),
        register_tool!(
            remove_directory,
            RemoveDirectoryArgs,
            r#"Remove a directory. By default only removes an EMPTY directory (fails if non-empty). Set recursive=true to delete the entire tree — DANGEROUS, this permanently removes all contents and is not backed up."#,
            true
        ),
        register_tool!(
            delete_files,
            DeleteFilesArgs,
            r#"Delete files (not directories). Backs up before deletion."#,
            true
        ),
        register_tool!(
            move_files,
            MoveFilesArgs,
            r#"Move/rename files with cross-device fallback"#,
            true
        ),
        register_tool!(
            copy_files,
            CopyFilesArgs,
            r#"Copy files, backing up destination if it exists"#,
            true
        ),
        register_tool!(
            search_files,
            SearchFilesArgs,
            r#"Search files by name glob and/or content regex (no context lines unless `context` is set). Lines over 500 chars are clipped around the match (`lineChars` = original length); output is capped at ~43K chars and at most 1000 entries, with a note listing what was omitted — use outputMode files_with_matches/count for full coverage. Matching is on raw bytes, so a CJK pattern never matches inside GBK/other non-UTF-8 files — pass `encoding` (e.g. "gbk") to transcode those files first; valid UTF-8 files are never transcoded, so mixed-encoding trees are safe."#,
            false
        ),
        register_tool!(
            batch,
            BatchArgs,
            r#"Run multiple cc-bridge tool calls in order, in ONE round trip. Every extra round trip re-sends your whole context, so use this for SEQUENTIAL steps whose later steps don't need you to look at earlier results: edit files then build/test, create a directory then write files, write a script then run it, edit then re-read the changed range. (Independent calls can simply go in parallel in one message.) stopOnError (default true) skips the rest on a tool error, a failed file write or edit, or a failed command. Each operation reuses the same security checks as calling the tool directly (read-only mode, path whitelist). Nested batch is not allowed. Non-transactional: completed operations (including successful writes within a partially failed step) are kept."#,
            false
        ),
        register_tool!(
            mcp_list_servers,
            McpListServersArgs,
            r#"List external MCP servers bridged through cc-bridge, and the tools each one exposes. Returns a COMPACT index (tool name + one-line summary) by default; pass `server` to get that server's full inputSchema plus its usage instructions, and additionally `tool` to narrow to a single tool. This reads a cached manifest and starts NO processes; pass `refresh: true` only when a server is reported as `stale` (that will start the server to re-read its tool list). Call this BEFORE mcp_proxy to discover what is available."#,
            false
        ),
        register_tool!(
            mcp_proxy,
            McpProxyArgs,
            r#"Invoke a tool on an external MCP server bridged through cc-bridge (discover them via mcp_list_servers). DANGEROUS: the external server is a SEPARATE PROCESS — cc-bridge's path whitelist does NOT constrain it, and cc-bridge cannot see which files it reads or writes; only the forwarded call itself is audited. Because cc-bridge cannot tell whether an external tool reads or writes, this tool is treated as a write tool and is therefore blocked entirely in read-only mode."#,
            true
        ),
        register_tool!(
            notebook_edit,
            NotebookEditArgs,
            r#"Edit a Jupyter notebook (.ipynb): replace/insert/delete a cell by index. Writes the modified notebook back, preserving other metadata."#,
            true
        ),
        register_tool!(
            analyze_file,
            AnalyzeFileArgs,
            r#"Analyze a file: encoding, language, line/function/class counts (heuristic)"#,
            false
        ),
        register_tool!(
            view_image,
            ViewImageArgs,
            r#"Look at an image: returns it as an IMAGE content block (a few thousand tokens) instead of base64 text (hundreds of thousands). Supports png/jpg/jpeg/gif/webp/bmp. Optional `crop` [x,y,w,h] in source pixels, `maxWidth` (default 1600, 0 = no downscale) and `format` ("jpeg" default | "png" — prefer png for screenshots and line art). Use this to actually SEE a screenshot, a rendered page/chart or a generated figure instead of guessing from text."#,
            false
        ),
        register_tool!(
            run_command,
            RunCommandArgs,
            // 注意：这段字面量在 tools/list 里会被 `http.rs::run_command_description(shell_type)`
            // 按「平台 + 当前 shell_type」整段覆盖，它只是 ToolSpec 的占位默认值。
            // 改给 AI 看的壳层描述请改那个函数，改这里不会生效。
            r#"Execute a shell command in a whitelisted cwd. The shell is `cmd` by default; if the operator set `shell_type=bash` in config, commands run in Git Bash — use POSIX `/c/...` paths and bash syntax (jq/find/pipes work natively). DANGEROUS: equivalent to granting the caller arbitrary code execution — disabled by default via the `shell_enabled` config toggle, and blocked entirely in read-only mode. Foreground mode (background=false, default) waits up to timeoutMs and returns stdout/stderr/exitCode. Background mode (background=true) returns immediately with a handle; poll it via get_command_output and end it via stop_command. If session cwd persistence is enabled (operator must turn it on), pass `cwd` on the first call to receive a `sessionId`; on later calls pass that `sessionId` instead of `cwd` to keep working in the same directory — `cd` inside a command now carries over to the next call (re-validated against the whitelist each time). If persistence is disabled (default), you must pass an absolute `cwd` every call."#,
            true
        ),
        register_tool!(
            get_command_output,
            GetCommandOutputArgs,
            r#"Incrementally fetch stdout/stderr of a background command started by run_command(background=true). Pass stdoutOffset/stderrOffset (bytes already consumed) to get only new output since the last call. Optional `include`/`exclude` regexes and `tailLines` filter the returned slice server-side (dropped lines are only counted, not shown) — this replaces piping the command through grep. If you just want to WAIT for the command to finish, call wait_command instead of polling this repeatedly."#,
            false
        ),
        register_tool!(
            wait_command,
            WaitCommandArgs,
            r#"Wait for a background command (run_command background=true) to finish, then return its filtered output in ONE round trip — use this instead of polling get_command_output while a long build runs. `timeoutSec` defaults to 50 (max 55 — the client drops any single request at ~60s, so for longer builds just call again; 0 = just peek without waiting). Optional `untilPattern` (regex) returns as soon as a matching line appears — useful when the command prints a completion marker long before it exits; check `matchedPattern` and `running` in the result. `include`/`exclude` regexes and `tailLines` (default 40 once finished or matched, 5 while still running) filter the output server-side and report how many lines were dropped/omitted; `format:"raw"` returns stdout/stderr as separate verbatim text blocks after a status JSON block. On timeout the process is NOT killed: `timedOut:true` + `running:true`, call again to keep waiting or use stop_command to end it. Use it for any command expected to run longer than ~50s (a foreground run_command that passes ~50s is moved to the background automatically and returns a handle)."#,
            false
        ),
        register_tool!(stop_command, StopCommandArgs, STOP_COMMAND_DESC, false),
        register_tool!(
            prepare_upload,
            PrepareUploadArgs,
            r#"Issue a one-time URL for uploading a file to this machine WITHOUT passing its bytes through the conversation. Validates the target path (whitelist, extension, read-only mode, size, overwrite) NOW and returns a `curl` command; run it from your own shell to PUT the file. The upload is streamed, size-limited, sha256-verified (pass `sha256` to have the server check it), and backs up any existing file before replacing it atomically. Prefer this over write_files with base64 for any binary or large file (pptx/xlsx/pdf/images/archives). The ticket works exactly ONCE and expires — if the HTTP call fails, call this tool again for a fresh URL. The HTTP response is JSON: check `ok`."#,
            true
        ),
        register_tool!(
            change_sets,
            ChangeSetsArgs,
            r#"List change sets recorded in the change journal (name · file count · last change), newest first. Check before starting work so you reuse an existing name instead of inventing a near-duplicate."#,
            false
        ),
        register_tool!(
            prepare_download,
            PrepareDownloadArgs,
            r#"Issue a one-time URL for downloading a file from this machine WITHOUT passing its bytes through the conversation. Returns the file's size and sha256 plus a ready-to-run `curl -o` command; run it from your own shell, then verify the hash locally. Prefer this over read_files for binary files (images, office documents, archives) or anything large. The ticket works exactly ONCE and expires — call this tool again if you need another copy."#,
            false
        ),
        // ── 浏览器工具（开关关闭时由 get_tool_definitions 过滤掉）──
        // is_write 为 true 的会被只读模式拦下；computer 含截图，在工具内部按 action 判断。
        register_tool!(
            tabs_context,
            TabsContextArgs,
            r#"List the tabs of the bridge's own browser (a dedicated Edge/Chrome profile on the user's machine, separate from their daily browser). Call this first in a browser session to get tab ids; never reuse ids from an earlier session. A site may first need the user's approval (a desktop prompt) or be blocked in settings: if a tool says it is still waiting for approval, tell the user and retry after they answer; if declined or blocked, tell the user instead of working around it."#,
            false
        ),
        register_tool!(
            tabs_create,
            TabsCreateArgs,
            r#"Open a new tab (optionally at a URL) and make it the current tab. Prefer a new tab over reusing one unless the user asks. Close the tabs you created when done."#,
            true
        ),
        register_tool!(
            tabs_close,
            TabsCloseArgs,
            r#"Close a tab by `tabId`."#,
            true
        ),
        register_tool!(
            preview_start,
            PreviewStartArgs,
            r#"Open a URL in a new tab and wait for it to load, in one call; returns tabId, final URL and title. Prefer this over tabs_create + navigate when the destination is known."#,
            true
        ),
        register_tool!(
            navigate,
            NavigateArgs,
            r#"Navigate a tab to a URL and wait for the load; `url` "back"/"forward" moves through history. A bare domain gets https://. Only http/https pages can be operated on. If a redirect lands on a site that is blocked or that the user declines, the tab is sent to about:blank and an error is returned."#,
            true
        ),
        register_tool!(
            read_page,
            ReadPageArgs,
            r#"Read the page's accessibility tree as text: one element per line, `[number] role "name" value=... states`. The number is the element `ref` for computer / form_input. Embedded pages (iframes) are included. Prefer this and get_page_text over screenshots for reading."#,
            false
        ),
        register_tool!(
            get_page_text,
            GetPageTextArgs,
            r#"Get the visible text of the page. Cheapest way to read content."#,
            false
        ),
        register_tool!(
            find,
            FindArgs,
            r#"Find elements whose role, name or current value contains a keyword; returns matching lines with refs. Keyword match, not natural language."#,
            false
        ),
        register_tool!(
            computer,
            ComputerArgs,
            r#"Act inside a tab: take a screenshot, click, hover, type, press keys or scroll. Target an element by `ref` (from read_page/find) or `name`, or by `coordinate`. The result says what happened: new URL, new tabs, downloads, changed elements - no need to re-read the page. Disabled or covered elements are not clicked. Avoid clicking things that open alert/confirm dialogs: they are auto-dismissed (cancelled) and reported."#,
            false
        ),
        register_tool!(
            form_input,
            FormInputArgs,
            r#"Set the value of an input/textarea/select/checkbox/contenteditable by `ref` or `name`, firing input and change events; returns the value read back and what changed on the page."#,
            true
        ),
        register_tool!(
            javascript_tool,
            JavascriptToolArgs,
            r#"Evaluate a JavaScript expression in the page and return its result. Prefer console.log + read_console_messages over alert for debugging."#,
            true
        ),
        register_tool!(
            read_console_messages,
            ReadConsoleMessagesArgs,
            r#"Read the tab's console output, uncaught exceptions and browser log entries captured since the tab was opened (newest last, capped at 500)."#,
            false
        ),
        register_tool!(
            read_network_requests,
            ReadNetworkRequestsArgs,
            r#"Read the tab's network requests captured since it was opened: `METHOD status type url` per line (status is pending / failed(reason) when not finished)."#,
            false
        ),
        register_tool!(
            gif_creator,
            GifCreatorArgs,
            r#"Record a tab as an animated GIF: `action` "start" captures frames as the page changes; do the steps, then "stop" with a `path` saves it. Use for multi-step flows the user may want to review."#,
            true
        ),
        // ── 电脑操作工具 · 只看（开关关闭时由 get_tool_definitions 过滤掉）──
        register_tool!(
            list_apps,
            ListAppsArgs,
            r#"List applications with open windows on the user's computer, one line per top-level window: windowId, executable name, 「title」, then 最小化 (minimized) or 管理员 (runs elevated, cannot be operated) if so. Apps the user blocked are not listed. For web pages use the browser tools instead."#,
            false
        ),
        register_tool!(
            request_access,
            RequestAccessArgs,
            r#"Not needed: access to apps is governed by one switch in cc-bridge settings, which is already on. No prompt is shown; returns which of the named apps are blocked."#,
            false
        ),
        register_tool!(
            list_granted_applications,
            ListGrantedApplicationsArgs,
            r#"Show which apps you may use: every app except the returned blocked list."#,
            false
        ),
        register_tool!(
            app_screenshot,
            AppScreenshotArgs,
            r#"Screenshot one app's window without bringing it to the front (works when other windows cover it, not when it is minimized). Returns a JPEG plus origin/scale to map image pixels to physical screen pixels. Prefer this over screenshot."#,
            false
        ),
        register_tool!(
            app_snapshot,
            AppSnapshotArgs,
            r#"Read the UI elements of one app window as text: number, type, name, state (checked, selected, read-only, disabled) and value. Start here before operating an app. Pass `screenshot: true` to also get the image with the numbered boxes. Later actions report which elements changed and keep the other numbers valid, so snapshot again only when told to or for another window. Tables in Java apps (e.g. NC) list the visible rows with click positions. If an app exposes no elements you get the screenshot and the reason."#,
            false
        ),
        // ── 电脑操作工具 · 动手（只在「可以操作」档列出）──
        register_tool!(
            app_click,
            AppClickArgs,
            r#"Click in an app by `element` (preferred; re-verified first, and if the UI changed you are told to snapshot again) or by `coordinate`. Some controls are clicked in the background; otherwise the app is briefly brought to the front (results then say （前台）) and the user's window and cursor are restored. A dialog that pops up is returned with its elements, ready to act on by its windowId. Stops if the user touches mouse or keyboard. Apps marked elevated in list_apps cannot be operated. Browsers are refused (use the browser tools); terminals, IDEs and Windows Explorer / Start / Run accept left clicks only."#,
            true
        ),
        register_tool!(
            app_type,
            AppTypeArgs,
            r#"Type text into an app; Chinese works regardless of the input method. With `element`: replaces that field's content, reads it back and reports a mismatch. Without: types at the current focus. Refused in password fields, browsers, terminals, IDEs and Windows Explorer / Start / Run (use run_command for commands). Never type into payment, transfer or confirmation forms without the user's explicit go-ahead."#,
            true
        ),
        register_tool!(
            app_fill_form,
            AppFillFormArgs,
            r#"Fill several fields of an app window in one call; much faster than one app_type per field. All fields are located first: if any is missing or ambiguous, nothing is filled. Works in the background where the app allows it, stops when a dialog pops up, and reads every value back at the end. Does not submit or save. Check boxes need app_click. Same restrictions as app_type; at most 45 seconds."#,
            true
        ),
        register_tool!(
            app_batch,
            AppBatchArgs,
            r#"Run several click / fill / wait steps on the controls of ONE app window in a single call, e.g. click "New", wait until a field appears, fill it. Prefer this over computer_batch when the controls show up in app_snapshot: it works in the background where the app allows it. Each control is located again right before its step. Stops at the first failure or when a dialog pops up; the rest is not run. At most 30 steps and 45 seconds. Same restrictions as app_type. Do not include a step that saves, submits, approves or deletes unless the user asked for it."#,
            true
        ),
        register_tool!(
            app_key,
            AppKeyArgs,
            r#"Press a key or combination in an app. Brings the app to the front, restores and stops on user input like app_click; refused in the same apps as app_type. The Win key is not supported."#,
            true
        ),
        register_tool!(
            open_application,
            OpenApplicationArgs,
            r#"Launch an application or open a document without bringing it to the front. Scripts (.bat, .ps1, .py, ...) are refused: use run_command. Waits for the window and returns its windowId and elements."#,
            true
        ),
        register_tool!(
            wait_until,
            WaitUntilArgs,
            r#"Wait locally until something happens in an app, instead of taking repeated screenshots. Also waits for the app itself to appear. Returns as soon as the condition holds, or an error describing the current state on timeout."#,
            false
        ),
        register_tool!(
            computer_batch,
            ComputerBatchArgs,
            r#"Run a sequence of mouse and keyboard actions in ONE app in a single call, e.g. click a field, type, press enter, wait until a result appears. Use it when you already know the next few steps and need the mouse or keys; for plain clicking and filling of controls prefer app_batch. The app is brought to the front once; the user's window and cursor are restored at the end. Stops at the first failure, when a dialog pops up, or when the user touches mouse or keyboard; you then get what was done, why it stopped and a screenshot. At most 30 steps and 45 seconds. Same restrictions as app_click / app_type; terminals, IDEs and Windows Explorer / Start / Run also allow scrolling and waiting."#,
            true
        ),
        register_tool!(
            clipboard_read,
            ClipboardReadArgs,
            r#"Read the clipboard: text, or an image returned like a screenshot. The user is notified every time, because clipboards often hold passwords; read it only when the task needs it."#,
            true
        ),
        register_tool!(
            clipboard_write,
            ClipboardWriteArgs,
            r#"Put text on the clipboard, replacing what is there."#,
            true
        ),
        register_tool!(
            screenshot,
            ScreenshotArgs,
            r#"Screenshot all monitors, one monitor, or a region (use a region to zoom in). Windows of blocked apps are blacked out. Fails with a reason when the screen is locked or a UAC prompt is showing. Prefer app_screenshot for a single app."#,
            false
        ),
        // 浏览器或电脑操作任一打开时列出
        register_tool!(
            saved_flow,
            SavedFlowArgs,
            r#"Replay a browser or app routine in one call instead of working it out again. Check `list` before a task that may have been done before. After finishing something the user is likely to repeat, `save` it: only steps that worked, with controls given by exact `name` (no element numbers, refs, tab ids or coordinates). Steps that save, submit, approve, pay or delete are refused; do those yourself after the user agrees. `run` stops at the first failure and says which step; continue by hand from there."#,
            true
        ),
        #[cfg(feature = "notifications")]
        register_tool!(
            push_notification,
            PushNotificationArgs,
            PUSH_NOTIFICATION_DESC,
            false
        ),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Single traversal over the registry: guards schema auto-derivation via pure
    /// invariants (no hardcoded tool count — adding/removing a tool needs no assertion
    /// bump here, only a `register_tool!` line in `all_tools()`; see G4 in
    /// 功能优化清单.md and proposals/handwritten_dispatch_refactor_rfc.md).
    #[test]
    fn registry_has_expected_count_and_schemas() {
        let tools = all_tools();

        // 1) Registry is non-empty (catches an accidentally-emptied all_tools()).
        assert!(!tools.is_empty(), "tool registry must not be empty");

        // 2) Every tool: non-empty name + description + an object schema with a
        //    `properties` object (may legitimately be empty — e.g. list_allowed_roots
        //    takes no args). Type must always be "object".
        for t in tools {
            assert!(!t.name.is_empty(), "tool name must not be empty");
            assert!(
                !t.desc.is_empty(),
                "tool {name} description must not be empty",
                name = t.name
            );
            t.schema
                .get("properties")
                .and_then(|p| p.as_object())
                .unwrap_or_else(|| panic!("tool {} schema missing 'properties'", t.name));
            // Type must be object (the derive always emits type:"object" for structs).
            assert_eq!(
                t.schema.get("type").and_then(|v| v.as_str()),
                Some("object"),
                "tool {} schema type must be 'object'",
                t.name
            );
        }
        // 3) Names must be unique — a duplicate register_tool! line (copy-paste error)
        //    would silently shadow one tool via `.find(|t| t.name == name)` in dispatch_tool.
        let mut names: Vec<&str> = tools.iter().map(|t| t.name).collect();
        names.sort_unstable();
        names.dedup();
        assert_eq!(
            names.len(),
            tools.len(),
            "duplicate tool name registered (register_tool! copy-paste error)"
        );

        // 4) serde(rename) derivation: the schema key must follow the rename, not the
        //    Rust field name. This catches a broken derive (the #1 regression risk).
        let run_cmd = tools
            .iter()
            .find(|t| t.name == "run_command")
            .expect("run_command must be registered");
        let run_props = run_cmd
            .schema
            .get("properties")
            .unwrap()
            .as_object()
            .unwrap();
        assert!(
            run_props.contains_key("sessionId"),
            "run_command schema must expose serde-rename 'sessionId' (got: {:?})",
            run_props.keys().collect::<Vec<_>>()
        );
        // sessionId is `Option<String>` (and #[serde(default)]) -> must NOT be required.
        let run_required = run_cmd
            .schema
            .get("required")
            .and_then(|r| r.as_array())
            .map(|a| a.iter().filter_map(|v| v.as_str()).collect::<Vec<_>>())
            .unwrap_or_default();
        assert!(
            !run_required.contains(&"sessionId"),
            "sessionId is Option -> must NOT be in 'required'"
        );

        // 🔴 外挂 MCP 桥的两个工具：写标记必须是这个方向。
        //
        // `mcp_proxy` 标 `is_write: true` **不是因为它一定写盘**，而是因为 cc-bridge
        // 根本无从得知外挂工具到底读还是写（参数 schema 是对方定义的）。
        // 只读模式下宁可全拦住。这一行一旦被改成 false，只读模式就漏了一个口子、
        // 而且不会有任何报错——所以必须用断言钉住。
        let proxy = tools
            .iter()
            .find(|t| t.name == "mcp_proxy")
            .expect("mcp_proxy must be registered");
        assert!(
            proxy.is_write,
            "mcp_proxy 必须标为写工具：cc-bridge 无法判断外挂工具会不会写盘，\
             只读模式下必须全拦"
        );
        let list_servers = tools
            .iter()
            .find(|t| t.name == "mcp_list_servers")
            .expect("mcp_list_servers must be registered");
        assert!(
            !list_servers.is_write,
            "mcp_list_servers 只读持久化的工具清单，不应在只读模式下被拦"
        );

        let list_dir = tools
            .iter()
            .find(|t| t.name == "list_directory")
            .expect("list_directory must be registered");
        let list_props = list_dir
            .schema
            .get("properties")
            .unwrap()
            .as_object()
            .unwrap();
        assert!(
            list_props.contains_key("maxDepth"),
            "list_directory schema must expose serde-rename 'maxDepth' (got: {:?})",
            list_props.keys().collect::<Vec<_>>()
        );
        // maxDepth is #[serde(default=...)] -> must NOT be required.
        let list_required = list_dir
            .schema
            .get("required")
            .and_then(|r| r.as_array())
            .map(|a| a.iter().filter_map(|v| v.as_str()).collect::<Vec<_>>())
            .unwrap_or_default();
        assert!(
            !list_required.contains(&"maxDepth"),
            "maxDepth has serde(default) -> must NOT be in 'required'"
        );
    }

    /// 🔴 `tools/list` 的**顺序必须确定性**（MCP 2026-07-28 的次要变更之一：
    /// 确定性顺序能同时提升客户端缓存与 LLM prompt cache 的命中率）。
    ///
    /// 现状是「靠 `all_tools()` 里 `register_tool!` 的字面量顺序碰巧确定」——
    /// 碰巧的东西会被下一次重构悄悄改掉，所以用断言钉住，而不是去改动顺序本身。
    ///
    /// 刻意**不**按名字排序：现在的顺序是语义分组（先读后写、外挂桥垫后），
    /// 按名字排会把这份可读性打乱，反而降低模型选工具的准确率。
    /// 顺序要变就必须显式改这条测试，改动因此可见。
    #[test]
    fn tool_order_is_deterministic() {
        let a: Vec<&str> = all_tools().iter().map(|t| t.name).collect();
        let b: Vec<&str> = all_tools().iter().map(|t| t.name).collect();
        assert_eq!(a, b, "同进程内两次 all_tools() 的顺序必须完全一致");

        // 语义分组的第一个是「先让模型摸清白名单」的 list_allowed_roots。
        assert_eq!(
            a.first().copied(),
            Some("list_allowed_roots"),
            "首项顺序变了——若是有意调整，请同步这条断言"
        );
        // 外挂桥的两个工具相邻且顺序固定：先发现（list）再调用（proxy）。
        let i_list = a
            .iter()
            .position(|n| *n == "mcp_list_servers")
            .expect("mcp_list_servers must be registered");
        assert_eq!(
            a.get(i_list + 1).copied(),
            Some("mcp_proxy"),
            "mcp_proxy 应紧跟 mcp_list_servers——若是有意调整，请同步这条断言"
        );
        // ⚠️ 刻意不钉「最后一项」：`push_notification` 带 feature 门控
        // （`notifications`，CI 用 --no-default-features 跑），末尾随 feature 变。
    }

    /// 🔴 `all_tools()` 必须是**同一份缓存**，不是每次重建。
    ///
    /// 判据用指针相等（`ptr::eq`），不用耗时——耗时断言在高负载 CI 上会抖，
    /// 而「两次调用是不是同一块内存」是确定性的、且正是性能收益的来源。
    ///
    /// 变异验证（必须看到 FAILED）：把 `all_tools` 的实现改成
    /// `Box::leak(build_tools().into_boxed_slice())`——它能编译、行为也正确，
    /// 只是每次返回新分配 ⇒ 本断言红。若改成直接返回 `Vec` 则是编译错误，
    /// 那**不能**算变异验证通过（编译拦住的是类型，不是行为）。
    #[test]
    fn all_tools_is_cached_not_rebuilt() {
        let a = all_tools();
        let b = all_tools();
        assert!(
            std::ptr::eq(a.as_ptr(), b.as_ptr()),
            "all_tools() 每次返回了不同内存 ⇒ OnceLock 缓存失效，30+ schema 又被重建了"
        );
        assert!(!a.is_empty(), "注册表不能为空");
    }

    /// 🔴 `readOnlyHint` 清单必须与注册表对得上，且**不是** `is_write` 的反面。
    ///
    /// 这条测试存在的理由：`is_write` 与 `readOnlyHint` 看着是一对反义词，实际不是——
    /// `stop_command` 的 `is_write` 是 `false`（只读模式不该拦住停止命令），但它会杀掉
    /// 整个进程树，绝不能标成只读。哪天有人图省事写成 `read_only: !is_write`，功能上
    /// 不会报错，只会让客户端把「杀进程」当成可以并行、可以自动重试的只读调用。
    #[test]
    fn read_only_hints_match_registry() {
        let tools = all_tools();

        for name in READ_ONLY_TOOLS.iter().chain(IDEMPOTENT_TOOLS.iter()) {
            assert!(
                tools.iter().any(|t| t.name == *name),
                "annotations 清单里的 {name} 没有注册（改名/删工具后忘同步？）"
            );
        }
        for t in tools {
            if READ_ONLY_TOOLS.contains(&t.name) {
                assert!(
                    !t.is_write,
                    "{} 标成了只读，却又注册为写工具——只读模式会漏拦",
                    t.name
                );
            }
        }

        // 反推会出错的那几个：`is_write=false` 但绝不是只读工具。
        let stop = tools
            .iter()
            .find(|t| t.name == "stop_command")
            .expect("stop_command must be registered");
        assert!(
            !stop.is_write,
            "stop_command 在只读模式下不应被拦（它的 is_write 是 false）"
        );
        for name in ["stop_command", "wait_command", "mcp_proxy"] {
            assert!(
                !READ_ONLY_TOOLS.contains(&name),
                "{name} 不能下发 readOnlyHint：客户端会据此并行调用甚至自动重试"
            );
        }

        assert!(
            annotations_for("read_files").is_some_and(|a| a["readOnlyHint"] == Value::Bool(true)),
            "read_files 必须标只读"
        );
        assert!(
            annotations_for("run_command").is_none(),
            "写工具不下发 annotations（保持既有 tools/list 条目形状）"
        );
        let cd = annotations_for("create_directory").expect("create_directory 应标幂等");
        assert_eq!(cd["idempotentHint"], Value::Bool(true));
        assert!(
            cd.get("readOnlyHint").is_none(),
            "create_directory 是写工具，不能同时标只读"
        );
    }
}
