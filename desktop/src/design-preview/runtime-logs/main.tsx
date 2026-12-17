import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ToastProvider } from "../../components/ui/toast";
import { RuntimeLogDialog } from "../../components/tabs/settings/storage/RuntimeLogDialog";
import { applyTheme } from "../../lib/theme";
import "../../index.css";
import "../../appearance.css";
import "../../storage-maintenance.css";
import "./preview.css";

/**
 * 运行日志弹窗的真实组件预览。
 *
 * 直接挂正式组件 `RuntimeLogDialog`；构建脚本把 `lib/tauri` 解析到 `fixture.ts`，
 * 只回固定的示例日志，不触达真实后端。右上角切换浅/深色与 glass/classic 材质，
 * 用于核验四组合下的排版、异常行底色与按钮对比度。
 */
function Preview() {
  const [dark, setDark] = useState(false);
  const [material, setMaterial] = useState("glass");
  return <div className="rl-preview">
    <div className="rl-preview-tools">
      <span>运行日志 · 真实组件 1∶1 预览（示例数据，不调用后端）</span>
      <button onClick={() => { const next = !dark; setDark(next); applyTheme(next ? "dark" : "light"); }}>{dark ? "切到浅色" : "切到深色"}</button>
      <button onClick={() => { const next = material === "glass" ? "classic" : "glass"; setMaterial(next); document.documentElement.dataset.uiStyle = next; }}>材质：{material === "glass" ? "柔光玻璃" : "经典"}</button>
    </div>
    <RuntimeLogDialog close={() => undefined} />
  </div>;
}

document.documentElement.dataset.uiStyle = "glass";
applyTheme("light");
createRoot(document.getElementById("root")!).render(<ToastProvider><Preview /></ToastProvider>);
