//! 屏幕提示层：标出 AI 正在操作的窗口和点击的位置。
//!
//! 前台操作（占用用户鼠标）：窗口四周一圈细光边，底部一条提示，点击处一圈光环。
//! 后台操作：只画一个 AI 自己的光标，滑过去点一下。
//!
//! 所有窗口都在一条专用线程里，操作不等动画。窗口置顶、鼠标点得穿、不抢焦点、不进截图。
//! 画不出来只是少了提示，不影响操作，所以这里的失败都不上报。

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender, TryRecvError};
use std::sync::{Once, OnceLock};
use std::time::{Duration, Instant};

use windows::core::w;
use windows::Win32::Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Dwm::DwmExtendFrameIntoClientArea;
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Controls::MARGINS;
use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
use windows::Win32::UI::WindowsAndMessaging::*;

use super::win::{frame, monitor_dpi};
use super::Rect;

const GLOW: [u8; 3] = [99, 102, 241];
const TEXT: [(&str, [u8; 3]); 2] = [
    ("AI 正在操作", [243, 245, 250]),
    ("动一下鼠标就停", [174, 182, 200]),
];
/// 做完后再留一会儿：下一步紧接着来时接着用，不会一闪一闪。
const LINGER: f32 = 1.5;
const FADE_IN: f32 = 0.15;
const FADE_OUT: f32 = 0.3;
/// 光边往里渐隐的宽度
const BAND: f32 = 20.0;
/// 光标画布的边长，以及箭头尖在里面的位置（四周要留地方给光晕）
const CURSOR: f32 = 52.0;
const TIP: f32 = 13.0;
const WAVE: f32 = 60.0;

// ---------- 画图：按到轮廓的距离逐像素算颜色，边缘才圆滑 ----------

/// 预乘透明度的颜色（0 到 1）。
#[derive(Clone, Copy, Default)]
struct Px([f32; 4]);

impl Px {
    fn new(c: [u8; 3], a: f32) -> Px {
        let v = |i: usize| c[i] as f32 / 255.0 * a;
        Px([v(0), v(1), v(2), a])
    }

    fn under(self, top: Px) -> Px {
        let mut v = self.0;
        for (x, t) in v.iter_mut().zip(top.0) {
            *x = t + *x * (1.0 - top.0[3]);
        }
        Px(v)
    }

    fn bgra(self) -> u32 {
        let v = |i: usize| (self.0[i].clamp(0.0, 1.0) * 255.0 + 0.5) as u32;
        v(3) << 24 | v(0) << 16 | v(1) << 8 | v(2)
    }
}

struct Canvas {
    w: i32,
    h: i32,
    px: Vec<u32>,
}

impl Canvas {
    /// `f` 收到的是像素中心除以 `s`（屏幕缩放）后的坐标。
    fn draw(w: i32, h: i32, s: f32, f: impl Fn(f32, f32) -> Px) -> Canvas {
        let at = |v: i32| (v as f32 + 0.5) / s;
        let px = (0..h)
            .flat_map(|y| (0..w).map(move |x| (x, y)))
            .map(|(x, y)| f(at(x), at(y)).bgra())
            .collect();
        Canvas { w, h, px }
    }
}

/// 距离小于 0 的部分涂满，边缘过渡一个屏幕像素。
fn cover(d: f32, s: f32) -> f32 {
    (0.5 - d * s).clamp(0.0, 1.0)
}

/// 离轮廓越远越淡，`d` = 0 处是一半。
fn soft(d: f32, width: f32) -> f32 {
    1.0 / (1.0 + (d / width).exp())
}

/// 到圆角矩形边的距离，里面是负数。
fn rounded(x: f32, y: f32, w: f32, h: f32, r: f32) -> f32 {
    let q = |v: f32, len: f32| (v - len / 2.0).abs() - len / 2.0 + r;
    let (a, b) = (q(x, w), q(y, h));
    a.max(0.0).hypot(b.max(0.0)) + a.max(b).min(0.0) - r
}

/// 箭头轮廓，尖在原点。四个角（x, y, 圆角）都用曲线磨圆。
fn arrow() -> &'static [(f32, f32)] {
    static A: OnceLock<Vec<(f32, f32)>> = OnceLock::new();
    A.get_or_init(|| {
        const P: [(f32, f32, f32); 4] = [
            (0.0, 0.0, 3.2),
            (22.5, 8.6, 4.2),
            (12.2, 12.2, 3.0),
            (8.6, 22.5, 4.2),
        ];
        let mut out = vec![];
        for (i, &(x, y, r)) in P.iter().enumerate() {
            let toward = |j: usize| {
                let (dx, dy) = (P[j % 4].0 - x, P[j % 4].1 - y);
                let k = r / dx.hypot(dy);
                (x + dx * k, y + dy * k)
            };
            let (a, b) = (toward(i + 3), toward(i + 1));
            for n in 0..=6 {
                let t = n as f32 / 6.0;
                let mix = |a: f32, m: f32, b: f32| {
                    (1.0 - t) * (1.0 - t) * a + 2.0 * t * (1.0 - t) * m + t * t * b
                };
                out.push((mix(a.0, x, b.0), mix(a.1, y, b.1)));
            }
        }
        out
    })
}

/// 到多边形边的距离，里面是负数。
fn polygon(p: &[(f32, f32)], x: f32, y: f32) -> f32 {
    let (mut near, mut inside) = (f32::MAX, false);
    for (i, &(ax, ay)) in p.iter().enumerate() {
        let (bx, by) = p[(i + 1) % p.len()];
        let (dx, dy) = (bx - ax, by - ay);
        let t = ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy).max(1e-6);
        let t = t.clamp(0.0, 1.0);
        near = near.min((ax + dx * t - x).hypot(ay + dy * t - y));
        if (ay > y) != (by > y) && x < ax + (y - ay) / dy * dx {
            inside = !inside;
        }
    }
    if inside {
        -near
    } else {
        near
    }
}

/// AI 光标：靛蓝圆箭头，白描边，光顺着箭头散开。`tilt` 是倾斜弧度，`size` 是缩放。
fn cursor_canvas(s: f32, tilt: f32, size: f32) -> Canvas {
    const STOPS: [[u8; 3]; 3] = [[138, 144, 255], [91, 85, 238], [67, 56, 202]];
    let side = (CURSOR * s).ceil() as i32;
    let (sin, cos) = (-tilt).sin_cos();
    Canvas::draw(side, side, s, |x, y| {
        let (x, y) = ((x - TIP) / size, (y - TIP) / size);
        let (x, y) = (x * cos - y * sin, x * sin + y * cos);
        let d = polygon(arrow(), x, y) * size;
        let shade = polygon(arrow(), x - 0.4, y - 1.4) * size;
        let t = ((x + y) / 34.0).clamp(0.0, 1.0) * 2.0;
        let i = (t as usize).min(1);
        let mix = |c: usize| {
            let (a, b) = (STOPS[i][c] as f32, STOPS[i + 1][c] as f32);
            (a + (b - a) * (t - i as f32)) as u8
        };
        Px::new(GLOW, 0.6 * soft(d - 2.5, 2.2))
            .under(Px::new([11, 16, 48], 0.32 * soft(shade - 1.5, 1.2)))
            .under(Px::new([255; 3], cover(d - 1.8, s)))
            .under(Px::new([mix(0), mix(1), mix(2)], cover(d, s)))
    })
}

/// 点击散开的波纹，`t` 从 0 到 1。`halo`：用户自己的鼠标周围再加一圈光环。
fn wave_canvas(s: f32, t: f32, halo: bool) -> Canvas {
    let side = (WAVE * s).ceil() as i32;
    let grow = 1.0 - (1.0 - t).powi(3);
    let r = 20.0 * (0.25 + grow);
    Canvas::draw(side, side, s, |x, y| {
        let d = (x - WAVE / 2.0).hypot(y - WAVE / 2.0);
        let mut p = Px::default();
        if halo {
            // 中间淡、离中心三分之二处最亮、外缘渐隐
            let k = d / 23.0;
            let a = if k < 0.66 {
                0.06 + 0.24 * ((k - 0.4) / 0.26).clamp(0.0, 1.0)
            } else {
                0.3 * (1.0 - (k - 0.66) / 0.14).clamp(0.0, 1.0)
            };
            p = Px::new(GLOW, a * (1.0 - t));
        }
        let fill = 0.28 * ((d / r - 0.45) / 0.55).clamp(0.0, 1.0) * cover(d - r, s);
        let line = 0.95 * cover((d - r + 0.75).abs() - 0.75, s);
        p.under(Px::new(GLOW, fill.max(line) * (1.0 - t)))
    })
}

/// 窗口四周的光边，切成四条：整窗大小的透明窗口白白占显存。返回各条的位置和画面。
fn edges(r: Rect, s: f32, radius: f32) -> Vec<(Rect, Canvas)> {
    let band = ((BAND * s).ceil() as i32).min(r.w / 2).min(r.h / 2);
    let side = r.h - 2 * band;
    let strip = |x, y, w, h| Rect { x, y, w, h };
    [
        strip(0, 0, r.w, band),
        strip(0, r.h - band, r.w, band),
        strip(0, band, band, side),
        strip(r.w - band, band, band, side),
    ]
    .into_iter()
    .filter(|p| p.w > 0 && p.h > 0)
    .map(|p| {
        let (w, h) = (r.w as f32 / s, r.h as f32 / s);
        let (ox, oy) = (p.x as f32 / s, p.y as f32 / s);
        let canvas = Canvas::draw(p.w, p.h, s, |x, y| {
            let d = rounded(x + ox, y + oy, w, h, radius);
            let fade = (1.0 + d / BAND).clamp(0.0, 1.0);
            let line = 0.9 * cover((d + 0.75).abs() - 0.75, s);
            Px::new(GLOW, (0.42 * fade * fade).max(line) * cover(d, s))
        });
        let at = Rect {
            x: r.x + p.x,
            y: r.y + p.y,
            ..p
        };
        (at, canvas)
    })
    .collect()
}

fn dib(w: i32, h: i32) -> Option<(HBITMAP, *mut u32)> {
    let info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w,
            biHeight: -h,
            biPlanes: 1,
            biBitCount: 32,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut bits = std::ptr::null_mut();
    let bmp = unsafe { CreateDIBSection(None, &info, DIB_RGB_COLORS, &mut bits, None, 0) }.ok()?;
    (!bits.is_null()).then_some((bmp, bits.cast()))
}

/// 把一行字画成透明度图。返回（宽，高，每个像素 0 到 1）。
fn text_mask(text: &str, px: i32) -> Option<(i32, i32, Vec<f32>)> {
    unsafe {
        let dc = CreateCompatibleDC(None);
        let font = CreateFontW(
            -px,
            0,
            0,
            0,
            FW_NORMAL.0 as i32,
            0,
            0,
            0,
            DEFAULT_CHARSET.0 as u32,
            OUT_DEFAULT_PRECIS.0 as u32,
            CLIP_DEFAULT_PRECIS.0 as u32,
            ANTIALIASED_QUALITY.0 as u32,
            0,
            w!("Microsoft YaHei UI"),
        );
        let old_font = SelectObject(dc, font);
        let mut wide: Vec<u16> = text.encode_utf16().collect();
        let mut r = RECT::default();
        DrawTextW(dc, &mut wide, &mut r, DT_CALCRECT | DT_SINGLELINE);
        let (w, h) = (r.right.max(1), r.bottom.max(1));
        let out = dib(w, h).map(|(bmp, bits)| {
            let old = SelectObject(dc, bmp);
            SetTextColor(dc, COLORREF(0xFFFFFF));
            SetBkMode(dc, TRANSPARENT);
            DrawTextW(dc, &mut wide, &mut r, DT_SINGLELINE);
            let _ = GdiFlush();
            let px = std::slice::from_raw_parts(bits, (w * h) as usize)
                .iter()
                .map(|p| (p >> 8 & 255) as f32 / 255.0)
                .collect();
            SelectObject(dc, old);
            let _ = DeleteObject(bmp);
            (w, h, px)
        });
        SelectObject(dc, old_font);
        let _ = DeleteObject(font);
        let _ = DeleteDC(dc);
        out
    }
}

/// 底部的提示条。
fn pill(s: f32) -> Option<Canvas> {
    let px = |v: f32| (v * s).round() as i32;
    let parts: Vec<_> = TEXT
        .iter()
        .map(|(t, c)| Some((text_mask(t, px(12.5))?, *c)))
        .collect::<Option<_>>()?;
    let (pad, dot, gap) = (px(12.0), px(7.0), px(8.0));
    let h = px(30.0);
    let mut x = pad + dot + gap;
    let mut placed = vec![];
    for ((w, th, mask), c) in &parts {
        placed.push((x, (h - th) / 2, *w, *th, mask, *c));
        x += w + gap;
    }
    let w = x - gap + px(14.0);
    Some(Canvas::draw(w, h, 1.0, |fx, fy| {
        let d = rounded(fx, fy, w as f32, h as f32, h as f32 / 2.0);
        let r = dot as f32 / 2.0;
        let from_dot = (fx - pad as f32 - r).hypot(fy - h as f32 / 2.0) - r;
        let mut p = Px::new([24, 27, 38], 0.88 * cover(d, 1.0))
            .under(Px::new([143, 151, 255], cover(from_dot, 1.0)));
        for &(x0, y0, tw, th, mask, c) in &placed {
            let (x, y) = (fx as i32 - x0, fy as i32 - y0);
            if (0..tw).contains(&x) && (0..th).contains(&y) {
                p = p.under(Px::new(c, mask[(y * tw + x) as usize]));
            }
        }
        p
    }))
}

// ---------- 窗口 ----------

thread_local! {
    /// 每个提示窗口当前的画面（位图，宽，高）
    static BITMAPS: RefCell<HashMap<isize, (HBITMAP, i32, i32)>> = RefCell::default();
}

unsafe extern "system" fn on_message(h: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match msg {
        WM_ERASEBKGND => LRESULT(1),
        WM_PAINT => {
            let mut ps = PAINTSTRUCT::default();
            let dc = BeginPaint(h, &mut ps);
            if let Some((bmp, bw, bh)) = BITMAPS.with(|b| b.borrow().get(&h.0).copied()) {
                let mem = CreateCompatibleDC(dc);
                let old = SelectObject(mem, bmp);
                let _ = BitBlt(dc, 0, 0, bw, bh, mem, 0, 0, SRCCOPY);
                SelectObject(mem, old);
                let _ = DeleteDC(mem);
            }
            let _ = EndPaint(h, &ps);
            LRESULT(0)
        }
        _ => DefWindowProcW(h, msg, w, l),
    }
}

struct Layer(HWND);

impl Layer {
    /// 一开始完全透明。
    fn new(r: Rect, canvas: Canvas) -> Option<Layer> {
        static CLASS: Once = Once::new();
        unsafe {
            let module = GetModuleHandleW(None)
                .map(|h| HINSTANCE(h.0))
                .unwrap_or_default();
            CLASS.call_once(|| {
                RegisterClassW(&WNDCLASSW {
                    lpfnWndProc: Some(on_message),
                    hInstance: module,
                    lpszClassName: w!("CcBridgeOverlay"),
                    ..Default::default()
                });
            });
            let h = CreateWindowExW(
                WS_EX_LAYERED
                    | WS_EX_TRANSPARENT
                    | WS_EX_TOPMOST
                    | WS_EX_TOOLWINDOW
                    | WS_EX_NOACTIVATE,
                w!("CcBridgeOverlay"),
                None,
                WS_POPUP,
                r.x,
                r.y,
                r.w,
                r.h,
                None,
                None,
                module,
                None,
            );
            if h.0 == 0 {
                return None;
            }
            let layer = Layer(h);
            layer.alpha(0.0);
            // 这样窗口里画的透明度才会生效。不能用 UpdateLayeredWindow：那样设不了「不进截图」（实测）
            let all = MARGINS {
                cxLeftWidth: -1,
                cxRightWidth: -1,
                cyTopHeight: -1,
                cyBottomHeight: -1,
            };
            DwmExtendFrameIntoClientArea(h, &all).ok()?;
            // 做不到不进截图（Windows 10 2004 之前）就不显示，免得 AI 把提示当成程序界面
            if !(cfg!(test) && std::env::var_os("CCB_SHOW_OVERLAY").is_some()) {
                SetWindowDisplayAffinity(h, WDA_EXCLUDEFROMCAPTURE).ok()?;
            }
            layer.paint(canvas);
            let _ = ShowWindow(h, SW_SHOWNOACTIVATE);
            Some(layer)
        }
    }

    fn paint(&self, c: Canvas) {
        let Some((bmp, bits)) = dib(c.w, c.h) else {
            return;
        };
        unsafe {
            std::ptr::copy_nonoverlapping(c.px.as_ptr(), bits, c.px.len());
            self.forget();
            BITMAPS.with(|b| b.borrow_mut().insert(self.0 .0, (bmp, c.w, c.h)));
            let _ = InvalidateRect(self.0, None, false);
            let _ = UpdateWindow(self.0);
        }
    }

    fn forget(&self) {
        if let Some((old, ..)) = BITMAPS.with(|b| b.borrow_mut().remove(&self.0 .0)) {
            let _ = unsafe { DeleteObject(old) };
        }
    }

    fn alpha(&self, a: f32) {
        let a = (a.clamp(0.0, 1.0) * 255.0) as u8;
        let _ = unsafe { SetLayeredWindowAttributes(self.0, COLORREF(0), a, LWA_ALPHA) };
    }

    fn place(&self, x: f32, y: f32) {
        let flags = SWP_NOSIZE | SWP_NOACTIVATE;
        let (x, y) = (x.round() as i32, y.round() as i32);
        let _ = unsafe { SetWindowPos(self.0, HWND_TOPMOST, x, y, 0, 0, flags) };
    }
}

impl Drop for Layer {
    fn drop(&mut self) {
        self.forget();
        let _ = unsafe { DestroyWindow(self.0) };
    }
}

// ---------- 动画 ----------

enum Cmd {
    Front(HWND, Receiver<()>),
    Click(i32, i32),
    Point(i32, i32),
}

fn secs(t: Instant) -> f32 {
    t.elapsed().as_secs_f32()
}

/// 前台操作时窗口四周的光边和提示条。
struct Front {
    target: HWND,
    rect: Rect,
    layers: Vec<Layer>,
    /// 发送端销毁就是做完了
    alive: Receiver<()>,
    shown: f32,
    done: Option<Instant>,
    last: Instant,
}

impl Front {
    fn new(target: HWND, alive: Receiver<()>) -> Front {
        let mut f = Front {
            target,
            rect: Rect::default(),
            layers: vec![],
            alive,
            shown: 0.0,
            done: None,
            last: Instant::now(),
        };
        f.fit();
        f
    }

    /// 跟着窗口走：动了或改了大小就重画。
    fn fit(&mut self) {
        let r = frame(self.target);
        if r == self.rect || r.w <= 0 || r.h <= 0 {
            return;
        }
        self.rect = r;
        let s = monitor_dpi(self.target) as f32 / 96.0;
        let full = unsafe { IsZoomed(self.target) }.as_bool();
        let mut parts = edges(r, s, if full { 0.0 } else { 8.0 });
        if let Some(p) = pill(s) {
            let at = Rect {
                x: r.x + (r.w - p.w) / 2,
                y: r.bottom() - p.h - (24.0 * s) as i32,
                w: p.w,
                h: p.h,
            };
            parts.push((at, p));
        }
        self.layers = parts
            .into_iter()
            .filter_map(|(r, c)| Layer::new(r, c))
            .collect();
        for l in &self.layers {
            l.alpha(self.shown);
        }
    }

    /// 返回 false 表示可以收起来了。
    fn step(&mut self) -> bool {
        if self.done.is_none() && self.alive.try_recv() == Err(TryRecvError::Disconnected) {
            self.done = Some(Instant::now());
        }
        self.fit();
        let dt = secs(self.last);
        self.last = Instant::now();
        let leaving = self.done.is_some_and(|d| secs(d) > LINGER);
        let next = if leaving {
            (self.shown - dt / FADE_OUT).max(0.0)
        } else {
            (self.shown + dt / FADE_IN).min(1.0)
        };
        if next != self.shown {
            self.shown = next;
            for l in &self.layers {
                l.alpha(next);
            }
        }
        !(leaving && next == 0.0)
    }
}

/// 后台操作时 AI 自己的光标。
struct Cursor {
    layer: Layer,
    s: f32,
    from: (f32, f32),
    to: (f32, f32),
    now: (f32, f32),
    start: Instant,
    born: Instant,
    waved: bool,
    look: (f32, f32),
}

impl Cursor {
    fn new(x: i32, y: i32) -> Option<Cursor> {
        let s = dpi_at(x, y) as f32 / 96.0;
        let to = (x as f32, y as f32);
        let from = (to.0 - 90.0 * s, to.1 + 70.0 * s);
        let c = cursor_canvas(s, 0.0, 1.0);
        let r = Rect {
            x: (from.0 - TIP * s) as i32,
            y: (from.1 - TIP * s) as i32,
            w: c.w,
            h: c.h,
        };
        Some(Cursor {
            layer: Layer::new(r, c)?,
            s,
            from,
            to,
            now: from,
            start: Instant::now(),
            born: Instant::now(),
            waved: false,
            look: (0.0, 1.0),
        })
    }

    fn go(&mut self, x: i32, y: i32) {
        self.from = self.now;
        self.to = (x as f32, y as f32);
        self.start = Instant::now();
        self.waved = false;
    }

    /// 返回（还留着，这一刻要不要散开波纹）。
    fn step(&mut self) -> (bool, bool) {
        let (dx, dy) = (self.to.0 - self.from.0, self.to.1 - self.from.1);
        let far = dx.hypot(dy);
        let travel = 0.25 + 0.2 * (far / (900.0 * self.s)).min(1.0);
        let spent = secs(self.start);
        let t = (spent / travel).min(1.0);
        // 先快后慢，走一道小弧线
        let k = 1.0 - (1.0 - t).powi(3);
        let lift = (std::f32::consts::PI * k).sin();
        let bend = (far * 0.12).min(40.0 * self.s) * lift / far.max(1.0);
        self.now = (
            self.from.0 + dx * k + dy * bend,
            self.from.1 + dy * k - dx * bend,
        );
        let after = spent - travel;
        let press = if (0.0..0.26).contains(&after) {
            1.0 - 0.16 * (std::f32::consts::PI * after / 0.26).sin()
        } else {
            1.0
        };
        let look = (0.2 * lift * dx.signum(), press);
        if (look.0 - self.look.0).abs() > 0.01 || (look.1 - self.look.1).abs() > 0.01 {
            self.look = look;
            self.layer.paint(cursor_canvas(self.s, look.0, look.1));
        }
        if t < 1.0 || after < 0.05 {
            let tip = TIP * self.s;
            self.layer.place(self.now.0 - tip, self.now.1 - tip);
        }
        let leaving = (after - LINGER).max(0.0) / FADE_OUT;
        self.layer
            .alpha((secs(self.born) / FADE_IN).min(1.0) - leaving);
        let wave = after > 0.09 && !std::mem::replace(&mut self.waved, after > 0.09);
        (leaving < 1.0, wave)
    }
}

struct Wave {
    layer: Layer,
    s: f32,
    start: Instant,
    halo: bool,
}

impl Wave {
    fn new(x: f32, y: f32, halo: bool) -> Option<Wave> {
        let s = dpi_at(x as i32, y as i32) as f32 / 96.0;
        let c = wave_canvas(s, 0.0, halo);
        let r = Rect {
            x: x as i32 - c.w / 2,
            y: y as i32 - c.h / 2,
            w: c.w,
            h: c.h,
        };
        let layer = Layer::new(r, c)?;
        layer.alpha(1.0);
        Some(Wave {
            layer,
            s,
            start: Instant::now(),
            halo,
        })
    }

    fn step(&mut self) -> bool {
        let t = secs(self.start) / 0.48;
        if t < 1.0 {
            self.layer.paint(wave_canvas(self.s, t, self.halo));
        }
        t < 1.0
    }
}

fn dpi_at(x: i32, y: i32) -> u32 {
    let (mut dx, mut dy) = (96, 96);
    unsafe {
        let m = MonitorFromPoint(POINT { x, y }, MONITOR_DEFAULTTONEAREST);
        let _ = GetDpiForMonitor(m, MDT_EFFECTIVE_DPI, &mut dx, &mut dy);
    }
    dx
}

fn serve(rx: Receiver<Cmd>) {
    let (mut front, mut cursor): (Option<Front>, Option<Cursor>) = (None, None);
    let mut waves: Vec<Wave> = vec![];
    loop {
        let idle = front.is_none() && cursor.is_none() && waves.is_empty();
        let cmd = if idle {
            rx.recv().map_err(|_| RecvTimeoutError::Disconnected)
        } else {
            rx.recv_timeout(Duration::from_millis(12))
        };
        match cmd {
            Err(RecvTimeoutError::Disconnected) => return,
            Err(RecvTimeoutError::Timeout) => {}
            Ok(Cmd::Front(target, alive)) => match &mut front {
                Some(f) if f.target == target => (f.alive, f.done) = (alive, None),
                _ => front = Some(Front::new(target, alive)),
            },
            Ok(Cmd::Click(x, y)) => waves.extend(Wave::new(x as f32, y as f32, true)),
            Ok(Cmd::Point(x, y)) => match &mut cursor {
                Some(c) => c.go(x, y),
                None => cursor = Cursor::new(x, y),
            },
        }
        let mut m = MSG::default();
        unsafe {
            while PeekMessageW(&mut m, None, 0, 0, PM_REMOVE).as_bool() {
                DispatchMessageW(&m);
            }
        }
        if front.as_mut().is_some_and(|f| !f.step()) {
            front = None;
        }
        if let Some(c) = &mut cursor {
            let (stay, wave) = c.step();
            if wave {
                waves.extend(Wave::new(c.to.0, c.to.1, false));
            }
            if !stay {
                cursor = None;
            }
        }
        waves.retain_mut(Wave::step);
    }
}

fn send(cmd: Cmd) {
    static UI: OnceLock<Sender<Cmd>> = OnceLock::new();
    let tx = UI.get_or_init(|| {
        let (tx, rx) = channel();
        std::thread::spawn(move || serve(rx));
        tx
    });
    let _ = tx.send(cmd);
}

/// 标出正在前台操作的窗口，返回值销毁后过一会儿消失。
pub fn outline(target: HWND) -> Sender<()> {
    let (tx, rx) = channel();
    send(Cmd::Front(target, rx));
    tx
}

/// 用户的鼠标在这里点了一下。
pub fn ring(x: i32, y: i32) {
    send(Cmd::Click(x, y));
}

/// 在后台点了这里：AI 自己的光标滑过去点一下。
pub fn point(x: i32, y: i32) {
    send(Cmd::Point(x, y));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp::desktop::win::capture_screen;
    use windows::Win32::UI::HiDpi::{
        SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };

    #[test]
    fn the_arrow_tip_is_the_hot_spot() {
        let at = |c: &Canvas, x: f32, y: f32| c.px[(y as i32 * c.w + x as i32) as usize];
        let c = cursor_canvas(2.0, 0.0, 1.0);
        let body = at(&c, (TIP + 6.0) * 2.0, (TIP + 6.0) * 2.0);
        assert_eq!(body >> 24, 255);
        assert!(body & 255 > 200, "箭头里面是靛蓝色");
        let edge = at(&c, TIP * 2.0, TIP * 2.0);
        assert!(edge >> 24 > 200, "尖就在点击位置");
        assert!(at(&c, 0.0, 0.0) >> 24 < 10);
        assert!(at(&c, CURSOR * 2.0 - 1.0, CURSOR * 2.0 - 1.0) >> 24 < 10);
    }

    #[test]
    fn edges_leave_the_middle_alone() {
        let r = Rect {
            x: 10,
            y: 20,
            w: 400,
            h: 300,
        };
        let v = edges(r, 1.25, 8.0);
        assert_eq!(v.len(), 4);
        let top = &v[0].1;
        assert_eq!(top.px[0] >> 24, 0, "圆角外面不画");
        assert!(top.px[200] >> 24 > 200);
        assert!(top.px[(top.w * (top.h - 1) + 200) as usize] >> 24 < 5);
        assert_eq!((v[1].0.bottom(), v[3].0.right()), (r.bottom(), r.right()));
    }

    /// 真机：给靶窗口加提示，确认点得穿、不抢焦点、不进截图。先开着 cc-bridge-spike 的 target.ps1。
    /// 设 CCB_SHOW_OVERLAY 和 CCB_SHOT=文件名，就让提示进截图并存下来，给人看样子。
    #[test]
    #[ignore = "真机：需要靶窗口"]
    fn overlay_live() {
        let _ =
            unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        let target = unsafe { FindWindowW(None, w!("CCB-Spike-Target")) };
        assert_ne!(target.0, 0, "先开靶窗口");
        // 靶窗口置顶，免得截到盖在上面的用户窗口
        let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
        let _ = unsafe { SetWindowPos(target, HWND_TOPMOST, 0, 0, 0, 0, flags) };
        std::thread::sleep(Duration::from_millis(200));
        let r = frame(target);
        let center = POINT {
            x: r.x + r.w / 2,
            y: r.y + r.h / 2,
        };
        let edge = POINT {
            x: center.x,
            y: r.y + 1,
        };
        let look = || unsafe {
            (
                WindowFromPoint(edge),
                WindowFromPoint(center),
                GetForegroundWindow(),
            )
        };
        let shot = |name: &str| {
            let img = capture_screen(Some(r), &[]).unwrap().image;
            if let Ok(p) = std::env::var("CCB_SHOT") {
                img.save(format!("{p}-{name}.png")).unwrap();
            }
            img
        };
        let (before, plain) = (look(), shot("0"));
        let t = Instant::now();
        let alive = outline(target);
        ring(center.x, center.y);
        point(center.x + r.w / 5, center.y);
        let asked = t.elapsed();
        std::thread::sleep(Duration::from_millis(200));
        let shown = unsafe { FindWindowW(w!("CcBridgeOverlay"), None) };
        let visible = unsafe { IsWindowVisible(shown) }.as_bool();
        let (during, marked) = (look(), shot("1"));
        std::thread::sleep(Duration::from_millis(330));
        shot("2");
        drop(alive);
        std::thread::sleep(Duration::from_millis(2600));
        let left = unsafe { FindWindowW(w!("CcBridgeOverlay"), None) };
        println!("显示={visible}，发出提示用时 {asked:?}");
        assert!(visible && asked < Duration::from_millis(20));
        assert_eq!(before, during);
        assert_eq!(left.0, 0);
        if std::env::var_os("CCB_SHOW_OVERLAY").is_none() {
            let diff = plain.pixels().zip(marked.pixels()).filter(|(a, b)| a != b);
            // 输入光标在闪
            assert!(diff.count() < 200, "提示进了截图");
        }
    }
}
