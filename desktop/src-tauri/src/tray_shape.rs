//! macOS 菜单栏状态图标的**形状**绘制。
//!
//! ## 为什么需要单独一套图标
//!
//! `main.rs` 的 `build_tray_icon` 画的是「彩色 app 图标 + 右下角状态圆点」（运行绿 / 停止灰），
//! 这在 Windows 上没问题。但 macOS 菜单栏要求**模板图标**（`setTemplate:`）：系统只取
//! alpha 通道、自己按浅色/深色/高亮上色。于是那套图标的两个后果：
//!
//! 1. 整张彩色 app 图标被压成一个纯色剪影，在 22pt 的菜单栏里就是一团实心块；
//! 2. **绿点/灰点的语义被完全抹掉**——同一张 alpha 掩膜，系统上色后长得一模一样，
//!    用户看一眼菜单栏根本看不出服务在跑。
//!
//! 所以 mac 另画一对**用形状而非颜色**区分状态的图标：运行 = 实心圆 `●`，
//! 停止 = 空心圆环 `○`。这也是菜单栏的通行做法（只靠形状与透明度表达状态）。
//!
//! ## 为什么这个函数不套 `cfg`
//!
//! 绘制逻辑是纯计算（只产 RGBA 字节），跨平台无差异。让它参与 Windows 侧编译，
//! 就能用本机的 `cargo test` 真正验证它——套上 `cfg(target_os = "macos")` 之后
//! Windows 上一个字节都不会编译，等于把验证全推给 CI（这个坑在 `window_guard` 上踩过）。
//! 调用点才加 `cfg`。

/// 画一张 `size × size` 的 RGBA 模板图标：`running` 为实心圆，否则为空心圆环。
///
/// 颜色固定为黑色——模板图标只用 alpha，颜色由系统填。抗锯齿靠边缘 1px 的 alpha 渐变，
/// 否则 22pt 显示时圆边会有台阶。
pub fn mac_status_rgba(size: u32, running: bool) -> Vec<u8> {
    let mut out = vec![0u8; (size as usize) * (size as usize) * 4];
    if size == 0 {
        return out;
    }

    let s = size as f32;
    let center = s / 2.0;
    // 0.40 是菜单栏图标的视觉留白惯例：太满会顶到相邻图标，太小又看不清。
    let outer = s * 0.40;
    // 圆环宽度取外径的 45%，1x 下约 2.2px、2x 下 4.4px，缩到 22pt 仍可辨。
    let inner = outer * 0.55;

    for y in 0..size {
        for x in 0..size {
            let dx = x as f32 + 0.5 - center;
            let dy = y as f32 + 0.5 - center;
            let dist = (dx * dx + dy * dy).sqrt();

            // 外边缘：dist 在 [outer-0.5, outer+0.5] 之间线性淡出。
            let outer_a = (outer + 0.5 - dist).clamp(0.0, 1.0);
            // 内边缘（只在画环时生效）：dist 在 [inner-0.5, inner+0.5] 之间淡入。
            let inner_a = if running {
                1.0
            } else {
                (dist - inner + 0.5).clamp(0.0, 1.0)
            };

            let alpha = (outer_a * inner_a * 255.0).round() as u8;
            if alpha == 0 {
                continue;
            }
            let idx = ((y * size + x) * 4) as usize;
            // RGB 保持 0：模板图标只读 alpha。
            out[idx + 3] = alpha;
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 取某个像素的 alpha。
    fn alpha_at(buf: &[u8], size: u32, x: u32, y: u32) -> u8 {
        buf[(((y * size + x) * 4) + 3) as usize]
    }

    #[test]
    fn buffer_is_rgba_of_requested_size() {
        let buf = mac_status_rgba(44, true);
        assert_eq!(buf.len(), 44 * 44 * 4);
        assert_eq!(mac_status_rgba(0, true).len(), 0);
    }

    #[test]
    fn running_is_solid_and_stopped_is_hollow() {
        const S: u32 = 44;
        let running = mac_status_rgba(S, true);
        let stopped = mac_status_rgba(S, false);

        // 中心：运行态实心 ⇒ 不透；停止态是环 ⇒ 中心必须有洞。
        assert_eq!(alpha_at(&running, S, S / 2, S / 2), 255);
        assert_eq!(alpha_at(&stopped, S, S / 2, S / 2), 0);

        // 环上一点（中心右侧 R=0.40*44≈17.6 与内径≈9.7 之间，取 x 居中偏右 13px）：
        // 两个状态都应该是实心的。
        let ring_x = S / 2 + 13;
        assert_eq!(alpha_at(&running, S, ring_x, S / 2), 255);
        assert_eq!(alpha_at(&stopped, S, ring_x, S / 2), 255);

        // 四角必须透明，否则菜单栏里会是一块方形底。
        assert_eq!(alpha_at(&running, S, 0, 0), 0);
        assert_eq!(alpha_at(&stopped, S, 0, 0), 0);
    }

    /// 🔴 这条是这次修复的**目的**本身：模板图标只取 alpha，如果两个状态的 alpha
    /// 分布一样，那「运行/停止」在 mac 菜单栏上就仍然看不出区别（原来的绿色圆点
    /// 就是这样被系统上色抹掉的）。有人把两种状态画成同一个形状时，这里必须变红。
    #[test]
    fn two_states_differ_in_alpha_not_just_color() {
        const S: u32 = 44;
        let running = mac_status_rgba(S, true);
        let stopped = mac_status_rgba(S, false);
        // 逐像素比 alpha（RGB 恒为 0，比了也是白比）。用 `step_by(4)` 而不是
        // `chunks_exact(4)`：后者在 rustc 1.100 的 clippy 里会报
        // `chunks_exact_to_as_chunks`，而机械照搬它的 `as_chunks` 建议在这里没必要。
        let differing = (0..running.len())
            .step_by(4)
            .filter(|i| running[i + 3] != stopped[i + 3])
            .count();
        assert!(
            differing > 50,
            "两个状态的 alpha 掩膜几乎一致（只有 {differing} 个像素不同），\
             模板化后菜单栏里将无法区分运行/停止"
        );
    }

    #[test]
    fn edges_are_antialiased() {
        const S: u32 = 88;
        let buf = mac_status_rgba(S, true);
        // 半径 ~35.2，扫一行应能找到一个既非 0 也非 255 的过渡像素。
        let y = S / 2;
        let mid = (0..S).any(|x| {
            let a = alpha_at(&buf, S, x, y);
            a != 0 && a != 255
        });
        assert!(mid, "圆边没有抗锯齿，22pt 显示会有台阶");
    }
}
