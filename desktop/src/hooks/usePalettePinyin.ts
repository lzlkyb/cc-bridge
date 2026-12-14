import { useEffect, useMemo, useState } from "react";
import type { PaletteItemLike, PreparedItem } from "../lib/paletteSearch";
import { preparePaletteItems } from "../lib/paletteSearch";

/** Keep the pinyin engine outside the startup chunk and load it when search is opened. */
export function usePalettePinyin<T extends PaletteItemLike>(items: T[]): PreparedItem<T>[] {
  const [prepare, setPrepare] = useState<((items: T[]) => PreparedItem<T>[]) | null>(null);
  useEffect(() => {
    let active = true;
    void import("../lib/palettePinyin").then(module => {
      if (active) setPrepare(() => module.preparePaletteItemsWithPinyin);
    }).catch(() => {});
    return () => { active = false; };
  }, []);
  return useMemo(() => prepare ? prepare(items) : preparePaletteItems(items), [items, prepare]);
}
