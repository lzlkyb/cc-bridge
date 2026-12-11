//! macOS 主窗口几何自愈。
//!
//! # 为什么需要它
//!
//! 主窗口是 `decorations: false`，没有系统级「最大化」状态。tao 0.37.2 对这种
//! 窗口的处理是**直接把 frame 写成屏幕的可见区域**，而不是走 AppKit 的 `zoom:`：
//!
//! ```text
//! tao-0.37.2/src/platform_impl/macos/util/async.rs:180-195
//!   if Resizable && Titled { ns_window.zoom(None) }      // 有标题栏，走系统
//!   else { setFrame_display_animate(NSScreen.visibleFrame) }  // 无边框，硬设
//! ```
//!
//! 而 `is_maximized()` 对无边框窗口只能比较「frame 尺寸 == visibleFrame 尺寸」
//! （`tao-0.37.2/.../window.rs:960-966`）。`visibleFrame` 会随 Dock 显隐、菜单栏、
//! 台前调度、显示器配置变化而变（Apple 文档明确要求不要缓存），这个比对就会翻成
//! false —— 于是「当前是最大化」这个事实在上层彻底丢失。
//!
//! 用户能看到的结果：点右上角最大化 → 窗口铺满 → 切到别的应用再回来 → 窗口比
//! 工作区还大，自绘标题栏的三个按钮被推出屏幕右上角，点不到「还原」。
//!
//! # 这里的做法
//!
//! 在 `Resized` / `Focused(true)` 之后复核一次几何：尺寸超出工作区就夹回工作区，
//! 整块跑出工作区就居中拉回。**只做「收」，不做「摆」**——正常尺寸的窗口即使贴着
//! 边缘也不动，避免抢用户正在做的拖拽。
//!
//! ## 为什么「铺满态归位」只在焦点回来时做
//!
//! 「尺寸正好等于工作区、位置却偏了」这一类必须单独处理（见 [`clamp_rect`] 第 1
//! 条），但它的修正动作是**移动窗口**，而 `Resized` 恰恰是窗口几何最不稳定的时刻
//! ——拖边框、系统换屏、台前调度收缩全在这条路上，此刻挪窗口会跟用户/系统的操作
//! 抢方向盘。焦点回来则不同：那一刻用户没有在操作窗口几何，系统刚把窗口摆歪，
//! 正是该纠正的时候。
//!
//! 于是按触发来源分流（[`Trigger`]）：
//!
//! | 触发 | 尺寸超标 | 铺满但偏移 | 整块跑丢 |
//! |---|---|---|---|
//! | `Resize` | 收 | **不动** | 救 |
//! | `Focus`  | 收 | 摆回原点 | 救 |
//!
//! 缺的那一格不会漏：铺满态被摆歪的路径（切应用回来、台前调度、Space 切换）都会
//! 让窗口重新获得焦点，必然走到 `Focus`。
//!
//! 夹取逻辑是纯函数 [`clamp_rect`]，全平台编译、可单测；只有 [`guard`] 是 macOS
//! 专属（它要读 `Monitor::work_area()`，也就是 `NSScreen.visibleFrame`）。
//!
//! # 为什么不靠「连续两次观测一致」判断停稳
//!
//! 那个判定在真实事件流下**永不成立**：一次尺寸变更通常只产生一个 `Resized`，
//! 尺寸一变就不再与上一次相等。2026-12-03 的 CI 把它抓了出来（1024x768 的屏上
//! 应用以 1280x840 启动，比屏幕还大，guard 全程没动过手）。现在改成时间意义上的
//! 静置窗口，见 [`guard`]。

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

/// 物理像素矩形（屏幕坐标）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl Rect {
    fn right(&self) -> i64 {
        self.x as i64 + self.width as i64
    }

    fn bottom(&self) -> i64 {
        self.y as i64 + self.height as i64
    }
}

/// 两个矩形是否有重叠（边缘相接不算重叠）。
fn intersects(a: Rect, b: Rect) -> bool {
    // 括号是必需的：`a.x as i64 < ...` 会被解析成 turbofish 的起点。
    (a.x as i64) < b.right()
        && (b.x as i64) < a.right()
        && (a.y as i64) < b.bottom()
        && (b.y as i64) < a.bottom()
}

/// 在工作区内居中摆放（只用于「整块跑丢」的兜底）。
fn centered(width: u32, height: u32, area: Rect) -> Rect {
    let x = area.x as i64 + (area.width as i64 - width as i64) / 2;
    let y = area.y as i64 + (area.height as i64 - height as i64) / 2;
    Rect {
        x: x as i32,
        y: y as i32,
        width,
        height,
    }
}

/// 复核触发来源。决定「铺满但偏移」这一格要不要动手（见模块头注释的表格）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Trigger {
    /// 窗口尺寸刚变化：拖边框、系统改 frame、点最大化。
    Resize,
    /// 焦点回到主窗口：切应用回来、台前调度、切换 Space。
    Focus,
}

impl Trigger {
    /// 是否要「等窗口先静下来」再动手（见 [`guard`] 的静置窗口）。
    ///
    /// 只对 `Resize` 要求：拖动边框与全屏动画期间尺寸每帧都在变，此时写入会打断
    /// 动画。`Focus` 不能等——切应用回来可能只有这一个事件，也没有后续事件能证明
    /// 「已经静下来」，必须当场修。
    fn needs_settle(self) -> bool {
        matches!(self, Trigger::Resize)
    }

    /// 是否允许把「铺满工作区但位置偏了」的窗口摆回工作区原点。
    ///
    /// 只有 `Focus` 允许。`Resize` 期间用户可能正在拖边框 / 系统正在换屏，此时
    /// 移动窗口会跟正在进行的操作打架；而且那种场景下尺寸本身就在变，铺满这一
    /// 格基本不会命中，让出这一格几乎不损失覆盖。
    fn allow_snap(self) -> bool {
        matches!(self, Trigger::Focus)
    }
}

/// 把窗口矩形夹回工作区；**已经合法时返回 `None`**（调用方据此跳过写入）。
///
/// 三条规则，按顺序：
/// 1. 尺寸铺满工作区（最大化态）但位置没贴合 → 摆回工作区左上角
///    （仅 `allow_snap` 为真时；理由见 [`Trigger::allow_snap`]）；
/// 2. 尺寸超出工作区 → 缩到工作区尺寸，并把右下角压回工作区内；
/// 3. 尺寸合法但整块与工作区不相交 → 居中拉回。
///
/// 为什么第 1 条必须单独列：最大化态的尺寸本来就等于工作区，只要位置偏出一点，
/// 右边和底部就一起溢出——而自绘标题栏的三个按钮正在右上角。这种情况尺寸检查
/// 完全看不出来，`intersects` 又会判成「还看得见」而放过，于是按钮永远点不到。
///
/// 为什么不担心第 1 条打断用户：一个恰好铺满工作区的窗口被拖偏，用户拿到的仍是
/// 「铺满」这个唯一合理的结果；而且尺寸变了会立刻退出这条规则。真正会打架的是
/// 「拖动过程中」——所以这一条被 `allow_snap` 限定在焦点事件上。
///
/// 为什么第 3 条只在「完全不相交」时触发：窗口被拖到屏幕边缘、甚至一多半在屏外，
/// 都是用户有意的操作（macOS 也允许），把它拽回中间会打断人。只有整块看不见
/// （拔掉外接屏后窗口留在已消失的坐标上）才必须救。
pub fn clamp_rect(rect: Rect, area: Rect, allow_snap: bool) -> Option<Rect> {
    /// 铺满判定容差（物理像素）。tao 写的是 visibleFrame 原值，理论上精确相等，
    /// 留 2px 只为吸收取整误差。
    const FILL_TOL: u32 = 2;

    let too_wide = rect.width > area.width;
    let too_tall = rect.height > area.height;

    if !too_wide && !too_tall {
        if allow_snap {
            // 铺满工作区 = 用户认知里的「最大化」，位置必须与工作区原点重合
            let fills = rect.width.abs_diff(area.width) <= FILL_TOL
                && rect.height.abs_diff(area.height) <= FILL_TOL;
            if fills && (rect.x != area.x || rect.y != area.y) {
                return Some(Rect {
                    x: area.x,
                    y: area.y,
                    width: rect.width,
                    height: rect.height,
                });
            }
        }
        if intersects(rect, area) {
            return None;
        }
        return Some(centered(rect.width, rect.height, area));
    }

    let width = rect.width.min(area.width);
    let height = rect.height.min(area.height);
    let mut x = rect.x;
    let mut y = rect.y;

    // 右下角不得越过工作区边界（这是「按钮被推出屏幕」的直接原因）
    if x as i64 + width as i64 > area.right() {
        x = (area.right() - width as i64) as i32;
    }
    if y as i64 + height as i64 > area.bottom() {
        y = (area.bottom() - height as i64) as i32;
    }
    // 左上角不得早于工作区原点（否则标题栏跑到菜单栏下面）
    if x < area.x {
        x = area.x;
    }
    if y < area.y {
        y = area.y;
    }

    Some(Rect {
        x,
        y,
        width,
        height,
    })
}

/// 静置窗口：最后一次 `Resized` 之后多久没有新事件，才认为尺寸停下来了。
///
/// 取 400ms：macOS 的窗口动画（全屏进出、台前调度）通常在 250~300ms 内结束，
/// 留一档余量，避免动画刚结束就写尺寸导致画面回弹。
const SETTLE: std::time::Duration = std::time::Duration::from_millis(400);

/// 每次 `Resized` 自增，静置线程用它判断「等的时候有没有又来事件」。
static SETTLE_GEN: AtomicU64 = AtomicU64::new(0);

/// 是否已经有一个静置线程在等。避免一次拖拽里几百个事件各起一个线程。
static SETTLE_PENDING: AtomicBool = AtomicBool::new(false);

/// 静置循环：一个静置窗口里没有新事件才算停稳，否则再等一个窗口。
///
/// 抽成带注入的函数是为了能单测「一直有事件就永远不动手」这个关键行为——
/// 用假时钟推进代次，不真的 sleep。返回最终停稳时的代次。
fn wait_until_quiet<W: FnMut(), G: Fn() -> u64>(mut wait: W, gen: G) -> u64 {
    loop {
        let seen = gen();
        wait();
        if gen() == seen {
            return seen;
        }
    }
}

/// 复核并修正主窗口几何（**只由 macOS 调用**，见 `main.rs` 的 `cfg`）。
///
/// 由 `main.rs` 的 `on_window_event` 在 `Resized` 与 `Focused(true)` 上调用，
/// 两者传不同的 [`Trigger`]（行为差异见模块头注释）。只处理 `main` 窗口（调用方
/// 判断），只读 tauri 的 `current_monitor().work_area()`——它在 macOS 上就是
/// `NSScreen.visibleFrame`（见
/// `tauri-runtime-wry/src/monitor/macos.rs:8-28`），不需要写 objc。
///
/// 这里**故意不加 `cfg(target_os = "macos")`**：整个函数只用到跨平台 API，让它
/// 在 Windows 上也参与编译，才能在推上 mac CI 之前就发现类型/签名错误。Windows
/// 上它不会被任何地方调用（调用点有 `cfg` 保护），零运行时影响。
///
/// 尺寸一律走**物理像素**：`outer_size()` / `work_area()` 都是物理量，中间插一层
/// 逻辑像素换算（除 scale 再乘回去）只会在奇怪 scale（1.5 / 1.75）下丢 1~2px，
/// 让「刚好夹到工作区」的结果又溢出去。
///
/// # 为什么要静置，而不是「连续两次观测一致」
///
/// 早期版本要求「连续两次 Resized 观察到完全相同的 rect」才动手，结果 `Resize`
/// 这条路径**事实上永不触发**：一次尺寸变更通常只产生一个事件，尺寸一变就不再
/// 相等，于是永远等不到第二次。2026-12-03 的 CI 实测到了这一点 —— 应用在
/// 1024x768 的屏上以 1280x840 启动（比屏幕还大），guard 全程没动过手。
///
/// 换成时间意义上的「静置」：事件还在来就说明没停，等 400ms 没有新事件才动手。
/// 拖拽与动画期间持续有事件 ⇒ 一直被推迟；动画结束后 `is_fullscreen()` 已经
/// 置位 ⇒ 在 [`guard_now`] 里被挡掉。一次性 resize（换屏、AX/脚本改尺寸、
/// 程序设尺寸）也能被覆盖到。
pub fn guard(window: &tauri::Window, trigger: Trigger) {
    if !trigger.needs_settle() {
        guard_now(window, trigger);
        return;
    }

    SETTLE_GEN.fetch_add(1, Ordering::SeqCst);
    // 已经有线程在等了：它每轮都会重新读 GEN，所以它会把这次事件也算进去。
    if SETTLE_PENDING.swap(true, Ordering::SeqCst) {
        return;
    }

    let win = window.clone();
    std::thread::spawn(move || {
        wait_until_quiet(
            || std::thread::sleep(SETTLE),
            || SETTLE_GEN.load(Ordering::SeqCst),
        );
        // 先放掉「有人在等」再去修：修的过程中若又来事件，会另起一个线程跟进，
        // 而 guard_now 本来就是读当前现场再判断，重复一次不会写出错误结果。
        SETTLE_PENDING.store(false, Ordering::SeqCst);
        guard_now(&win, Trigger::Resize);
    });
}

/// [`guard`] 的同步主体：读现场、判定、写入。`Focus` 直接走这里。
fn guard_now(window: &tauri::Window, trigger: Trigger) {
    use std::sync::Mutex;
    use std::time::{Duration, Instant};
    use tauri::{PhysicalPosition, PhysicalSize};

    // 🔴 全屏必须最先排除，且**不能**靠尺寸去推断。
    //
    // 全屏时窗口 frame 覆盖整个屏幕（含菜单栏与 Dock 区域），必然大于
    // `work_area()`，于是下面每条规则都会命中，结果是刚进全屏就被夹回工作区、
    // 表现为「按了 Ctrl+Cmd+F 闪一下就退出来」。菜单项来自 tauri 的默认菜单
    // （`Menu::default` 的 View 子菜单里有 `PredefinedMenuItem::fullscreen`），
    // 我们没关 `enable_macos_default_menu`，所以这条路径在 mac 上是通的。
    #[cfg(target_os = "macos")]
    if !crate::mac_window::is_windowed() {
        return;
    }
    if window.is_fullscreen().unwrap_or(false) {
        return;
    }

    /// 防抖：`set_size` / `set_position` 自己又会触发 `Resized`，不挡住会自激。
    ///
    /// 300ms 的依据：写入之后窗口已经合法，下一次 `clamp_rect` 会返回 `None`，
    /// 所以冷却只用于兜住「写入没生效、系统反复报同一个越界」的极端情况。
    ///
    /// 🔴 冷却**只在真的要写入时才占用**（见下面 `is_cooling` 的调用位置）。
    /// 早期版本在函数一进来就写时间戳，等于每次纯检查也会上锁：切应用回来时
    /// `Focused(true)` 与紧随其后的 `Resized` 只隔几毫秒，第二个事件会被自己
    /// 前一个的冷却吞掉 —— 而真正需要修正的往往是第二个。
    const DEBOUNCE: Duration = Duration::from_millis(300);

    static LAST: Mutex<Option<Instant>> = Mutex::new(None);

    let is_cooling = || match LAST.lock() {
        Ok(slot) => (*slot).is_some_and(|prev| prev.elapsed() < DEBOUNCE),
        Err(poison) => (*poison.into_inner()).is_some_and(|prev| prev.elapsed() < DEBOUNCE),
    };
    let stamp = || match LAST.lock() {
        Ok(mut slot) => *slot = Some(Instant::now()),
        Err(poison) => *poison.into_inner() = Some(Instant::now()),
    };

    let work_area = |monitor: tauri::window::Monitor| {
        let area = monitor.work_area();
        (area.size.width != 0 && area.size.height != 0).then_some(Rect {
            x: area.position.x,
            y: area.position.y,
            width: area.size.width,
            height: area.size.height,
        })
    };
    // Unplugging a display can leave AppKit without a current screen for this window.
    let Some(area_rect) = window
        .current_monitor()
        .ok()
        .flatten()
        .and_then(work_area)
        .or_else(|| window.primary_monitor().ok().flatten().and_then(work_area))
    else {
        return;
    };

    // `outer_size` 是 frame（含边框），而 tauri 的 `set_size` 在 macOS 上落到
    // `setContentSize:`（content）。无边框窗口两者通常相等，但只要差 1px，
    // 「按 frame 算目标、按 content 去写」就会写出一个仍然超标的 frame ——
    // 下一次事件再夹再写，变成每 300ms 一次的无限微调（画面会抖）。
    // 所以先量出这个差额，写入时减掉，让**最终 frame** 精确落在工作区内。
    let (Ok(outer), Ok(inner), Ok(pos)) = (
        window.outer_size(),
        window.inner_size(),
        window.outer_position(),
    ) else {
        return;
    };
    let chrome_w = outer.width.saturating_sub(inner.width);
    let chrome_h = outer.height.saturating_sub(inner.height);

    let rect = Rect {
        x: pos.x,
        y: pos.y,
        width: outer.width,
        height: outer.height,
    };

    let Some(fixed) = clamp_rect(rect, area_rect, trigger.allow_snap()) else {
        return;
    };

    // 只有真的要写才占用冷却窗口：纯检查不该影响后续事件。
    #[cfg(target_os = "macos")]
    if !crate::mac_window::is_windowed() {
        return;
    }
    if is_cooling() {
        return;
    }
    stamp();

    log::info!(
        "主窗口越出工作区（{trigger:?}），夹回：{rect:?} -> {fixed:?}（工作区 {area_rect:?}）"
    );
    let _ = window.set_size(PhysicalSize::new(
        fixed.width.saturating_sub(chrome_w),
        fixed.height.saturating_sub(chrome_h),
    ));
    let _ = window.set_position(PhysicalPosition::new(fixed.x, fixed.y));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_normal_window_larger_than_the_new_display_in_both_dimensions_is_recovered() {
        let old_frame = Rect {
            x: 1350,
            y: -100,
            width: 1440,
            height: 900,
        };
        let smaller_work_area = Rect {
            x: 0,
            y: 25,
            width: 1280,
            height: 723,
        };
        assert_eq!(
            clamp_rect(old_frame, smaller_work_area, false),
            Some(smaller_work_area)
        );
    }

    /// 典型 14 寸 MacBook：菜单栏 25pt、Dock 在下方。
    const AREA: Rect = Rect {
        x: 0,
        y: 25,
        width: 1440,
        height: 775,
    };

    #[test]
    fn inside_work_area_is_untouched() {
        let rect = Rect {
            x: 100,
            y: 100,
            width: 800,
            height: 600,
        };
        assert_eq!(clamp_rect(rect, AREA, true), None);
    }

    #[test]
    fn exactly_work_area_is_untouched() {
        // 最大化后的状态：四条边都贴住工作区。它不能被当成「越界」再修一次，
        // 否则每次切应用回来都会重复 set_size，画面会抖。
        assert_eq!(clamp_rect(AREA, AREA, true), None);
    }

    #[test]
    fn wider_than_work_area_is_shrunk_and_pulled_left() {
        // 线上复现值：整屏 1440 逻辑宽 + 取整误差，右侧溢出
        let rect = Rect {
            x: 0,
            y: 25,
            width: 1443,
            height: 775,
        };
        let fixed = clamp_rect(rect, AREA, true).expect("应当修正");
        assert_eq!(fixed.width, 1440);
        assert_eq!(fixed.height, 775);
        assert_eq!(fixed.x, 0);
        assert_eq!(fixed.y, 25);
    }

    #[test]
    fn taller_than_work_area_is_pulled_up() {
        // 窗口原本贴底，高度超出后底部（含 Dock）被盖住，标题栏按钮点不到
        let rect = Rect {
            x: 100,
            y: 200,
            width: 1000,
            height: 800,
        };
        let fixed = clamp_rect(rect, AREA, true).expect("应当修正");
        assert_eq!(fixed.height, 775);
        assert_eq!(fixed.y, 25);
        assert_eq!(fixed.x, 100, "宽度没超，横向位置不该被动");
    }

    #[test]
    fn oversize_both_axes_is_clamped_to_area() {
        let rect = Rect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1200,
        };
        let fixed = clamp_rect(rect, AREA, true).expect("应当修正");
        assert_eq!(fixed.width, 1440);
        assert_eq!(fixed.height, 775);
        assert_eq!((fixed.x, fixed.y), (0, 25));
    }

    #[test]
    fn fully_offscreen_is_centered() {
        // 拔掉外接屏后窗口留在已消失的坐标上
        let rect = Rect {
            x: 3000,
            y: 2000,
            width: 800,
            height: 600,
        };
        let fixed = clamp_rect(rect, AREA, true).expect("应当拉回");
        assert_eq!(fixed.width, 800);
        assert_eq!(fixed.height, 600);
        assert_eq!(fixed.x, (1440 - 800) / 2);
        assert_eq!(fixed.y, 25 + (775 - 600) / 2);
    }

    #[test]
    fn partially_offscreen_but_visible_is_left_alone() {
        // 用户故意拖到左边露出半截：看得见就不抢
        let rect = Rect {
            x: -400,
            y: 100,
            width: 800,
            height: 600,
        };
        assert_eq!(clamp_rect(rect, AREA, true), None);
    }

    #[test]
    fn negative_origin_monitor_is_not_treated_as_overflow() {
        // 副屏在主屏左侧时原点为负，工作区与窗口都在负坐标里
        let area = Rect {
            x: -1512,
            y: 0,
            width: 1512,
            height: 900,
        };
        let rect = Rect {
            x: -1512,
            y: 0,
            width: 1512,
            height: 900,
        };
        assert_eq!(clamp_rect(rect, area, true), None);
    }

    #[test]
    fn fills_work_area_but_offset_is_snapped_back() {
        // 用户报的那一类：尺寸正好等于工作区（tao 的就是 visibleFrame 原值），
        // 但被系统平移了一段 —— 尺寸检查完全看不出来，右边和底部却一起溢出，
        // 右上角的自绘按钮点不到。只在焦点回来（`allow_snap = true`）时修。
        let rect = Rect {
            x: -60,
            y: 25,
            width: 1440,
            height: 775,
        };
        let fixed = clamp_rect(rect, AREA, true).expect("铺满态必须摆回工作区原点");
        assert_eq!((fixed.x, fixed.y), (0, 25));
        assert_eq!((fixed.width, fixed.height), (1440, 775));
    }

    #[test]
    fn filled_but_offset_is_left_alone_on_resize() {
        // 同一个矩形，`Resize` 路径必须一点都不动：拖边框、换屏、台前调度收缩
        // 全挤在这条事件上，此刻挪窗口等于跟用户/系统抢方向盘。
        let rect = Rect {
            x: -60,
            y: 25,
            width: 1440,
            height: 775,
        };
        assert_eq!(clamp_rect(rect, AREA, false), None);
    }

    #[test]
    fn oversize_is_shrunk_even_without_snap() {
        // 尺寸类的修正两条路径都要做：它只是把溢出部分收回来，不会让窗口整体
        // 跳位，也就没有「抢方向盘」的问题。
        let rect = Rect {
            x: 0,
            y: 25,
            width: 1600,
            height: 900,
        };
        let fixed = clamp_rect(rect, AREA, false).expect("Resize 也必须收尺寸");
        assert_eq!((fixed.width, fixed.height), (1440, 775));
    }

    #[test]
    fn offscreen_is_still_rescued_without_snap() {
        // 整块跑丢（拔掉外接屏后留在已消失的坐标）必须不分触发来源都救，
        // 否则窗口再也找不回来。
        let rect = Rect {
            x: 3000,
            y: 2000,
            width: 800,
            height: 600,
        };
        let fixed = clamp_rect(rect, AREA, false).expect("整块不可见必须拉回");
        assert_eq!((fixed.width, fixed.height), (800, 600));
        assert_eq!(fixed.x, (1440 - 800) / 2);
    }

    #[test]
    fn trigger_separates_resize_from_focus() {
        // 两个开关的语义锁在这里：`Resize` 要静置、不摆位；`Focus` 不静置、可以
        // 摆位。方向被改反（比如给 Focus 也加上静置）这里立刻红。
        assert!(Trigger::Resize.needs_settle());
        assert!(!Trigger::Resize.allow_snap());
        assert!(!Trigger::Focus.needs_settle());
        assert!(Trigger::Focus.allow_snap());
    }

    #[test]
    fn settle_keeps_waiting_while_events_keep_coming() {
        // 拖拽/全屏动画期间事件连续到来 ⇒ 必须一直推迟，不能「等一次就动手」。
        use std::cell::Cell;
        let gen = Cell::new(0u64);
        let ticks = Cell::new(0u32);
        let settled_at = wait_until_quiet(
            || {
                ticks.set(ticks.get() + 1);
                // 前三个静置窗口里都还有新事件
                if ticks.get() <= 3 {
                    gen.set(gen.get() + 1);
                }
            },
            || gen.get(),
        );
        assert_eq!(ticks.get(), 4, "必须等到第一个真正安静的窗口");
        assert_eq!(settled_at, 3);
    }

    #[test]
    fn settle_returns_in_one_window_when_already_quiet() {
        use std::cell::Cell;
        let gen = Cell::new(7u64);
        let ticks = Cell::new(0u32);
        let settled_at = wait_until_quiet(|| ticks.set(ticks.get() + 1), || gen.get());
        assert_eq!(ticks.get(), 1, "已经安静就不该多等");
        assert_eq!(settled_at, 7);
    }

    #[test]
    fn settle_window_outlasts_a_macos_window_animation() {
        // macOS 的窗口/全屏动画在 250~300ms 内结束。静置窗口短于它的话，动画刚
        // 结束就被写入尺寸，画面会回弹一次。这里只锁下限，不锁具体值。
        assert!(
            SETTLE >= std::time::Duration::from_millis(350),
            "静置窗口 {SETTLE:?} 太短，盖不住窗口动画"
        );
    }

    #[test]
    fn nearly_filling_but_visibly_smaller_is_left_alone() {
        // 差得明显就不是最大化态（用户手动调的尺寸），位置怎么放都别管
        let rect = Rect {
            x: 200,
            y: 100,
            width: 1200,
            height: 700,
        };
        assert_eq!(clamp_rect(rect, AREA, true), None);
    }

    #[test]
    fn one_pixel_overflow_is_still_corrected() {
        // 不做容差：超 1px 也是超，宁可多修一次也不能让按钮卡在屏幕外
        let rect = Rect {
            x: 0,
            y: 25,
            width: 1441,
            height: 775,
        };
        let fixed = clamp_rect(rect, AREA, true).expect("应当修正");
        assert_eq!(fixed.width, 1440);
        assert_eq!(fixed.x, 0);
    }
}
