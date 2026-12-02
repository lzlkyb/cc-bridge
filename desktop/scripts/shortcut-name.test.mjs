import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkShortcutWiring, macroBody, section } from "./shortcut-name.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");
const read = (rel) => readFileSync(path.join(REPO_ROOT, rel), "utf8");

const real = () => ({
  hooks: read("desktop/src-tauri/installer-hooks.nsh"),
  system: read("desktop/src-tauri/src/commands/system.rs"),
  main: read("desktop/src-tauri/src/main.rs"),
  conf: read("desktop/src-tauri/tauri.conf.json"),
});

const errorsOf = (patch) => checkShortcutWiring({ ...real(), ...patch }).errors;

describe("真实仓库：桌面快捷方式改名这条链接好了", () => {
  it("四处接线没有任何不一致", () => {
    expect(checkShortcutWiring(real()).errors).toEqual([]);
  });

  it("productName 仍是 cc-bridge", () => {
    expect(checkShortcutWiring(real()).productName).toBe("cc-bridge");
  });

  it("NSIS 两个宏都能被按作用域切出来（不是按行 grep 碰巧命中）", () => {
    const { hooks, system } = real();
    const post = macroBody(hooks, "NSIS_HOOK_POSTINSTALL");
    const pre = macroBody(hooks, "NSIS_HOOK_PREUNINSTALL");
    expect(post).toContain("Rename");
    expect(pre).toContain("$UpdateMode <> 1");
    expect(post).not.toContain("!macro NSIS_HOOK_PREUNINSTALL");
    expect(section(system, "fn build_shortcut_script(", "fn build_migration_script(")).toContain("throw");
  });
});

describe("漂移场景必须被拦住", () => {
  it("有人顺手把 productName 改成 CC Bridge → 拦（会打穿 .app 名与发版脚本）", () => {
    expect(errorsOf({ conf: JSON.stringify({ productName: "CC Bridge" }) }).join("\n"))
      .toContain("productName 应为 cc-bridge");
  });

  it("POSTINSTALL 改成删了重建 → 拦（会丢 AppUserModelId）", () => {
    const { hooks } = real();
    const broken = hooks.replace(
      'Rename "$DESKTOP\\cc-bridge.lnk" "$DESKTOP\\CC Bridge.lnk"',
      'CreateShortcut "$DESKTOP\\CC Bridge.lnk" "$INSTDIR\\${MAINBINARYNAME}.exe"',
    );
    expect(broken).not.toBe(hooks);
    expect(errorsOf({ hooks: broken }).join("\n")).toContain("不要删了重建");
  });

  it("PREUNINSTALL 丢掉 UpdateMode 判断 → 拦（更新时会把图标删掉）", () => {
    const { hooks } = real();
    const broken = hooks.replace("${If} $UpdateMode <> 1", "${If} 1 = 1");
    expect(errorsOf({ hooks: broken }).join("\n")).toContain("$UpdateMode <> 1");
  });

  it("显示名常量被改回 cc-bridge.lnk → 拦（改名就白做了）", () => {
    const { system } = real();
    const broken = system.replace(
      'const DESKTOP_SHORTCUT: &str = "CC Bridge.lnk";',
      'const DESKTOP_SHORTCUT: &str = "cc-bridge.lnk";',
    );
    expect(broken).not.toBe(system);
    expect(errorsOf({ system: broken }).join("\n")).toContain("const DESKTOP_SHORTCUT");
  });

  it("设置页脚本丢掉目标校验 → 拦（会误改用户自己的快捷方式）", () => {
    const { system } = real();
    const broken = system.replace("CreateShortcut($old).TargetPath -eq $exe", "Test-Path -LiteralPath $old");
    expect(errorsOf({ system: broken }).join("\n")).toContain("TargetPath -eq $exe");
  });

  it("启动迁移开始新建图标 → 拦（给删过图标的用户硬塞回来）", () => {
    const { system } = real();
    const start = system.indexOf("fn build_migration_script(");
    const end = system.indexOf("fn desktop_dir(", start);
    const body = system.slice(start, end);
    const brokenBody = body.replace(
      "-ErrorAction SilentlyContinue",
      "-ErrorAction SilentlyContinue; $lnk=$ws.CreateShortcut($new); $lnk.Save()",
    );
    expect(brokenBody).not.toBe(body);
    const patched = system.slice(0, start) + brokenBody + system.slice(end);
    expect(errorsOf({ system: patched }).join("\n")).toContain("不许创建新快捷方式");
  });

  it("main.rs 把启动迁移注释掉 → 拦（函数写了但没接上）", () => {
    const { main } = real();
    const broken = main.replace(
      "let _ = commands::migrate_desktop_shortcut();",
      "// 迁移暂时关掉",
    );
    expect(broken).not.toBe(main);
    expect(errorsOf({ main: broken }).join("\n")).toContain("启动迁移没有接上");
  });
});
