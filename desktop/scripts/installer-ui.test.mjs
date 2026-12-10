import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { macroBody, section, stripNsisComments } from "./shortcut-name.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const config = JSON.parse(read("../src-tauri/tauri.conf.json"));
const windowsConfig = JSON.parse(read("../src-tauri/tauri.windows.conf.json"));
const lock = JSON.parse(read("../package-lock.json"));
const templatePath = config.bundle.windows.nsis.template;
const template = read("../src-tauri/" + templatePath);
const ui = stripNsisComments(read("../src-tauri/installer-ui.nsh"));
const hooks = read("../src-tauri/installer-hooks.nsh");
const skin = read("../src-tauri/installer-skin.cpp");
const install = stripNsisComments(section(template, "Section Install\n", "\nSectionEnd"));
const functionBody = (source, name) => section(source, "Function " + name + "\n", "\nFunctionEnd");

describe("Windows installer UI wiring", () => {
  it("uses a template from the same pinned Tauri CLI version as the bundler", () => {
    const version = lock.packages["node_modules/@tauri-apps/cli"].version;
    // A bundler upgrade can change its Handlebars inputs or helper macros.
    expect(template).toContain("installer template embedded in Tauri CLI " + version + ".");
    expect(config.bundle.windows.nsis.languages).toEqual(["English", "SimpChinese"]);
    expect(template).toContain('!include /CHARSET=UTF8 "${CCB_INSTALLER_DIR}\\installer-ui.nsh"');
  });

  it("builds the x86 skin during Windows bundling and loads it from the NSIS GUI callback", () => {
    expect(windowsConfig.build.beforeBundleCommand).toBe("node scripts/build-installer-skin.mjs");
    const build = read("./build-installer-skin.mjs");
    expect(build).toMatch(/x64_x86.+\/OUT:ccb-installer-skin\.dll/);
    expect(build).toMatch(/"-property", "installationPath", "-utf8",\s*\], \{ encoding: "utf8" \}/);
    expect(template).toContain("!define MUI_CUSTOMFUNCTION_GUIINIT CcbInitWindow");
    expect(ui).toContain('!addplugindir "${CCB_INSTALLER_DIR}\\target\\installer-skin"');
    expect(functionBody(ui, "CcbInitWindow")).toMatch(
      /ccb-installer-skin::CcbBindInstaller \/NOUNLOAD[\s\S]*?GetModuleHandleW[\s\S]*?Pop \$CcbSkinModule/,
    );
    expect(functionBody(ui, ".onGUIEnd")).toMatch(/CcbShutdown\(\)[\s\S]*?FreeLibrary\(p \$CcbSkinModule\)/);
  });

  it("keeps the compact shortcut above the stock directory box and capacity rows", () => {
    expect(section(skin, 'extern "C" BOOL WINAPI CcbInit(', 'extern "C" void WINAPI CcbPlace(')).toContain(
      "if (dpi == 0 || HighContrast()) return FALSE;",
    );
    const fallback = section(functionBody(ui, "CcbShowOptions"), "Call CcbShowDirectoryCard", "\n  ${EndIf}");
    const placement = fallback.match(/CcbMoveDialog \$CcbShortcutCheckbox \d+ (\d+) \d+ (\d+)/);
    expect(placement).not.toBeNull();
    // The MUI2 directory box starts at 70 dialog units.
    expect(Number(placement[1]) + Number(placement[2])).toBeLessThanOrEqual(70);
  });

  it("scales the branded fonts at control creation and after a monitor DPI change", () => {
    expect(functionBody(ui, "CcbInitWindow")).toContain("CcbFont $mui.Header.Text title");
    expect(macroBody(ui, "CcbLabel")).toContain("CcbFont ${result} ${font}");
    expect(section(skin, 'extern "C" void WINAPI CcbFont(', 'extern "C" void WINAPI CcbDirectory(')).toContain(
      "ScaleControlFont(window, *font);",
    );
    const font = section(skin, "void ScaleControlFont(", "\nColor ColorOf(");
    expect(font).toMatch(/GetDpiForWindow\(window\)[\s\S]*?CreateFontW\(-MulDiv\(font\.style\.points, dpi, 72\)/);
    expect(font).toMatch(/WM_NCDESTROY[\s\S]*?DeleteObject\(font->handle\)/);
    expect(font).toContain("if (msg == WM_DPICHANGED_AFTERPARENT) ScaleControlFont(window, *font);");
  });

  it("lets a locked upgrade retry native disk validation when the window is activated", () => {
    const fallback = section(functionBody(ui, "CcbShowOptions"), "Call CcbShowDirectoryCard", "\n  ${EndIf}");
    expect(fallback).toContain("CcbDirectory(p $mui.DirectoryPage, p 0, p 0, p 0)");
    expect(section(skin, 'extern "C" void WINAPI CcbDirectory(', 'extern "C" void WINAPI CcbClose(')).toMatch(
      /ES_READONLY[\s\S]*?SetWindowSubclass\(GetParent\(window\), DirectoryActivationSubclass[\s\S]*?if \(!warning\) return;/,
    );
    const activate = section(skin, "LRESULT CALLBACK DirectoryActivationSubclass(", "\nLRESULT CALLBACK SurfaceSubclass(");
    expect(activate).toContain("msg == WM_ACTIVATE && LOWORD(wp) != WA_INACTIVE && DiskSpaceLow()");
    expect(activate).toMatch(/ES_READONLY[\s\S]*?PostMessageW\(page, WM_COMMAND, MAKEWPARAM\(directoryEditId, EN_CHANGE\), reinterpret_cast<LPARAM>\(edit\)\)/);
  });

  it("styles the native directory and capacity controls on the shared install and upgrade page", () => {
    expect(functionBody(ui, "CcbShowOptions")).toContain("Call CcbShowDirectoryCard");
    const card = functionBody(ui, "CcbShowDirectoryCard");
    expect(card).toContain("CcbStyle $mui.DirectoryPage.Directory edit 0");
    expect(card).toContain("CcbStyle $mui.DirectoryPage.SpaceRequired diskSpace 0");
    expect(card).toContain("CcbStyle $mui.DirectoryPage.SpaceAvailable diskSpace 1");
    expect(card).toContain('CcbDirectory(p $mui.DirectoryPage, p r0, p r1, p $CcbShortcutCheckbox)');
    expect(card).not.toContain("EnableWindow $mui.Button.Next");
  });

  it("saves the desktop checkbox before the hook migrates the shortcut name", () => {
    expect(template).toMatch(/!define MUI_PAGE_CUSTOMFUNCTION_LEAVE CcbSaveOptions\n[\s\S]*?!insertmacro MUI_PAGE_DIRECTORY/);
    expect(functionBody(ui, "CcbSaveOptions")).toContain("${NSD_GetState} $CcbShortcutCheckbox $CcbShortcutState");
    expect(install).toMatch(
      /\$\{OrIf\} \$CcbShortcutState = \$\{BST_CHECKED\}\s+Call CreateOrUpdateDesktopShortcut\s+\$\{EndIf\}\s+!ifmacrodef NSIS_HOOK_POSTINSTALL/,
    );
    expect(template).not.toContain("MUI_FINISHPAGE_SHOWREADME_FUNCTION CreateOrUpdateDesktopShortcut");
  });

  it("shows firewall recovery only when adding the rule failed", () => {
    const postInstall = stripNsisComments(macroBody(hooks, "NSIS_HOOK_POSTINSTALL"));
    expect(postInstall).toMatch(/CcbNetshCode 'netsh advfirewall firewall add rule[^\n]*\n\s+\$\{If\} \$0 == 0[^\n]*\n[^\n]*\n\s+\$\{Else\}\s+StrCpy \$CcbFirewallPending 1/);
    const finish = functionBody(ui, "CcbShowFinish");
    expect(finish).toMatch(/\$\{If\} \$CcbFirewallPending = 1[\s\S]*?\$\(CcbFirewallHelp\)/);
    expect(template).toContain("!define MUI_FINISHPAGE_RUN_FUNCTION RunMainBinary");
    expect(template).toContain('!define MUI_FINISHPAGE_BUTTON "$(CcbFinish)"');
  });

  it("keeps system command output out of the detail log", () => {
    // 🔴 nsExec 按安装器进程的 ANSI 代码页解码子进程字节。netsh 写的是控制台代码页，
    // 机器上「显示语言 ≠ 非 Unicode 程序语言」时就差一两行乱码，其余行（编译期 UTF-16）
    // 全正常 —— 见 3.5.3「查看更新详情」的反馈。所以禁止 ExecToLog，改为 ExecToStack
    // 丢弃原文、只留退出码。
    expect(stripNsisComments(hooks)).not.toContain("ExecToLog");
    for (const name of ["NSIS_HOOK_POSTINSTALL", "NSIS_HOOK_PREUNINSTALL"]) {
      const body = stripNsisComments(macroBody(hooks, name));
      expect(body).not.toMatch(/nsExec::/);
      expect(body).toContain("CcbNetsh");
    }
    // 取退出码要 Pop 到 $0、丢弃输出要 Pop 到别的寄存器：两个都 Pop $0 会把退出码覆盖成
    // 输出（防火墙判断恒假，线上一律显示「未成功」）。探针实测踩到过。
    expect(stripNsisComments(macroBody(hooks, "CcbNetshCode"))).toMatch(
      /ExecToStack[^\n]*\n\s+Pop \$0[^\n]*\n\s+Pop \$1[^\n]*\n\s+Pop \$1/,
    );
    // 不关心退出码的调用不能破坏调用方已压栈的寄存器。
    const quiet = stripNsisComments(macroBody(hooks, "CcbNetshQuiet"));
    expect(quiet).toMatch(
      /Push \$0[\s\S]*Push \$1[\s\S]*ExecToStack[\s\S]*Pop \$0[\s\S]*Pop \$1[\s\S]*Pop \$1[\s\S]*Pop \$0/,
    );
  });

  it("continues to bypass choices and handle relaunch for passive or silent updates", () => {
    expect(template).toMatch(/!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive\n!define MUI_PAGE_CUSTOMFUNCTION_SHOW CcbShowOptions/);
    expect(template).toMatch(/!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive\n!define MUI_PAGE_CUSTOMFUNCTION_SHOW CcbShowFinish/);
    expect(install).toMatch(/\$\{If\} \$PassiveMode = 1\s+\$\{OrIf\} \$\{Silent\}\s+\$\{OrIf\} \$CcbManualUpgrade = 1\s+\$\{OrIf\} \$CcbShortcutState/);
    const success = functionBody(template, ".onInstSuccess");
    expect(success).toMatch(/\$\{If\} \$PassiveMode = 1\s+\$\{OrIf\} \$\{Silent\}/);
    expect(success).toContain('${GetOptions} $CMDLINE "/R"');
    expect(success).toContain("nsis_tauri_utils::RunAsUser");
  });

  it("uses the branded progress page for a passive upgrade", () => {
    for (const name of ["CcbInitWindow", "CcbShowProgress"]) {
      expect(functionBody(ui, name)).toMatch(/\$\{If\} \$PassiveMode = 1\s+\$\{AndIf\} \$UpdateMode <> 1\s+Return/);
    }
    expect(functionBody(ui, "CcbShowProgress")).toContain('MUI_HEADER_TEXT "$(CcbUpdating)"');
  });

  it("connects the progress display and details disclosure to the original NSIS controls", () => {
    const progress = functionBody(ui, "CcbShowProgress");
    expect(progress).toContain("CcbPlace $mui.InstFilesPage.ProgressBar 0 43 ${CCB_CONTENT} 6");
    expect(progress).toContain("CcbStyle $mui.InstFilesPage.ProgressBar progress $CcbPercent");
    expect(progress).toContain("CcbStyle $mui.InstFilesPage.ShowLogButton details $mui.InstFilesPage.Log");
    expect(skin).toMatch(/if \(role == Role::Details\) \{\s+SetWindowLongW\(window, GWL_STYLE, GetWindowLongW\(window, GWL_STYLE\) \| WS_TABSTOP\);/);
    const preInstall = stripNsisComments(macroBody(hooks, "NSIS_HOOK_PREINSTALL"));
    expect(preInstall).toMatch(/CcbStage 1 "\$\(CcbWaitingForExit\)"[\s\S]*?WaitForSingleObject/);
    expect(install).toMatch(/CcbStage 2 "\$\(CcbWritingUpdate\)"[\s\S]*?File "\$\{MAINBINARYSRCPATH\}"/);
  });

  it("uses the registered path for a direct newer NSIS install and preserves shortcut choices", () => {
    const maintenance = functionBody(template, "PageReinstall");
    const directUpgrade = section(maintenance, 'Pop $R0', 'StrCpy $R5 "$(chooseHowToInstall)"');
    expect(directUpgrade).toContain('${If} $R0 = 1');
    expect(directUpgrade).toContain('${AndIf} $WixMode <> 1');
    expect(directUpgrade).toMatch(/\$\{If\} \$0 == \$INSTDIR\s+\$\{AndIf\} \$\{FileExists\} "\$INSTDIR\\uninstall\.exe"\s+StrCpy \$CcbManualUpgrade 1\s+Abort/);
    const options = functionBody(ui, "CcbShowOptions");
    expect(options).toContain('"$CcbPreviousVersion → ${VERSION}"');
    expect(options).toContain('${EM_SETREADONLY} 1 0');
    for (const name of ["CreateOrUpdateDesktopShortcut", "CreateOrUpdateStartMenuShortcut"]) {
      expect(functionBody(template, name)).toMatch(/\$\{OrIf\} \$CcbManualUpgrade = 1\s+\$\{OrIf\} \$NoShortcutMode = 1\s+Return/);
    }
  });

  it("stops before automatic relaunch on timeout or an ignored payload write error", () => {
    const preInstall = stripNsisComments(macroBody(hooks, "NSIS_HOOK_PREINSTALL"));
    expect(preInstall).toMatch(/WaitForSingleObject\(p r0, i 15000\)[\s\S]*?StrCpy \$CcbFailureDetail "\$\(CcbExitTimeout\)"[\s\S]*?Abort "\$\(CcbExitTimeout\)"/);
    const payloadWrites = section(install, '  File "${MAINBINARYSRCPATH}"\n', "  ${If} $CcbAutoLaunch != 1");
    expect(payloadWrites?.trimEnd().split("\n").at(-1)).toBe("  !insertmacro CcbAbortOnWriteError");
    expect(install).toMatch(/WriteUninstaller "\$INSTDIR\\uninstall\.exe"\n {2}!insertmacro CcbAbortOnWriteError\n\s+WriteRegStr SHCTX/);
    expect(macroBody(ui, "CcbAbortOnWriteError")).toMatch(/\$\{If\} \$\{Errors\}[\s\S]*?Abort "\$\(CcbWriteFailed\)"/);
    expect(template).toContain('!define MUI_INSTFILESPAGE_ABORTHEADER_TEXT "$CcbFailureTitle"');
    expect(functionBody(ui, "CcbLeaveProgress")).toMatch(/IfAbort ccb_update_failed[\s\S]*?ShowWindow \$mui\.InstFilesPage\.Log \$\{SW_SHOW\}/);
  });
});
