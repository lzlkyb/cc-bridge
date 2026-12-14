import { pinyin } from "pinyin-pro";
import type { PaletteItemLike, PreparedItem } from "./paletteSearch";

export function preparePaletteItemsWithPinyin<T extends PaletteItemLike>(items: T[]): PreparedItem<T>[] {
  return items.map(item => {
    const syllables = pinyin(item.label, { toneType: "none", type: "array" }) as string[];
    return { item, py: { syllables, full: syllables.join(""), initials: syllables.map(s => s[0] ?? "").join("") } };
  });
}
