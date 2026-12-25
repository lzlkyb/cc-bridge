//! UI Automation 只读：一次 FindAllBuildCache 批量取回整棵子树的属性
//! （第二期探针：Edge 166 个元素 63ms；第零期 Python 逐个读 610 个要 18 秒）。
//! 只读不操作：UIA 的 Invoke / SetValue 会抢前台（第零期结论 1）。

use windows::core::BSTR;
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::UI::Accessibility::*;

use super::{Elem, Rect};

/// 密码框单独标出来：上层按类型名里的 password 拒绝填写。
const PASSWORD: &str = "password edit";

/// 下标 = ControlType − 50000。
const KINDS: [&str; 41] = [
    "button",
    "calendar",
    "check box",
    "combo box",
    "edit",
    "hyperlink",
    "image",
    "list item",
    "list",
    "menu",
    "menu bar",
    "menu item",
    "progress bar",
    "radio button",
    "scroll bar",
    "slider",
    "spinner",
    "status bar",
    "tab",
    "tab item",
    "text",
    "tool bar",
    "tool tip",
    "tree",
    "tree item",
    "custom",
    "group",
    "thumb",
    "data grid",
    "data item",
    "document",
    "split button",
    "window",
    "pane",
    "header",
    "header item",
    "table",
    "title bar",
    "separator",
    "semantic zoom",
    "app bar",
];
/// 能操作的控件不论有没有名字都列；其余只列有名字的文字和图片，面板、分组之类的容器不列。
const ACTIONABLE: &[&str] = &[
    "button",
    "check box",
    "combo box",
    "edit",
    PASSWORD,
    "hyperlink",
    "list item",
    "menu item",
    "radio button",
    "slider",
    "spinner",
    "tab item",
    "tree item",
    "data item",
    "split button",
    "header item",
];

/// 当前焦点是不是密码框。查不到（程序不提供）当作不是。
pub fn password_focused() -> bool {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        CoCreateInstance::<_, IUIAutomation>(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
            .and_then(|a| a.GetFocusedElement())
            .and_then(|e| e.CurrentIsPassword())
            .is_ok_and(|b| b.as_bool())
    }
}

pub fn read(h: HWND) -> Result<Vec<Elem>, String> {
    let err = |e: windows::core::Error| format!("UI Automation 读取失败：{e}");
    unsafe {
        // 在 tokio 的阻塞线程里跑，重复初始化只返回 S_FALSE
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let a: IUIAutomation =
            CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).map_err(err)?;
        let cache = a.CreateCacheRequest().map_err(err)?;
        for p in [
            UIA_NamePropertyId,
            UIA_ControlTypePropertyId,
            UIA_BoundingRectanglePropertyId,
            UIA_IsOffscreenPropertyId,
            UIA_ValueValuePropertyId,
            UIA_IsPasswordPropertyId,
            UIA_IsEnabledPropertyId,
            UIA_ValueIsReadOnlyPropertyId,
            UIA_ToggleToggleStatePropertyId,
            UIA_SelectionItemIsSelectedPropertyId,
        ] {
            cache.AddProperty(p).map_err(err)?;
        }
        // 只要属性快照，不持有远端元素引用
        cache
            .SetAutomationElementMode(AutomationElementMode_None)
            .map_err(err)?;
        let cond = a.ControlViewCondition().map_err(err)?;
        let all = a
            .ElementFromHandle(h)
            .map_err(err)?
            .FindAllBuildCache(TreeScope_Subtree, &cond, &cache)
            .map_err(err)?;
        let mut out: Vec<Elem> = Vec::new();
        // 标题栏、滚动条的位置：里面的按钮是窗口自带的
        let mut bars: Vec<Rect> = vec![];
        for i in 0..all.Length().map_err(err)? {
            let Ok(x) = all.GetElement(i) else { continue };
            let t = x.CachedControlType().map(|t| t.0).unwrap_or(0);
            let kind = usize::try_from(t - 50000)
                .ok()
                .and_then(|i| KINDS.get(i))
                .copied()
                .unwrap_or("other");
            let secret = x.CachedIsPassword().is_ok_and(|b| b.as_bool());
            // 记事本的正文是可编辑的 document；网页、Word 的 document 只读或不提供值，不算输入框
            let editable = kind == "document"
                && x.GetCachedPropertyValueEx(UIA_ValueIsReadOnlyPropertyId, true)
                    .is_ok_and(|v| bool::try_from(&v).is_ok_and(|read_only| !read_only));
            let kind = match kind {
                _ if secret => PASSWORD,
                _ if editable => "edit",
                k => k,
            };
            let name = x.CachedName().map(|s| s.to_string()).unwrap_or_default();
            let r = x.CachedBoundingRectangle().unwrap_or_default();
            let offscreen = x.CachedIsOffscreen().map(|b| b.as_bool()).unwrap_or(true);
            if offscreen || r.right <= r.left || r.bottom <= r.top {
                continue;
            }
            let rect = Rect {
                x: r.left,
                y: r.top,
                w: r.right - r.left,
                h: r.bottom - r.top,
            };
            if matches!(kind, "title bar" | "scroll bar") {
                bars.push(rect);
            }
            if !ACTIONABLE.contains(&kind) && (name.is_empty() || !matches!(kind, "text" | "image"))
            {
                continue;
            }
            let value = x
                .GetCachedPropertyValue(UIA_ValueValuePropertyId)
                .ok()
                .and_then(|v| BSTR::try_from(&v).ok())
                .map(|s| s.to_string())
                .unwrap_or_default();
            // 不支持这项的控件要认得出来，所以不要默认值（默认值会把它们都报成「未勾选」）
            let num = |p| {
                let v = x.GetCachedPropertyValueEx(p, true).ok()?;
                i32::try_from(&v).ok()
            };
            let yes = |p| {
                let v = x.GetCachedPropertyValueEx(p, true).ok()?;
                bool::try_from(&v).ok()
            };
            let state = state(
                kind,
                num(UIA_ToggleToggleStatePropertyId),
                yes(UIA_SelectionItemIsSelectedPropertyId),
                yes(UIA_ValueIsReadOnlyPropertyId) == Some(true),
                yes(UIA_IsEnabledPropertyId) == Some(false),
            );
            out.push(Elem {
                kind: kind.into(),
                name,
                value,
                state,
                chrome: false,
                rect,
            });
        }
        // 屏幕缩放时按钮会比标题栏多出一两个像素，不能要求完全包含
        let area = |r: Rect| r.w as i64 * r.h as i64;
        for e in &mut out {
            let inside = |b: &Rect| e.rect.intersect(b).map_or(0, area) * 10 >= area(e.rect) * 8;
            e.chrome = bars.iter().any(inside);
        }
        Ok(out)
    }
}

fn state(
    kind: &str,
    toggle: Option<i32>,
    selected: Option<bool>,
    read_only: bool,
    disabled: bool,
) -> String {
    let mut v = vec![];
    match (toggle, kind) {
        (Some(1), "button") => v.push("已按下"),
        (Some(_), "button") => {}
        (Some(1), _) => v.push("已勾选"),
        (Some(0), _) => v.push("未勾选"),
        (Some(_), _) => v.push("部分勾选"),
        (None, "radio button") => v.push(if selected == Some(true) {
            "已勾选"
        } else {
            "未勾选"
        }),
        (None, _) if selected == Some(true) => v.push("选中"),
        _ => {}
    }
    if disabled {
        v.push("禁用");
    } else if read_only && kind == "edit" {
        v.push("只读");
    }
    v.join(" ")
}

#[cfg(test)]
mod tests {
    use super::state;

    #[test]
    fn states_are_only_written_when_they_say_something() {
        assert_eq!(state("check box", Some(1), None, false, false), "已勾选");
        assert_eq!(
            state("check box", Some(0), None, false, true),
            "未勾选 禁用"
        );
        assert_eq!(state("button", None, None, false, false), "");
        assert_eq!(state("button", Some(0), None, false, false), "");
        assert_eq!(state("tab item", None, Some(true), false, false), "选中");
        assert_eq!(state("tab item", None, Some(false), false, false), "");
        assert_eq!(state("edit", None, None, true, false), "只读");
    }
}
