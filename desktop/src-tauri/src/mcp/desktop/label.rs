//! 在截图上画编号框。数字用内置的 3×5 点阵，不加字体依赖。

use image::{Rgb, RgbImage};

use super::Rect;

/// 每个数字 5 行，每行低 3 位是像素（高位在左）。
const DIGITS: [[u8; 5]; 10] = [
    [0b111, 0b101, 0b101, 0b101, 0b111],
    [0b010, 0b110, 0b010, 0b010, 0b111],
    [0b111, 0b001, 0b111, 0b100, 0b111],
    [0b111, 0b001, 0b111, 0b001, 0b111],
    [0b101, 0b101, 0b111, 0b001, 0b001],
    [0b111, 0b100, 0b111, 0b001, 0b111],
    [0b111, 0b100, 0b111, 0b101, 0b111],
    [0b111, 0b001, 0b010, 0b010, 0b010],
    [0b111, 0b101, 0b111, 0b101, 0b111],
    [0b111, 0b101, 0b111, 0b001, 0b111],
];
/// 点阵放大倍数：数字 6×10 像素，缩小后的截图上也看得清。
const S: i32 = 2;
const RED: Rgb<u8> = Rgb([220, 30, 30]);
const WHITE: Rgb<u8> = Rgb([255, 255, 255]);
pub const BLACK: Rgb<u8> = Rgb([0, 0, 0]);

/// 填充矩形，超出图片的部分忽略。
pub fn fill(img: &mut RgbImage, r: Rect, color: Rgb<u8>) {
    let (w, h) = (img.width() as i32, img.height() as i32);
    for y in r.y.max(0)..r.bottom().min(h) {
        for x in r.x.max(0)..r.right().min(w) {
            img.put_pixel(x as u32, y as u32, color);
        }
    }
}

/// 每个框画红色边框，左上角贴红底白字的编号（从 1 开始，与元素表一致）。
pub fn annotate(img: &mut RgbImage, boxes: &[Rect]) {
    for (i, b) in boxes.iter().enumerate() {
        for edge in [
            Rect { h: 1, ..*b },
            Rect {
                y: b.bottom() - 1,
                h: 1,
                ..*b
            },
            Rect { w: 1, ..*b },
            Rect {
                x: b.right() - 1,
                w: 1,
                ..*b
            },
        ] {
            fill(img, edge, RED);
        }
        let text = (i + 1).to_string();
        let tag = Rect {
            x: b.x,
            y: b.y,
            w: (text.len() as i32 * 4 + 1) * S,
            h: 7 * S,
        };
        fill(img, tag, RED);
        for (k, d) in text.bytes().enumerate() {
            for (row, bits) in DIGITS[(d - b'0') as usize].iter().enumerate() {
                for col in 0..3 {
                    if bits >> (2 - col) & 1 == 1 {
                        let x = tag.x + (1 + k as i32 * 4 + col) * S;
                        let y = tag.y + (1 + row as i32) * S;
                        fill(img, Rect { x, y, w: S, h: S }, WHITE);
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn draws_number_and_box() {
        let mut img = RgbImage::new(60, 40);
        annotate(
            &mut img,
            &[Rect {
                x: 10,
                y: 10,
                w: 40,
                h: 25,
            }],
        );
        assert_eq!(*img.get_pixel(49, 34), RED, "右下角边框");
        // 「1」第一行只有中间一列亮
        assert_eq!(*img.get_pixel(10 + S as u32, 10 + S as u32), RED);
        assert_eq!(*img.get_pixel(10 + 2 * S as u32, 10 + S as u32), WHITE);
    }

    #[test]
    fn boxes_outside_image_do_not_panic() {
        let mut img = RgbImage::new(20, 20);
        annotate(
            &mut img,
            &[
                Rect {
                    x: -30,
                    y: 15,
                    w: 100,
                    h: 100,
                },
                Rect {
                    x: 18,
                    y: 18,
                    w: 5,
                    h: 5,
                },
            ],
        );
        fill(
            &mut img,
            Rect {
                x: -5,
                y: -5,
                w: 3,
                h: 3,
            },
            BLACK,
        );
    }
}
