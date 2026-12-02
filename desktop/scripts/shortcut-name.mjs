/**
 * 桌面快捷方式改名的接线守卫。
 *
 * 只做静态对账，不碰文件：这条链横跨 4 个文件（NSIS 钩子 / system.rs / main.rs /
 * tauri.conf.json），任何一处漏改都不会在本机立刻报错——要等用户装完或更新完才
 * 发现「图标名字没变」「卸载后留死图标」「productName 被误改导致 .app 名全乱」。
 *
 * 与 toolchain-pin.mjs 同构：导出纯检查函数，测试同时喂真实文件和构造的坏样本。
 */

/** 按 !macro / !macroend 切出完整宏体（不按行 grep，避免命中别的宏）。 */
export function macroBody(text, name) {
  const start = text.indexOf(`!macro ${name}`);
  if (start < 0) return null;
  const end = text.indexOf("!macroend", start);
  if (end < 0) return null;
  return text.slice(start, end);
}

/** 取两个标记之间的源码片段；缺标记返回 null，而不是悄悄返回全文。 */
export function section(text, from, to) {
  const start = text.indexOf(from);
  if (start < 0) return null;
  const end = text.indexOf(to, start + from.length);
  if (end < 0) return null;
  return text.slice(start, end);
}

/** 去掉 NSIS 的 `;` 注释行：注释里提到指令名不应算作「真的写了这行代码」。 */
export function stripNsisComments(text) {
  return text
    .split("\n")
    .filter(line => !line.trimStart().startsWith(";"))
    .join("\n");
}

/** 去掉 Rust 的 `//` / `///` 注释行。 */
export function stripRustComments(text) {
  return text
    .split("\n")
    .filter(line => !line.trimStart().startsWith("//"))
    .join("\n");
}

const hasAll = (errors, label, code, needles) => {
  if (code == null) {
    errors.push(`${label}：找不到对应的宏/函数体`);
    return;
  }
  for (const needle of needles) {
    if (!code.includes(needle)) errors.push(`${label}：缺少 ${needle}`);
  }
};

export function checkShortcutWiring({ hooks, system, main, conf }) {
  const errors = [];

  // ① A 方案的前提：productName 一动，安装目录 / 卸载项 / macOS .app 名 / 发版脚本全乱。
  let productName;
  try {
    productName = JSON.parse(conf).productName;
  } catch {
    errors.push("tauri.conf.json 不是合法 JSON");
  }
  if (productName !== "cc-bridge") {
    errors.push(`productName 应为 cc-bridge，实际是 ${productName}（A 方案不许改它）`);
  }

  const post = macroBody(hooks, "NSIS_HOOK_POSTINSTALL");
  const pre = macroBody(hooks, "NSIS_HOOK_PREUNINSTALL");
  const postCode = post == null ? null : stripNsisComments(post);
  const preCode = pre == null ? null : stripNsisComments(pre);

  // ② 安装/更新时把旧图标改名：必须先校验目标，再用 Rename 保留 .lnk 属性。
  hasAll(errors, "POSTINSTALL", postCode, [
    "CC Bridge.lnk",
    "cc-bridge.lnk",
    "IsShortcutTarget",
    "Rename",
    "${MAINBINARYNAME}.exe",
  ]);
  if (postCode && postCode.indexOf("IsShortcutTarget") > postCode.indexOf("Rename")) {
    errors.push("POSTINSTALL：改名必须发生在目标校验之后");
  }
  if (postCode && postCode.includes("CreateShortcut")) {
    errors.push("POSTINSTALL：不要删了重建，Rename 才能保留 AppUserModelId 与用户设置");
  }

  // ③ 卸载时模板只删 cc-bridge.lnk，品牌名那个要自己清；更新模式不能删。
  hasAll(errors, "PREUNINSTALL", preCode, [
    "CC Bridge.lnk",
    "IsShortcutTarget",
    "$UpdateMode <> 1",
    "Delete",
  ]);

  // ④ 显示名的唯一真源是这两个常量，函数体只引用它们。守卫要同时盯住
  //    「常量值没被改回去」和「函数体确实引用了常量」——只查函数体里的字面量
  //    会永远绿（因为那里根本没有字面量）。
  hasAll(errors, "system.rs 常量", stripRustComments(system), [
    'const DESKTOP_SHORTCUT: &str = "CC Bridge.lnk";',
    'const LEGACY_DESKTOP_SHORTCUT: &str = "cc-bridge.lnk";',
  ]);

  // ⑤ 设置页按钮：既认新名，也清理旧名，且拒绝覆盖别人的同名文件。
  const createScript = section(system, "fn build_shortcut_script(", "fn build_migration_script(");
  const createCode = createScript == null ? null : stripRustComments(createScript);
  hasAll(errors, "build_shortcut_script", createCode, [
    "DESKTOP_SHORTCUT",
    "LEGACY_DESKTOP_SHORTCUT",
    "CreateShortcut($old).TargetPath -eq $exe",
    "Rename-Item",
    "throw",
  ]);

  // ⑥ 启动迁移：只改名不新建，别给主动删掉图标的用户硬塞一个回来。
  const migrationScript = section(system, "fn build_migration_script(", "fn desktop_dir(");
  const migrationCode = migrationScript == null ? null : stripRustComments(migrationScript);
  hasAll(errors, "build_migration_script", migrationCode, [
    "DESKTOP_SHORTCUT",
    "LEGACY_DESKTOP_SHORTCUT",
    "-eq $exe",
    "Rename-Item",
  ]);
  if (migrationCode && migrationCode.includes(".Save()")) {
    errors.push("build_migration_script：启动迁移不许创建新快捷方式");
  }

  // ⑥ 写了函数不等于接上了：main.rs 必须真的在启动时调用它。
  const mainCode = stripRustComments(main);
  if (!mainCode.includes("migrate_desktop_shortcut()")) {
    errors.push("main.rs：启动迁移没有接上（函数写了但没调用）");
  }
  if (system && !stripRustComments(system).includes("pub fn migrate_desktop_shortcut()")) {
    errors.push("system.rs：缺少公开的迁移入口（bin crate 要跨 crate 调用）");
  }

  return { errors, productName };
}
