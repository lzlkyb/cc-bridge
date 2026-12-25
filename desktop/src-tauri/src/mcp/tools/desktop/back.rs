//! 一次调用做完多步后台操作：电脑操作的时间大多花在等模型，少来回一次比点得更快有用。
//!
//! 与 `computer_batch` 的区别：那边一直占着前台模拟鼠标键盘；这里每一步走后台，
//! 后台做不了的控件才短暂切一次前台。每步动手前都重读界面核对目标，对不上就停。

use super::*;

#[derive(Clone, Debug, PartialEq)]
enum Target {
    /// app_snapshot 的编号
    Elem(usize),
    Name(String),
    /// 上一个 wait_until 等到的元素
    Found,
}

#[derive(Debug)]
enum Step {
    Click(Target),
    Fill(Target, String),
    Wait(f64),
    Until(Until, f64),
}

/// 填过的一项：第几步、填之前的元素、要填的内容。
type Filled<'a> = (usize, Elem, &'a str);

fn target(element: Option<usize>, name: Option<&str>) -> Option<Target> {
    match (element, name.map(str::trim)) {
        (Some(n), _) => Some(Target::Elem(n)),
        (None, Some(s)) if !s.is_empty() => Some(Target::Name(s.into())),
        _ => None,
    }
}

/// 在刚读到的界面里找目标。`old` 是编号（或等到的元素）对应的旧元素；按名字找时必须正好一个。
fn resolve(fresh: &[Elem], t: &Target, old: Option<Elem>, fill: bool) -> Result<Elem, String> {
    let name = match t {
        Target::Name(name) => name,
        Target::Elem(n) => {
            let old = old.ok_or_else(|| format!("没有编号 {n}：先对这个窗口调 app_snapshot"))?;
            return best_match(fresh.to_vec(), &old).ok_or_else(|| {
                format!(
                    "界面变了，编号 {n}（{} 「{}」）找不到了，请重新 app_snapshot",
                    old.kind, old.name
                )
            });
        }
        Target::Found => {
            let old = old.ok_or("没有等到过元素")?;
            return best_match(fresh.to_vec(), &old).ok_or("等到的元素又不见了".into());
        }
    };
    // Java 的标签叫 label、输入框叫 text；UIA 的标签才叫 text
    let java = fresh.iter().any(|e| e.kind == "label");
    let fits = |e: &&Elem| match e.kind.as_str() {
        "label" => false,
        "text" => java == fill,
        "edit" | "combo box" | "spin box" | "spinner" | "formatted text" | "editbar" => true,
        k if k.contains("password") => true,
        _ => !fill,
    };
    let hits: Vec<&Elem> = fresh
        .iter()
        .filter(|e| e.name.trim() == name)
        .filter(fits)
        .collect();
    match hits[..] {
        [e] => Ok(e.clone()),
        [] => Err(format!("找不到名为「{name}」的控件")),
        _ => Err(format!(
            "有 {} 个名为「{name}」的控件，请改用编号",
            hits.len()
        )),
    }
}

fn numbered(app: &App, t: &Target) -> Option<Elem> {
    match t {
        Target::Elem(n) => snapshots()
            .lock()
            .unwrap()
            .get(&app.window_id)?
            .get(n.wrapping_sub(1))
            .cloned(),
        _ => None,
    }
}

fn left_click(e: &Elem) -> Act {
    let (x, y) = center(e.rect);
    Act::Click {
        x,
        y,
        button: Button::Left,
        count: 1,
    }
}

fn fillable(e: Elem) -> Result<Elem, String> {
    if e.kind.contains("password") {
        return Err("不往密码框里填，请让用户自己输入".into());
    }
    if ["check box", "radio button", "button", "table"].contains(&e.kind.as_str()) {
        return Err(format!("「{}」是 {}，不能填文字", e.name, e.kind));
    }
    Ok(e)
}

/// 依次执行。任何一步出错、弹出窗口、用户在手机上按停止，剩下的都不做。
fn run(app: &App, steps: &[Step]) -> BatchReport {
    let start = std::time::Instant::now();
    let left = || MAX_SECS - start.elapsed().as_secs_f64();
    let pause = |ms: u64| {
        std::thread::sleep(std::time::Duration::from_millis(ms));
        if trail::stopped() {
            return Err(trail::STOPPED.to_string());
        }
        Ok(())
    };
    let mut found: Option<Elem> = None;
    let mut filled: Vec<Filled> = vec![];
    let mut report = BatchReport {
        done: 0,
        lines: vec![],
        stopped: None,
    };
    let before = window_ids(app);
    let popped = || !new_windows(app, &before).is_empty();
    let clicked = |e: &Elem, how: &str| format!("已点击「{}」{how}", clip(&e.name, 40));
    let mut i = 0;
    while let Some(step) = steps.get(i) {
        // 点了「确定」窗口就没了，所以点之前先核对填的值
        if matches!(step, Step::Click(_)) {
            if let Some(bad) = verify(app, &mut filled, &mut report.lines) {
                report.stopped = Some(format!("{bad}，所以没有继续点"));
                break;
            }
        }
        let waited = found.clone();
        let find = |t: &Target, fill: bool| {
            let old = match t {
                Target::Found => waited.clone(),
                _ => numbered(app, t),
            };
            resolve(&desktop::elements(app, Tables::Skip)?, t, old, fill)
        };
        // 这一轮做成的步骤，每步一行
        let mut said: Vec<String> = vec![];
        let mut one = || -> Result<(), String> {
            pause(0)?;
            if left() <= 0.0 {
                return Err(format!("总时长超过 {MAX_SECS} 秒"));
            }
            match step {
                Step::Click(t) => {
                    let e = find(t, false)?;
                    if try_back(app, &e, BackAct::Click)?.is_some() {
                        said.push(clicked(&e, ""));
                    } else {
                        // 挨着的几下一次切过去点完。Java 程序每点一下都可能要等服务器，不合并
                        let rest = if desktop::is_java(app) {
                            &[]
                        } else {
                            &steps[i + 1..]
                        };
                        desktop::session(app.window_id, |s| {
                            s.click(&left_click(&e))?;
                            said.push(clicked(&e, FRONT));
                            for next in rest {
                                let Step::Click(t) = next else { break };
                                // 上一下引起的变化可能还没画完，找不到就稍等再找一次
                                let hit = find(t, false).or_else(|_| {
                                    s.pause(150)?;
                                    find(t, false)
                                });
                                if left() <= 0.0 || popped() {
                                    break;
                                }
                                let e = hit?;
                                let back = try_back(app, &e, BackAct::Click)?.is_some();
                                if !back {
                                    s.click(&left_click(&e))?;
                                }
                                said.push(clicked(&e, if back { "" } else { FRONT }));
                            }
                            // 最后一下之后没有再读界面，给对方一点时间收到，再切回用户的窗口
                            std::thread::sleep(std::time::Duration::from_millis(60));
                            Ok(())
                        })?;
                    }
                    // 给弹窗一点出现的时间。最后一步不用等，调用方还会看一会儿画面
                    if i + said.len() < steps.len() || desktop::is_java(app) {
                        pause(150)?;
                    }
                    if !wait_java(app, &before, left().min(JAVA_WAIT)) {
                        said.pop();
                        return Err(format!(
                            "已经点了「{}」，程序还在忙，后面的没有做：不要重复点",
                            clip(&e.name, 40)
                        ));
                    }
                }
                Step::Fill(t, text) => {
                    let e = fillable(find(t, true)?)?;
                    fill_field(app, &e, text)?;
                    said.push(format!("已填「{}」", clip(&e.name, 40)));
                    filled.push((i, e, text));
                }
                Step::Wait(secs) => {
                    let end = std::time::Instant::now()
                        + std::time::Duration::from_secs_f64(secs.min(left()));
                    while std::time::Instant::now() < end {
                        pause(100)?;
                    }
                    said.push(String::new());
                }
                Step::Until(until, secs) => {
                    let hit = wait_for(app, until, secs.min(left()).max(0.0), &pause)?;
                    said.push(hit.as_ref().map(describe).unwrap_or_default());
                    if hit.is_some() {
                        found = hit;
                    }
                }
            }
            Ok(())
        };
        let result = one();
        i += said.len();
        report.done = i;
        let done = said.iter().map(|l| format!("完成 {l}").trim_end().into());
        report.lines.extend(done);
        if let Err(e) = result {
            // 最后一步已经做完、只是用户在收尾时喊停，就没有「失败的那一步」
            if i < steps.len() {
                report.lines.push(format!("失败：{e}"));
            }
            report.stopped = Some(e);
            break;
        }
        if i < steps.len() && popped() {
            report.stopped = Some("弹出了窗口，后面的步骤没有做".into());
            break;
        }
    }
    // 后填的字段可能把前面的改掉（如 NC 的联动），所以全部做完再统一读回
    if let Some(bad) = verify(app, &mut filled, &mut report.lines) {
        // 没填进去的不算做完，排在后面的操作（如点「确定」）才不会照做
        if report.stopped.is_none() {
            report.done -= 1;
            report.stopped = Some(bad);
        }
    }
    report.lines.resize(steps.len(), "未执行".into());
    report
}

/// 读回填过的值，写进各步的结果。有明显没填进去的就返回是哪一项。
fn verify(app: &App, filled: &mut Vec<Filled>, lines: &mut [String]) -> Option<String> {
    if filled.is_empty() {
        return None;
    }
    let now = desktop::elements(app, Tables::Skip).unwrap_or_default();
    let mut bad = None;
    for (i, old, want) in filled.drain(..) {
        let got = best_match(now.clone(), &old).map(|e| e.value);
        lines[i] += &checked(got.as_deref(), want);
        if got.is_some_and(|g| ignored(&g, &old.value, want)) {
            bad.get_or_insert(format!("「{}」没填进去", clip(&old.name, 40)));
        }
    }
    bad
}

/// 没填进去：还是空的，或还是原来的值。变成别的值是正常的，如 NC 填编码会带出名称。
fn ignored(got: &str, old: &str, want: &str) -> bool {
    let (got, old, want) = (got.trim(), old.trim(), want.trim());
    got != want && (got.is_empty() || got == old)
}

fn checked(got: Option<&str>, want: &str) -> String {
    match got.map(str::trim) {
        Some(v) if v == want.trim() => "，读回一致".into(),
        Some(v) if !v.is_empty() => format!(
            "，读回是「{}」，与要填的不同：可能是程序换了格式或带出了名称，请核对",
            clip(v, 80)
        ),
        Some(_) => "，但读回是空的，可能没填进去，请核对".into(),
        None => "，没能读回核对".into(),
    }
}

fn answer(report: BatchReport, change: String) -> Value {
    let lines: Vec<String> = report
        .lines
        .iter()
        .enumerate()
        .map(|(i, l)| format!("{}. {l}", i + 1))
        .collect();
    let mut info = json!({
        "done": report.done, "total": lines.len(), "steps": lines.join("\n"), "change": change,
    });
    if let Some(why) = report.stopped {
        info["stopped"] = json!(why);
    }
    text_result(&info)
}

pub mod app_fill_form {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct AppFillFormArgs {
        #[schema(
            desc = "windowId from list_apps, executable name (e.g. excel.exe) or part of the window title."
        )]
        pub app: String,
        #[schema(desc = "Fields in the order to fill them, max 30.")]
        pub fields: Vec<FormField>,
    }

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct FormField {
        #[schema(desc = "Field number from the latest app_snapshot of this window.")]
        pub element: Option<usize>,
        #[schema(
            desc = "Instead of element: the exact field name; must match exactly one input field."
        )]
        pub name: Option<String>,
        #[schema(desc = "Replaces the current content.")]
        pub value: String,
    }

    pub async fn handle(args: AppFillFormArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let list = control_list(state).await?;
        let steps = plan(args.fields)?;
        let (report, change) = blocking(move || {
            let app = pick(&args.app, &list)?;
            tier(&app, false)?;
            check_all(&app, &steps)?;
            let title = format!("填表单 {} 项", steps.len());
            acting(
                &app,
                &list,
                &title,
                |r: &BatchReport| r.stopped.clone(),
                || Ok(run(&app, &steps)),
            )
        })
        .await?;
        Ok(answer(report, change))
    }

    pub(super) fn plan(fields: Vec<FormField>) -> Result<Vec<Step>, String> {
        if fields.is_empty() || fields.len() > MAX_STEPS {
            return Err(format!("fields 要有 1 到 {MAX_STEPS} 项"));
        }
        fields
            .into_iter()
            .enumerate()
            .map(|(i, f)| {
                target(f.element, f.name.as_deref())
                    .map(|t| Step::Fill(t, f.value))
                    .ok_or_else(|| format!("第 {} 项：要给 element 或 name", i + 1))
            })
            .collect()
    }

    /// 动手前先把所有字段都找一遍，免得填到一半才发现后面的对不上。
    fn check_all(app: &App, steps: &[Step]) -> Result<(), String> {
        let fresh = desktop::elements(app, Tables::Skip)?;
        let bad: Vec<String> = steps
            .iter()
            .enumerate()
            .filter_map(|(i, s)| {
                let Step::Fill(t, _) = s else { return None };
                let e = resolve(&fresh, t, numbered(app, t), true).and_then(fillable);
                Some(format!("第 {} 项：{}", i + 1, e.err()?))
            })
            .collect();
        if bad.is_empty() {
            Ok(())
        } else {
            Err(format!("一项都没有填。{}", bad.join("；")))
        }
    }
}

pub mod app_batch {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct AppBatchArgs {
        #[schema(
            desc = "windowId from list_apps, executable name (e.g. excel.exe) or part of the window title."
        )]
        pub app: String,
        #[schema(desc = "Steps in order, max 30.")]
        pub steps: Vec<AppStep>,
    }

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct AppStep {
        #[schema(values = "click|fill|wait|wait_until")]
        pub action: String,
        #[schema(desc = "click / fill: number from the latest app_snapshot of this window.")]
        pub element: Option<usize>,
        #[schema(
            desc = "click / fill, instead of element: the exact control name; must match exactly one. With neither, uses the element the previous wait_until found."
        )]
        pub name: Option<String>,
        #[schema(desc = "fill: the new content; wait_until: the text to wait for.")]
        pub text: Option<String>,
        #[schema(desc = "wait: seconds.")]
        pub duration: Option<f64>,
        #[schema(
            desc = "wait_until: the condition; stable = the picture stops changing.",
            values = "element_appears|element_disappears|title_contains|stable"
        )]
        pub until: Option<String>,
        #[schema(desc = "wait_until: seconds, default 10.")]
        pub timeout: Option<f64>,
    }

    pub async fn handle(args: AppBatchArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let list = control_list(state).await?;
        let steps = plan(&args.steps)?;
        let (report, change) = blocking(move || {
            let app = pick(&args.app, &list)?;
            tier(&app, false)?;
            let title = format!("后台连续操作 {} 步", steps.len());
            // 只是等待就没有「生没生效」可说
            if steps
                .iter()
                .all(|s| matches!(s, Step::Wait(_) | Step::Until(..)))
            {
                return Ok((run(&app, &steps), element_changes(&app)));
            }
            acting(
                &app,
                &list,
                &title,
                |r: &BatchReport| r.stopped.clone(),
                || Ok(run(&app, &steps)),
            )
        })
        .await?;
        Ok(answer(report, change))
    }

    /// 先把每一步都校验完再动手。
    pub(super) fn plan(steps: &[AppStep]) -> Result<Vec<Step>, String> {
        if steps.is_empty() || steps.len() > MAX_STEPS {
            return Err(format!("steps 要有 1 到 {MAX_STEPS} 步"));
        }
        let mut found = false;
        let mut out = vec![];
        for (i, s) in steps.iter().enumerate() {
            let err = |e: &str| format!("第 {} 步 {}：{e}", i + 1, s.action);
            let on = || {
                target(s.element, s.name.as_deref())
                    .or(found.then_some(Target::Found))
                    .ok_or_else(|| err("要给 element 或 name"))
            };
            out.push(match s.action.as_str() {
                "click" => Step::Click(on()?),
                "fill" => Step::Fill(on()?, s.text.clone().ok_or_else(|| err("要给 text"))?),
                "wait" => match s.duration {
                    Some(d) if d > 0.0 => Step::Wait(d.min(MAX_SECS)),
                    _ => return Err(err("要给 duration（秒）")),
                },
                "wait_until" => {
                    let until =
                        Until::parse(s.until.as_deref(), s.text.as_deref()).map_err(|e| err(&e))?;
                    found |= matches!(until, Until::Appears(_));
                    Step::Until(until, s.timeout.unwrap_or(10.0).clamp(0.0, MAX_SECS))
                }
                _ => return Err(err("只能是 click、fill、wait、wait_until")),
            });
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn el(kind: &str, name: &str, x: i32, y: i32) -> Elem {
        Elem {
            kind: kind.into(),
            name: name.into(),
            rect: Rect { x, y, w: 80, h: 20 },
            ..Default::default()
        }
    }

    #[test]
    fn names_must_match_exactly_one_input() {
        let name = |s: &str| Target::Name(s.into());
        let java = [
            el("label", "备注", 0, 0),
            el("text", "备注", 90, 0),
            el("text", "数量", 90, 30),
            el("text", "数量", 90, 60),
        ];
        assert_eq!(
            resolve(&java, &name("备注"), None, true).unwrap().rect.x,
            90
        );
        assert!(resolve(&java, &name("数量"), None, true)
            .unwrap_err()
            .contains("2 个"));
        assert!(resolve(&java, &name("备"), None, true).is_err());
        // UIA 的标签也叫 text，不能当成输入框
        let uia = [el("text", "备注", 0, 0), el("button", "保存", 0, 30)];
        assert!(resolve(&uia, &name("备注"), None, true).is_err());
        assert!(resolve(&uia, &name("保存"), None, true).is_err());
        assert!(resolve(&uia, &name("保存"), None, false).is_ok());
    }

    #[test]
    fn a_moved_element_stops_instead_of_hitting_its_neighbour() {
        let old = el("text", "备注", 90, 0);
        let moved = [el("text", "备注", 90, 200)];
        assert!(resolve(&moved, &Target::Elem(1), Some(old), true)
            .unwrap_err()
            .contains("界面变了"));
        assert!(resolve(&moved, &Target::Elem(9), None, true).is_err());
        assert!(fillable(el("password text", "密码", 0, 0)).is_err());
        assert!(fillable(el("check box", "启用", 0, 0)).is_err());
    }

    #[test]
    fn only_values_that_did_not_take_stop_the_click() {
        assert!(!ignored("甲", "", "甲"));
        assert!(!ignored("集团", "", "0001"), "带出名称是正常的");
        assert!(ignored("", "", "甲") && ignored("乙 ", "乙", "甲"));
        assert!(!ignored("", "乙", ""), "本来就要清空");
    }

    #[test]
    fn steps_are_checked_before_anything_runs() {
        let plan = |v: Value| app_batch::plan(&serde_json::from_value::<Vec<_>>(v).unwrap());
        let ok = plan(json!([
            { "action": "click", "name": "新增" },
            { "action": "wait_until", "until": "element_appears", "text": "备注" },
            { "action": "fill", "text": "x" },
        ]))
        .unwrap();
        assert!(matches!(ok[2], Step::Fill(Target::Found, _)));
        for bad in [
            json!([]),
            json!([{ "action": "click" }]),
            json!([{ "action": "fill", "element": 1 }]),
            json!([{ "action": "wait" }]),
            json!([{ "action": "key", "text": "enter" }]),
        ] {
            assert!(plan(bad.clone()).is_err(), "{bad}");
        }
        let form = |v: Value| app_fill_form::plan(serde_json::from_value::<Vec<_>>(v).unwrap());
        assert!(form(json!([{ "value": "x" }])).is_err());
        assert!(form(json!([{ "name": "备注", "value": "" }])).is_ok());
    }

    #[test]
    fn read_back_differences_are_reported() {
        assert!(checked(Some("5"), "5 ").contains("一致"));
        assert!(checked(Some("5.00"), "5").contains("5.00"));
        assert!(checked(Some(""), "5").contains("空的"));
        assert!(checked(Some(""), "").contains("一致"));
        assert!(checked(None, "5").contains("没能"));
    }

    /// 真机：用法同 `batch_live`，对靶窗口做一串后台操作，打印耗时。
    #[cfg(windows)]
    #[test]
    #[ignore = "真机：需要靶窗口脚本"]
    fn back_live() {
        use windows::Win32::UI::HiDpi::{
            SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
        };
        let _ =
            unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        let script = std::env::var("CCB_SPIKE_TARGET").expect("设 CCB_SPIKE_TARGET");
        let mut child = std::process::Command::new("powershell")
            .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", &script])
            .spawn()
            .unwrap();
        let title = "CCB-Spike-Target";
        wait_app(title, &[], &Until::Stable, 15.0).unwrap();
        let app = pick(title, &[]).unwrap();
        let (base, _) = snapshot(&app, Tables::Visible).unwrap();
        let base = lines(&base, false);
        println!("{base}\n");
        assert!(!base.contains("最小化"), "不列标题栏按钮");
        let name = |s: &str| Target::Name(s.into());
        let go = |steps: Vec<Step>| {
            let t = std::time::Instant::now();
            let r = acting(
                &app,
                &[],
                "后台",
                |r: &BatchReport| r.stopped.clone(),
                || Ok(run(&app, &steps)),
            )
            .unwrap();
            println!(
                "{}ms {:?}\n{}\n{}\n",
                t.elapsed().as_millis(),
                r.0.stopped,
                r.0.lines.join("\n"),
                r.1
            );
            r
        };
        let good = go(vec![
            Step::Fill(name("InputBox"), "表单ab".into()),
            Step::Click(name("ClickMe")),
        ]);
        let popup = go(vec![
            Step::Click(name("Modal")),
            Step::Fill(name("InputBox"), "不该执行".into()),
        ]);
        let _ = run(
            &pick("CCB-Confirm", &[]).unwrap(),
            &[Step::Click(name("确定"))],
        );
        // 这两个按钮只能前台点，会合并成一次；点第一个之后程序忙 150 毫秒才弹窗
        let merged = go(vec![
            Step::Click(name("StripPopup")),
            Step::Click(name("StripNext")),
        ]);
        let next = desktop::elements(&app, Tables::Skip).unwrap();
        let _ = child.kill();
        let _ = child.wait();
        assert_eq!((merged.0.done, merged.0.lines[1].as_str()), (1, "未执行"));
        assert!(next.iter().any(|e| e.name == "strip 0"), "第二下不能点到");
        assert_eq!((good.0.done, good.0.stopped), (2, None));
        assert!(good.0.lines[0].contains("读回一致"));
        assert!(good.1.contains("表单ab"), "要带回变化");
        assert_eq!(popup.0.done, 1);
        assert_eq!(popup.0.lines[1], "未执行");
        assert!(
            popup.1.trim_start().starts_with("弹出了") && popup.1.contains("button"),
            "不能同时说没生效"
        );
    }

    /// 真机：用计算器量连续点击的耗时，`cargo test --lib clicks_live -- --ignored --nocapture`。会切前台。
    #[cfg(windows)]
    #[test]
    #[ignore = "真机：会打开计算器"]
    fn clicks_live() {
        use windows::Win32::UI::HiDpi::{
            SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
        };
        let _ =
            unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        assert!(pick("计算器", &[]).is_err(), "先关掉已经开着的计算器");
        desktop::open("calc").unwrap();
        wait_app("计算器", &[], &Until::Stable, 15.0).unwrap();
        let app = pick("计算器", &[]).unwrap();
        let (base, _) = snapshot(&app, Tables::Visible).unwrap();
        println!(
            "读界面 {} 个元素 {} 字",
            base.len(),
            lines(&base, false).chars().count()
        );
        let click = |s: &str| Step::Click(Target::Name(s.into()));
        let mut shown = vec![];
        for _ in 0..3 {
            let steps: Vec<Step> = ["清除", "一", "二", "三", "四", "乘以", "五", "六", "等于"]
                .map(click)
                .into();
            let t = std::time::Instant::now();
            let stopped = |r: &BatchReport| r.stopped.clone();
            let r = acting(&app, &[], "计算器", stopped, || Ok(run(&app, &steps))).unwrap();
            println!(
                "9 下 {}ms，做了 {} {:?}",
                t.elapsed().as_millis(),
                r.0.done,
                r.0.stopped
            );
            let all = desktop::elements(&app, Tables::Skip).unwrap();
            shown.push(all.iter().any(|e| e.name.contains("69,104")));
        }
        let _ = run(&app, &[click("关闭 计算器")]);
        assert_eq!(shown, [true; 3]);
    }

    /// 真机：先开着 cc-bridge-spike/java-target 的小窗口（模仿 NC），`cargo test --lib java_form_live -- --ignored --nocapture`。
    /// 会短暂切前台，跑的时候别动鼠标键盘。
    #[cfg(windows)]
    #[test]
    #[ignore = "真机：需要 Java 靶窗口"]
    fn java_form_live() {
        use windows::Win32::UI::HiDpi::{
            SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
        };
        let _ =
            unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        let name = |s: &str| Target::Name(s.into());
        let go = |title: &str, steps: Vec<Step>| {
            let app = pick(title, &[]).unwrap();
            let t = std::time::Instant::now();
            let stopped = |r: &BatchReport| r.stopped.clone();
            let r = acting(&app, &[], "Java", stopped, || Ok(run(&app, &steps))).unwrap();
            println!(
                "{}ms {:?}\n{}\n{}\n",
                t.elapsed().as_millis(),
                r.0.stopped,
                r.0.lines.join("\n"),
                r.1
            );
            r
        };
        let main = "CCB-Java-Target";
        let app = pick(main, &[]).unwrap();
        let (base, _) = snapshot(&app, Tables::Visible).unwrap();
        let base = lines(&base, false);
        println!("{base}\n");
        let query = go(main, vec![Step::Click(name("查询"))]);
        let popup = go(main, vec![Step::Click(name("弹窗"))]);
        let fill = go(
            "CCB-Java-Dialog",
            vec![
                Step::Fill(name("编码"), "甲".into()),
                Step::Click(name("确定")),
            ],
        );
        let (after, _) = snapshot(&app, Tables::Visible).unwrap();
        for want in [
            "「单据号」 只读",
            "「启用」 已勾选",
            "「卡片」 当前页签",
            "text 「发送json」",
        ] {
            assert!(base.contains(want), "{want}");
        }
        assert!(query.1.contains("共 30 行"), "要等到表格的行出来");
        assert!(popup.1.contains("「编码」") && popup.1.contains("「确定」"));
        assert_eq!(fill.0.stopped, None);
        assert!(fill.0.lines[0].contains("读回一致"));
        assert!(after.iter().any(|e| e.name == "确定:甲"));
    }

    /// 真机：同 `java_form_live`。按钮在界面线程上等服务器 4 秒（NC 常见），期间不能说没生效，也不能接着做。
    #[cfg(windows)]
    #[test]
    #[ignore = "真机：需要 Java 靶窗口"]
    fn java_slow_live() {
        use windows::Win32::UI::HiDpi::{
            SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
        };
        let _ =
            unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        let name = |s: &str| Target::Name(s.into());
        let go = |title: &str, steps: Vec<Step>| {
            let app = pick(title, &[]).unwrap();
            let t = std::time::Instant::now();
            let stopped = |r: &BatchReport| r.stopped.clone();
            let r = acting(&app, &[], "Java", stopped, || Ok(run(&app, &steps))).unwrap();
            println!(
                "{}ms {:?}\n{}\n{}\n",
                t.elapsed().as_millis(),
                r.0.stopped,
                r.0.lines.join("\n"),
                r.1
            );
            r
        };
        let main = "CCB-Java-Target";
        snapshot(&pick(main, &[]).unwrap(), Tables::Visible).unwrap();
        let one = go(main, vec![Step::Click(name("慢查询"))]);
        let two = go(
            main,
            vec![
                Step::Click(name("慢查询")),
                Step::Fill(name("备注"), "后填".into()),
            ],
        );
        let popup = go(
            main,
            vec![
                Step::Click(name("慢弹窗")),
                Step::Fill(name("备注"), "不该填".into()),
            ],
        );
        let _ = go("CCB-Java-Dialog", vec![Step::Click(name("确定"))]);
        let app = pick(main, &[]).unwrap();
        let stuck = desktop::elements(&app, Tables::Skip).unwrap();
        let e = resolve(&stuck, &name("慢查询"), None, false).unwrap();
        let (x, y) = center(e.rect);
        let click = Act::Click {
            x,
            y,
            button: Button::Left,
            count: 1,
        };
        run_front(&app, &[click]).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(100));
        assert!(!wait_java(&app, &window_ids(&app), 1.0), "还在等服务器");
        assert!(!wait_java(&app, &window_ids(&app), 9.0), "上一次读还没返回");
        std::thread::sleep(std::time::Duration::from_secs(4));
        assert!(wait_java(&app, &window_ids(&app), 1.0), "恢复后照常可用");
        let after = desktop::elements(&pick(main, &[]).unwrap(), Tables::Skip).unwrap();
        assert!(one.1.contains("慢的回来了"));
        assert!(two.0.lines[1].contains("读回一致"));
        assert_eq!(popup.0.lines[1], "未执行");
        assert!(popup.1.contains("「编码」"));
        assert!(after.iter().any(|e| e.name == "备注" && e.value == "后填"));
    }
}
