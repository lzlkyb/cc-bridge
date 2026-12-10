; cc-bridge NSIS 安装器钩子：安装时自动配置 Windows 防火墙入站规则，卸载时清理。
;
; 为何放在安装器：写防火墙规则需要管理员权限。若安装器本身已提权（perMachine
; 安装，或用户以管理员运行安装包），这里就能一次性配好，用户无需任何操作。
;
; 重要前提：Tauri 默认的 NSIS installMode 是 currentUser（不提权），此时下面的 netsh
; 会因权限不足失败。这是可接受的：失败不会中止安装，用户首次启动后会在「连接」
; 页看到防火墙告警块，点一下「一键修复」（单次 UAC）即可。不为了这个改 installMode，
; 因为 perMachine 会让自动更新的静默安装也需要提权，得不偿失。
;
; 规则写法与应用内「一键修复」保持一致（见 firewall_diag.rs 的 build_repair_script）：
; - profile=any：一条规则同时覆盖 域/专用/公用。省略它实测只会落到 Public，
;   当前网络是域或专用时规则完全不生效——这就是「必须关防火墙才能用」的根因。
; - 先 delete 再 add：幂等，重装 / 升级不会堆积重复规则。
; - 默认端口 7823；用户在应用内改端口后，由应用自己重建带新端口的规则。

; Tauri generates its .nsi in the build directory, so resolve UI sources from this file.
!define CCB_INSTALLER_DIR "${__FILEDIR__}"
Var CcbFirewallPending

!macro NSIS_HOOK_PREINSTALL
  ; The installer is launched before the app exits. Let the normal shutdown
  ; hooks finish before the installer checks for and terminates old processes.
  Push $0
  Push $1
  ClearErrors
  ${GetOptions} $CMDLINE "/CCBUPDATEPID=" $1
  ${IfNot} ${Errors}
    System::Call 'kernel32::OpenProcess(i 0x00100000, i 0, i r1) p .r0'
    ${If} $0 != 0
      DetailPrint "$(CcbWaitingForExit)"
      !insertmacro CcbStage 1 "$(CcbWaitingForExit)"
      System::Call 'kernel32::WaitForSingleObject(p r0, i 15000) i .r1'
      System::Call 'kernel32::CloseHandle(p r0)'
      ${If} $1 != 0
        StrCpy $CcbFailureDetail "$(CcbExitTimeout)"
        Pop $1
        Pop $0
        Abort "$(CcbExitTimeout)"
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
!macroend

!macro NSIS_HOOK_POSTINSTALL
  DetailPrint "配置 Windows 防火墙入站规则 (7823/TCP)..."
  ; 🔴 program 必须用 ${MAINBINARYNAME}（Tauri 模板顶部已 !define），不得写死
  ; cc-bridge.exe：productName 是 "cc-bridge"，但落地的主二进制取 Cargo package 名，
  ; 实际文件是 cc-bridge-desktop.exe。写死会让规则的 program= 指向不存在的文件——
  ; netsh 照样返回 0、规则看着也在，却永远不生效，于是每次重装后用户都得手动点
  ; 一次「一键修复」才能连通（2026-10-20 修复）。
  ;
  ; 为何仍是「先删同名再加」而不是「存在就跳过」：安装器读不出规则里的 program
  ; 是否对得上（解析 netsh 文本太脆），跳过就会把上一版写错的废规则一直留着。
  ; 删+加是幂等的重建，路径正确后对用户已修好的规则无损。
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="cc-bridge" dir=in'
  Pop $0
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="cc-bridge (7823/TCP)" dir=in'
  Pop $0
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="cc-bridge (7823/TCP)" dir=in action=allow protocol=TCP localport=7823 profile=any enable=yes program="$INSTDIR\${MAINBINARYNAME}.exe"'
  Pop $0
  ${If} $0 == 0
    DetailPrint "防火墙规则已写入。"
  ${Else}
    StrCpy $CcbFirewallPending 1
    DetailPrint "写入防火墙规则未成功（通常是安装器未提权）。首次启动后在「连接」页点「一键修复」即可。"
  ${EndIf}

  ; ─── 桌面快捷方式显示名：cc-bridge → CC Bridge ───
  ; productName 保持 "cc-bridge" 不动：改它会牵动安装目录、卸载注册表 DisplayName、
  ; macOS 的 .app 名，以及 build.yml 里 6+ 处写死的 cc-bridge.app 路径。这里只改
  ; 桌面图标的名字，安装目录与开始菜单维持原样。
  ;
  ; 时序（本机 Tauri CLI 2.12.4 的 installer.nsi）：CreateOrUpdateDesktopShortcut
  ; 在 NSIS_HOOK_POSTINSTALL 之前调用，所以这里能拿到刚创建/已存在的 cc-bridge.lnk。
  ; 更新模式 /UPDATE 下那个函数会直接 Return（不重建快捷方式），但本钩子照样执行
  ; ⇒ 存量用户升级时正好在这里完成改名。
  ;
  ; 用 Rename 而不是 Delete + CreateShortcut：保留 .lnk 里模板写好的 AppUserModelId
  ; 以及用户可能改过的图标/兼容性设置。只处理目标确实指向本程序的旧图标。
  !insertmacro IsShortcutTarget "$DESKTOP\cc-bridge.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
  Pop $R0
  ${If} $R0 = 1
    ${If} ${FileExists} "$DESKTOP\CC Bridge.lnk"
      ; 已经改过名：只有新图标也指向本程序时才删旧名，绝不误删用户自己的文件。
      !insertmacro IsShortcutTarget "$DESKTOP\CC Bridge.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
      Pop $R1
      ${If} $R1 = 1
        Delete "$DESKTOP\cc-bridge.lnk"
      ${EndIf}
    ${Else}
      ClearErrors
      Rename "$DESKTOP\cc-bridge.lnk" "$DESKTOP\CC Bridge.lnk"
      ${If} ${Errors}
        DetailPrint "桌面快捷方式改名失败，保留原名 cc-bridge。"
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  DetailPrint "清理 Windows 防火墙入站规则..."
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="cc-bridge (7823/TCP)" dir=in'
  Pop $0
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="cc-bridge" dir=in'
  Pop $0

  ; 卸载时模板只删 productName 同名的 cc-bridge.lnk；品牌名的那个要自己清掉，
  ; 否则卸载后桌面会留一个指向已删除 exe 的死图标。
  ; /UPDATE 模式下模板自己也不删快捷方式，这里跟着跳过。
  ${If} $UpdateMode <> 1
    !insertmacro IsShortcutTarget "$DESKTOP\CC Bridge.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $R0
    ${If} $R0 = 1
      Delete "$DESKTOP\CC Bridge.lnk"
    ${EndIf}
  ${EndIf}
!macroend
