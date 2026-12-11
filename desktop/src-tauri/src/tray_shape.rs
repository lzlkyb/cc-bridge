//! 18 点 @2x 的 macOS 彩色小鲸菜单栏图标。
//! 体色和眼睛取自原版小鲸，服务运行用绿色实心角标，停止用灰色空心角标。

pub fn mac_status_image(running: bool) -> image::RgbaImage {
    let png: &[u8] = if running {
        include_bytes!("../icons/mac-tray-running.png")
    } else {
        include_bytes!("../icons/mac-tray-stopped.png")
    };
    image::load_from_memory_with_format(png, image::ImageFormat::Png)
        .expect("macOS 菜单栏图标是内置的有效 PNG")
        .into_rgba8()
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::imageops::{resize, FilterType};

    #[test]
    fn both_states_show_the_whale() {
        for running in [true, false] {
            let icon = mac_status_image(running);
            assert_eq!(icon.get_pixel(3, 20)[3], 255, "鲸尾必须可见");
            assert_eq!(icon.get_pixel(23, 4)[3], 255, "背鳍必须可见");
            assert_eq!(icon.get_pixel(23, 13)[3], 255, "鲸身必须可见");
            assert_eq!(icon.get_pixel(24, 14).0, [255; 4], "保留白色眼睛");
            let [red, green, blue, alpha] = icon.get_pixel(26, 13).0;
            assert!(
                alpha == 255 && red < 64 && green < 64 && blue < 64,
                "保留深色瞳孔"
            );
        }
    }

    #[test]
    fn both_states_preserve_the_whales_brand_colors() {
        for running in [true, false] {
            let icon = mac_status_image(running);
            let [back_red, back_green, back_blue, back_alpha] = icon.get_pixel(15, 10).0;
            let [head_red, head_green, head_blue, head_alpha] = icon.get_pixel(28, 18).0;
            assert_eq!((back_alpha, head_alpha), (255, 255));
            assert!(
                back_blue > back_red
                    && back_red > head_red
                    && head_green > back_green
                    && head_blue > head_green,
                "小鲸需要保留紫蓝鲸背到青色鲸头的过渡"
            );
        }
    }

    #[test]
    fn icons_have_retina_dimensions_and_transparent_edges() {
        for running in [true, false] {
            let icon = mac_status_image(running);
            assert_eq!(icon.dimensions(), (36, 36));
            for (x, y) in [(0, 0), (35, 0), (0, 35), (35, 35)] {
                assert_eq!(icon.get_pixel(x, y)[3], 0);
            }
            assert!(icon.pixels().any(|pixel| matches!(pixel[3], 1..=254)));
        }
    }

    #[test]
    fn filled_and_hollow_badges_are_distinct_at_both_scales() {
        let running = mac_status_image(true);
        let stopped = mac_status_image(false);
        let [red, green, blue, alpha] = running.get_pixel(29, 28).0;
        assert_eq!(alpha, 255);
        assert!(green > red && green > blue, "运行角标应为绿色");
        assert_eq!(stopped.get_pixel(29, 28)[3], 0);
        assert_eq!(running.get_pixel(28, 25)[3], 255);
        assert_eq!(stopped.get_pixel(28, 25)[3], 255);

        let running_1x = resize(&running, 18, 18, FilterType::Triangle);
        let stopped_1x = resize(&stopped, 18, 18, FilterType::Triangle);
        assert!(running_1x.get_pixel(14, 14)[3] > 200);
        assert!(stopped_1x.get_pixel(14, 14)[3] < 128);
    }
}
