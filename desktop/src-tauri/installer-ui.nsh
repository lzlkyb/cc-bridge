; Skin the existing MUI controls so NSIS still owns validation, progress, and keyboard actions.
Var CcbSkinned
Var CcbSkinModule
Var CcbLogo
Var CcbShortcutCheckbox
Var CcbShortcutState
Var CcbStarted
Var CcbPhase
Var CcbPercent
Var CcbStep1
Var CcbStep2
Var CcbStep3
Var CcbAutoLaunch

!define CCB_WIDTH 758
!define CCB_HEIGHT 500
!define CCB_RAIL 221
!define CCB_LEFT 252
!define CCB_CONTENT 476
!define CCB_BODY_TOP 118
!define CCB_BODY_HEIGHT 304
!define CCB_ACTION_Y 443
!define CCB_SKIN "$PLUGINSDIR\ccb-installer-skin.dll"
!define CCB_STEP_MESSAGE 0x8028 ; WM_APP + 40 in installer-skin.cpp
!addplugindir "${CCB_INSTALLER_DIR}\target\installer-skin"

LangString CcbCaption      ${LANG_ENGLISH} "CC Bridge Setup"
LangString CcbInstall      ${LANG_ENGLISH} "Install CC Bridge"
LangString CcbIntro        ${LANG_ENGLISH} "Use remote terminals and Claude Code in one place."
LangString CcbLocation     ${LANG_ENGLISH} "Installation location"
LangString CcbBrowse       ${LANG_ENGLISH} "Change location"
LangString CcbShortcut     ${LANG_ENGLISH} "Create a desktop shortcut"
LangString CcbUserScope    ${LANG_ENGLISH} "For this Windows user"
LangString CcbInstalling   ${LANG_ENGLISH} "Installing CC Bridge"
LangString CcbInstalled    ${LANG_ENGLISH} "Installation complete"
LangString CcbInstalledBody ${LANG_ENGLISH} "Open CC Bridge to connect to your first workspace."
LangString CcbInstalledPendingBody ${LANG_ENGLISH} "CC Bridge is installed and ready to open."
LangString CcbLaunch       ${LANG_ENGLISH} "Launch CC Bridge when finished"
LangString CcbFinish       ${LANG_ENGLISH} "Finish"
LangString CcbFirewall     ${LANG_ENGLISH} "Local network connections may need permission"
LangString CcbFirewallHelp ${LANG_ENGLISH} "If other devices cannot connect, open Connect, choose One-click repair, and approve the Windows prompt."
LangString CcbCancel       ${LANG_ENGLISH} "Exit CC Bridge Setup? You can run the installer again later."
LangString CcbUpdate       ${LANG_ENGLISH} "Update CC Bridge"
LangString CcbUpdateAction ${LANG_ENGLISH} "Update CC Bridge"
LangString CcbExistingLocation ${LANG_ENGLISH} "Existing installation location"
LangString CcbUpdating     ${LANG_ENGLISH} "Updating CC Bridge"
LangString CcbKeepSettings ${LANG_ENGLISH} "Keep existing settings and shortcuts."
LangString CcbDiskSpaceInstall ${LANG_ENGLISH} "Not enough disk space. Choose another drive or free up space."
LangString CcbDiskSpaceUpgrade ${LANG_ENGLISH} "Not enough disk space. Free up space on the current drive."
LangString CcbUpdated      ${LANG_ENGLISH} "Update complete"
LangString CcbUpdatedBody  ${LANG_ENGLISH} "CC Bridge was updated to v${VERSION}. Your settings are ready to use."
LangString CcbCheckingPrevious ${LANG_ENGLISH} "Checking that the previous version has closed"
LangString CcbWaitingForExit   ${LANG_ENGLISH} "Waiting for the previous version to close"
LangString CcbExitTimeout      ${LANG_ENGLISH} "The previous version of CC Bridge is still open. Close it and retry the update."
LangString CcbWritingUpdate    ${LANG_ENGLISH} "Writing update files"
LangString CcbPreparingLaunch ${LANG_ENGLISH} "Preparing to launch the updated app"
LangString CcbWriteFailed      ${LANG_ENGLISH} "Setup could not write to the installation folder. Close CC Bridge, check folder permissions, and try again."
LangString CcbUpdateFailed     ${LANG_ENGLISH} "Update incomplete"
LangString CcbUpdateFailedHelp ${LANG_ENGLISH} "Check the details below, then close this window and try the update again."

LangString CcbCaption      ${LANG_SIMPCHINESE} "CC Bridge 安装程序"
LangString CcbInstall      ${LANG_SIMPCHINESE} "安装 CC Bridge"
LangString CcbIntro        ${LANG_SIMPCHINESE} "在一个地方使用远程终端与 Claude Code。"
LangString CcbLocation     ${LANG_SIMPCHINESE} "安装位置"
LangString CcbBrowse       ${LANG_SIMPCHINESE} "更改位置"
LangString CcbShortcut     ${LANG_SIMPCHINESE} "创建桌面快捷方式"
LangString CcbUserScope    ${LANG_SIMPCHINESE} "为当前 Windows 用户安装。"
LangString CcbInstalling   ${LANG_SIMPCHINESE} "正在安装 CC Bridge"
LangString CcbInstalled    ${LANG_SIMPCHINESE} "安装完成"
LangString CcbInstalledBody ${LANG_SIMPCHINESE} "打开 CC Bridge，连接你的第一个工作区。"
LangString CcbInstalledPendingBody ${LANG_SIMPCHINESE} "CC Bridge 已安装，可以先打开应用。"
LangString CcbLaunch       ${LANG_SIMPCHINESE} "完成后启动 CC Bridge"
LangString CcbFinish       ${LANG_SIMPCHINESE} "完成"
LangString CcbFirewall     ${LANG_SIMPCHINESE} "其他设备可能暂时无法通过局域网连接"
LangString CcbFirewallHelp ${LANG_SIMPCHINESE} "如需从其他设备连接，请打开应用的「连接」页，点击「一键修复」，并按 Windows 提示授权。"
LangString CcbCancel       ${LANG_SIMPCHINESE} "要退出 CC Bridge 安装程序吗？你可以稍后重新运行安装程序。"
LangString CcbUpdate       ${LANG_SIMPCHINESE} "更新 CC Bridge"
LangString CcbUpdateAction ${LANG_SIMPCHINESE} "更新 CC Bridge"
LangString CcbExistingLocation ${LANG_SIMPCHINESE} "现有安装位置"
LangString CcbUpdating     ${LANG_SIMPCHINESE} "正在更新 CC Bridge"
LangString CcbKeepSettings ${LANG_SIMPCHINESE} "沿用现有设置和快捷方式。"
LangString CcbDiskSpaceInstall ${LANG_SIMPCHINESE} "磁盘空间不足。请更改安装位置或释放磁盘空间。"
LangString CcbDiskSpaceUpgrade ${LANG_SIMPCHINESE} "磁盘空间不足。请释放现有磁盘的空间后重试。"
LangString CcbUpdated      ${LANG_SIMPCHINESE} "更新完成"
LangString CcbUpdatedBody  ${LANG_SIMPCHINESE} "CC Bridge 已更新到 v${VERSION}，可继续使用原有设置。"
LangString CcbCheckingPrevious ${LANG_SIMPCHINESE} "正在检查旧版是否已退出"
LangString CcbWaitingForExit   ${LANG_SIMPCHINESE} "正在等待旧版退出"
LangString CcbExitTimeout      ${LANG_SIMPCHINESE} "旧版 CC Bridge 尚未退出。请关闭旧版后重试更新。"
LangString CcbWritingUpdate    ${LANG_SIMPCHINESE} "正在写入更新文件"
LangString CcbPreparingLaunch ${LANG_SIMPCHINESE} "正在准备启动新版"
LangString CcbWriteFailed      ${LANG_SIMPCHINESE} "无法写入安装目录。请退出 CC Bridge，检查目录权限后重新运行安装包。"
LangString CcbUpdateFailed     ${LANG_SIMPCHINESE} "更新未完成"
LangString CcbUpdateFailedHelp ${LANG_SIMPCHINESE} "请查看下方详情，关闭此窗口后重试更新。"

LangString CcbClose ${LANG_ENGLISH} "Close"
LangString CcbCancelAction ${LANG_ENGLISH} "Cancel"
LangString CcbWaitNote ${LANG_ENGLISH} "Keep this window open."
LangString CcbInstallHint ${LANG_ENGLISH} "Your workspace will be ready shortly."
LangString CcbAutoLaunchHint ${LANG_ENGLISH} "The new version will open automatically."
LangString CcbInstallingAction ${LANG_ENGLISH} "Installing…"
LangString CcbUpdatingAction ${LANG_ENGLISH} "Updating…"
LangString CcbInstallDetails ${LANG_ENGLISH} "View installation details"
LangString CcbUpdateDetails ${LANG_ENGLISH} "View update details"
LangString CcbPrepareInstall ${LANG_ENGLISH} "Preparing installation"
LangString CcbWriteInstall ${LANG_ENGLISH} "Installing application files"
LangString CcbFinishInstall ${LANG_ENGLISH} "Finishing setup"
LangString CcbFinishUpdate ${LANG_ENGLISH} "Finishing update"
LangString CcbStepInstall ${LANG_ENGLISH} "Install files"
LangString CcbStepFinish ${LANG_ENGLISH} "Finish setup"
LangString CcbStepWait ${LANG_ENGLISH} "Close previous version"
LangString CcbStepUpdate ${LANG_ENGLISH} "Write update"
LangString CcbStepUpdated ${LANG_ENGLISH} "Finish update"
LangString CcbStepLaunch ${LANG_ENGLISH} "Prepare to launch"

LangString CcbClose ${LANG_SIMPCHINESE} "关闭"
LangString CcbCancelAction ${LANG_SIMPCHINESE} "取消"
LangString CcbWaitNote ${LANG_SIMPCHINESE} "请保持窗口开启。"
LangString CcbInstallHint ${LANG_SIMPCHINESE} "稍等片刻，你的工作区即将就绪。"
LangString CcbAutoLaunchHint ${LANG_SIMPCHINESE} "成功后自动启动新版"
LangString CcbInstallingAction ${LANG_SIMPCHINESE} "正在安装…"
LangString CcbUpdatingAction ${LANG_SIMPCHINESE} "正在更新…"
LangString CcbInstallDetails ${LANG_SIMPCHINESE} "查看安装详情"
LangString CcbUpdateDetails ${LANG_SIMPCHINESE} "查看更新详情"
LangString CcbPrepareInstall ${LANG_SIMPCHINESE} "准备安装"
LangString CcbWriteInstall ${LANG_SIMPCHINESE} "正在安装应用文件"
LangString CcbFinishInstall ${LANG_SIMPCHINESE} "正在完成安装设置"
LangString CcbFinishUpdate ${LANG_SIMPCHINESE} "正在完成更新"
LangString CcbStepInstall ${LANG_SIMPCHINESE} "安装应用"
LangString CcbStepFinish ${LANG_SIMPCHINESE} "完成设置"
LangString CcbStepWait ${LANG_SIMPCHINESE} "等待旧版退出"
LangString CcbStepUpdate ${LANG_SIMPCHINESE} "写入更新"
LangString CcbStepUpdated ${LANG_SIMPCHINESE} "完成更新"
LangString CcbStepLaunch ${LANG_SIMPCHINESE} "准备启动新版"

!macro CcbAbortOnWriteError
  ${If} ${Errors}
    StrCpy $CcbFailureDetail "$(CcbWriteFailed)"
    Abort "$(CcbWriteFailed)"
  ${EndIf}
!macroend

; For compact/high-contrast setups let the original dialog scale its controls.
!macro CcbMoveDialog control x y width height
  System::Call '*(i ${x}, i ${y}, i ${width}, i ${height}) p .r9'
  System::Call 'user32::MapDialogRect(p $HWNDPARENT, p r9)'
  System::Call '*$9(i.r5, i.r6, i.r7, i.r8)'
  System::Free $9
  System::Call 'user32::MoveWindow(p ${control}, i r5, i r6, i r7, i r8, i 1)'
!macroend

!macro CcbPlace control x y width height
  System::Call '${CCB_SKIN}::CcbPlace(p ${control}, i ${x}, i ${y}, i ${width}, i ${height})'
!macroend

!macro CcbStyle control role data
  System::Call '${CCB_SKIN}::CcbStyle(p ${control}, w "${role}", p ${data})'
!macroend

!macro CcbFont control font
  System::Call '${CCB_SKIN}::CcbFont(p ${control}, w "${font}")'
!macroend

!macro CcbLabel result parent role data font text x y width height
  System::Call 'user32::CreateWindowExW(i 0, w "STATIC", w "${text}", i ${WS_CHILD}|${WS_VISIBLE}, i 0, i 0, i 0, i 0, p ${parent}, p 0, p 0, p 0) p .s'
  Pop ${result}
  !insertmacro CcbFont ${result} ${font}
  !insertmacro CcbPlace ${result} ${x} ${y} ${width} ${height}
  !insertmacro CcbStyle ${result} ${role} ${data}
!macroend

!macro CcbStage step text
  ${If} $CcbPhase != ""
    SendMessage $CcbPhase ${WM_SETTEXT} 0 "STR:${text}"
    ; Update the markers on the GUI thread, where the control subclasses are owned.
    SendMessage $CcbStep1 ${CCB_STEP_MESSAGE} ${step} 1
    SendMessage $CcbStep2 ${CCB_STEP_MESSAGE} ${step} 2
    SendMessage $CcbStep3 ${CCB_STEP_MESSAGE} ${step} 3
  ${EndIf}
!macroend

Function CcbInitWindow
  ${If} $PassiveMode = 1
  ${AndIf} $UpdateMode <> 1
    Return
  ${EndIf}
  StrCpy $CcbShortcutState ${BST_CHECKED}

  ; The control subclasses need the plugin until NSIS destroys the setup window.
  ccb-installer-skin::CcbBindInstaller /NOUNLOAD
  System::Call 'kernel32::GetModuleHandleW(w "${CCB_SKIN}") p .s'
  Pop $CcbSkinModule
  ${If} $CcbSkinModule == 0
    Return
  ${EndIf}
  System::Call '${CCB_SKIN}::CcbInit(p $HWNDPARENT, i ${CCB_WIDTH}, i ${CCB_HEIGHT}, i ${CCB_RAIL}) i .s'
  Pop $CcbSkinned
  ${If} $CcbSkinned <> 1
    Return
  ${EndIf}

  GetDlgItem $0 $HWNDPARENT 1018 ; standard page placeholder
  !insertmacro CcbPlace $0 ${CCB_LEFT} ${CCB_BODY_TOP} ${CCB_CONTENT} ${CCB_BODY_HEIGHT}
  GetDlgItem $0 $HWNDPARENT 1044 ; full-window finish page placeholder
  !insertmacro CcbPlace $0 0 0 ${CCB_WIDTH} 425
  GetDlgItem $0 $HWNDPARENT 1046 ; header bitmap
  ShowWindow $0 ${SW_HIDE}
  GetDlgItem $0 $HWNDPARENT 1036 ; header divider
  ShowWindow $0 ${SW_HIDE}
  ShowWindow $mui.Header.Background ${SW_HIDE}
  ShowWindow $mui.Branding.Background ${SW_HIDE}
  !insertmacro CcbPlace $mui.Header.Text ${CCB_LEFT} 29 ${CCB_CONTENT} 37
  !insertmacro CcbPlace $mui.Header.SubText ${CCB_LEFT} 73 ${CCB_CONTENT} 26
  !insertmacro CcbPlace $mui.Line.Standard 0 0 0 0
  !insertmacro CcbPlace $mui.Line.FullWindow 0 0 0 0
  !insertmacro CcbLabel $0 $HWNDPARENT rule 0 body "" ${CCB_LEFT} 427 ${CCB_CONTENT} 1
  !insertmacro CcbPlace $mui.Branding.Text ${CCB_LEFT} 452 230 21
  !insertmacro CcbPlace $mui.Button.Back 410 ${CCB_ACTION_Y} 90 39
  !insertmacro CcbPlace $mui.Button.Cancel 508 ${CCB_ACTION_Y} 60 39
  !insertmacro CcbPlace $mui.Button.Next 578 ${CCB_ACTION_Y} 150 39

  !insertmacro CcbFont $mui.Header.Text title
  !insertmacro CcbFont $mui.Header.SubText body
  !insertmacro CcbFont $mui.Branding.Text small
  !insertmacro CcbFont $mui.Button.Back action
  !insertmacro CcbFont $mui.Button.Cancel action
  !insertmacro CcbFont $mui.Button.Next action
  !insertmacro CcbStyle $mui.Header.Text ink 0
  !insertmacro CcbStyle $mui.Header.SubText muted 0
  !insertmacro CcbStyle $mui.Branding.Text muted 0
  !insertmacro CcbStyle $mui.Button.Back button 0
  !insertmacro CcbStyle $mui.Button.Cancel button 0
  !insertmacro CcbStyle $mui.Button.Next primary 0

  Call CcbDrawBrandRail
FunctionEnd

Function CcbDrawBrandRail
  !if "${INSTALLERICON}" != ""
    File "/oname=$PLUGINSDIR\ccb-setup.ico" "${INSTALLERICON}"
    System::Call 'user32::GetDpiForWindow(p $HWNDPARENT) i.r1'
    System::Call 'kernel32::MulDiv(i 116, i r1, i 96) i.r1'
    System::Call 'user32::LoadImageW(p 0, w "$PLUGINSDIR\ccb-setup.ico", i 1, i r1, i r1, i 0x10) p .s'
    Pop $CcbLogo
  !else
    System::Call 'shell32::ExtractIconExW(w "$EXEPATH", i 0, *p .s, p 0, i 1) i'
    Pop $CcbLogo
  !endif
  !insertmacro CcbLabel $0 $HWNDPARENT ink 0 action "CC Bridge" 26 29 166 24
  !insertmacro CcbLabel $0 $HWNDPARENT art $CcbLogo body "" 26 76 168 116
  !insertmacro CcbLabel $0 $HWNDPARENT muted 0 small "Windows" 26 220 171 23
  !insertmacro CcbLabel $0 $HWNDPARENT muted 0 title "v" 26 262 15 30
  !insertmacro CcbLabel $0 $HWNDPARENT ink 0 version "${VERSION}" 44 241 169 58
FunctionEnd

Function CcbShowOptions
  !insertmacro MUI_HEADER_TEXT "$(CcbInstall)" "$(CcbIntro)"
  SendMessage $mui.Button.Next ${WM_SETTEXT} 0 "STR:$(CcbInstall)"
  SendMessage $mui.DirectoryPage.BrowseButton ${WM_SETTEXT} 0 "STR:$(CcbBrowse)"
  StrCpy $CcbShortcutCheckbox 0
  !if "${LICENSE}" == ""
    !if "${INSTALLMODE}" != "both"
      ${If} $CcbMaintenanceShown != 1
        ShowWindow $mui.Button.Back ${SW_HIDE}
      ${EndIf}
    !endif
  !endif
  ${If} $CcbManualUpgrade = 1
    !insertmacro MUI_HEADER_TEXT "$(CcbUpdate)" "$CcbPreviousVersion → ${VERSION}"
    SendMessage $mui.Button.Next ${WM_SETTEXT} 0 "STR:$(CcbUpdateAction)"
    SendMessage $mui.DirectoryPage.Directory ${EM_SETREADONLY} 1 0
    ShowWindow $mui.DirectoryPage.BrowseButton ${SW_HIDE}
    StrCpy $CcbShortcutState ${BST_UNCHECKED}
  ${ElseIf} $NoShortcutMode = 1
  ${OrIf} $UpdateMode = 1
    StrCpy $CcbShortcutState ${BST_UNCHECKED}
  ${Else}
    System::Call 'user32::CreateWindowExW(i 0, w "${__NSD_CheckBox_CLASS}", w "$(CcbShortcut)", i ${__NSD_CheckBox_STYLE}, i 0, i 0, i 0, i 0, p $mui.DirectoryPage, p 0, p 0, p 0) p.s'
    Pop $CcbShortcutCheckbox
    ${NSD_SetState} $CcbShortcutCheckbox $CcbShortcutState
  ${EndIf}
  SendMessage $mui.DirectoryPage.Directory ${EM_SETSEL} 0 0

  ${If} $CcbSkinned = 1
    Call CcbShowDirectoryCard
  ${Else}
    ShowWindow $mui.DirectoryPage.Text ${SW_HIDE}
    ${If} $CcbManualUpgrade = 1
      SendMessage $mui.Branding.Text ${WM_SETTEXT} 0 "STR:$(CcbKeepSettings)"
      ${If} $CcbSkinModule != 0
        System::Call '${CCB_SKIN}::CcbDirectory(p $mui.DirectoryPage, p 0, p 0, p 0)'
      ${EndIf}
    ${Else}
      !if "${INSTALLMODE}" == "currentUser"
        SendMessage $mui.Branding.Text ${WM_SETTEXT} 0 "STR:$(CcbUserScope)"
      !endif
    ${EndIf}
    ${If} $CcbShortcutCheckbox != 0
      ; The stock directory box and disk-space rows occupy the bottom of this page.
      SendMessage $mui.DirectoryPage.Text ${WM_GETFONT} 0 0 $0
      SendMessage $CcbShortcutCheckbox ${WM_SETFONT} $0 1
      !insertmacro CcbMoveDialog $CcbShortcutCheckbox 0 25 250 18
    ${EndIf}
  ${EndIf}
FunctionEnd

Function CcbShowDirectoryCard
  !insertmacro CcbPlace $mui.DirectoryPage ${CCB_LEFT} ${CCB_BODY_TOP} ${CCB_CONTENT} ${CCB_BODY_HEIGHT}
  SendMessage $mui.Branding.Text ${WM_SETTEXT} 0 "STR:"
  SendMessage $mui.Button.Cancel ${WM_SETTEXT} 0 "STR:$(CcbCancelAction)"
  !insertmacro CcbLabel $0 $mui.DirectoryPage folder 0 body "" 16 20 18 18
  SendMessage $mui.DirectoryPage.Text ${WM_SETTEXT} 0 "STR:$(CcbLocation)"
  !insertmacro CcbFont $mui.DirectoryPage.Text action
  !insertmacro CcbFont $mui.DirectoryPage.Directory body
  !insertmacro CcbFont $mui.DirectoryPage.BrowseButton action
  ShowWindow $mui.DirectoryPage.DirectoryBox ${SW_HIDE}
  !insertmacro CcbPlace $mui.DirectoryPage.Text 41 16 285 26
  !insertmacro CcbStyle $mui.DirectoryPage.Text ink 1
  !insertmacro CcbPlace $mui.DirectoryPage.Directory 16 47 442 21
  !insertmacro CcbStyle $mui.DirectoryPage.Directory edit 0
  SendMessage $mui.DirectoryPage.Directory ${EM_SETMARGINS} 3 0
  !insertmacro CcbPlace $mui.DirectoryPage.BrowseButton 346 16 116 26
  !insertmacro CcbStyle $mui.DirectoryPage.BrowseButton link 0

  ; Keep NSIS's native volume measurements and allow room for the English captions.
  StrCpy $3 150
  ${If} $LANGUAGE = ${LANG_ENGLISH}
    StrCpy $3 187
  ${EndIf}
  IntOp $4 $3 - 27
  IntOp $5 460 - $3
  !insertmacro CcbPlace $mui.DirectoryPage.SpaceRequired 16 79 $4 22
  !insertmacro CcbPlace $mui.DirectoryPage.SpaceAvailable $3 79 $5 22
  !insertmacro CcbStyle $mui.DirectoryPage.SpaceRequired diskSpace 0
  !insertmacro CcbStyle $mui.DirectoryPage.SpaceAvailable diskSpace 1
  !insertmacro CcbFont $mui.DirectoryPage.SpaceRequired small
  !insertmacro CcbFont $mui.DirectoryPage.SpaceAvailable small

  StrCpy $1 0
  ${If} $CcbManualUpgrade = 1
    !insertmacro CcbStyle $mui.Button.Next primary 0
    SendMessage $mui.DirectoryPage.Text ${WM_SETTEXT} 0 "STR:$(CcbExistingLocation)"
    !insertmacro CcbLabel $1 $mui.DirectoryPage muted 0 small "$(CcbKeepSettings)" 0 121 ${CCB_CONTENT} 24
    StrCpy $2 "$(CcbDiskSpaceUpgrade)"
  ${Else}
    !insertmacro CcbStyle $mui.Button.Next install 0
    StrCpy $3 121
    ${If} $CcbShortcutCheckbox != 0
      !insertmacro CcbPlace $CcbShortcutCheckbox 0 125 350 28
      !insertmacro CcbFont $CcbShortcutCheckbox body
      !insertmacro CcbStyle $CcbShortcutCheckbox check 0
      StrCpy $3 156
    ${EndIf}
    !if "${INSTALLMODE}" == "currentUser"
      !insertmacro CcbLabel $1 $mui.DirectoryPage muted 0 small "$(CcbUserScope)" 0 $3 ${CCB_CONTENT} 20
    !endif
    StrCpy $2 "$(CcbDiskSpaceInstall)"
  ${EndIf}
  !insertmacro CcbLabel $0 $mui.DirectoryPage diskWarning 0 small "$2" 16 103 442 25
  ShowWindow $0 ${SW_HIDE}
  System::Call '${CCB_SKIN}::CcbDirectory(p $mui.DirectoryPage, p r0, p r1, p $CcbShortcutCheckbox)'
  ; The path starts as a readable summary and becomes a native edit on focus.
  System::Call 'user32::IsWindowEnabled(p $mui.Button.Next) i .r2'
  ${If} $2 != 0
    ${NSD_SetFocus} $mui.Button.Next
  ${ElseIf} $CcbManualUpgrade = 1
    ${NSD_SetFocus} $mui.Button.Cancel
  ${Else}
    ${NSD_SetFocus} $mui.DirectoryPage.BrowseButton
  ${EndIf}
FunctionEnd

Function CcbSaveOptions
  ${If} $CcbShortcutCheckbox != 0
  ${AndIf} $CcbShortcutCheckbox != ""
    ${NSD_GetState} $CcbShortcutCheckbox $CcbShortcutState
  ${EndIf}
FunctionEnd

Function CcbShowProgress
  StrCpy $CcbFailureTitle "$(MUI_TEXT_ABORT_TITLE)"
  StrCpy $CcbFailureDetail "$(MUI_TEXT_ABORT_SUBTITLE)"
  ${If} $PassiveMode = 1
  ${AndIf} $UpdateMode <> 1
    Return
  ${EndIf}
  StrCpy $CcbStarted 1
  !insertmacro MUI_HEADER_TEXT "$(CcbInstalling)" "$(CcbInstallHint)"
  ${If} $UpdateMode = 1
  ${OrIf} $CcbManualUpgrade = 1
    StrCpy $0 "$(CcbWaitNote)"
    ${If} $CcbPreviousVersion != ""
      StrCpy $0 "$CcbPreviousVersion → ${VERSION}"
    ${EndIf}
    ${If} $PassiveMode = 1
      ${GetOptions} $CMDLINE "/R" $1
      ${IfNot} ${Errors}
        StrCpy $CcbAutoLaunch 1
        StrCpy $0 "$(CcbAutoLaunchHint)"
        ${If} $CcbPreviousVersion != ""
          StrCpy $0 "$CcbPreviousVersion → ${VERSION} · $(CcbAutoLaunchHint)"
        ${EndIf}
      ${EndIf}
    ${EndIf}
    !insertmacro MUI_HEADER_TEXT "$(CcbUpdating)" "$0"
    StrCpy $CcbFailureTitle "$(CcbUpdateFailed)"
    StrCpy $CcbFailureDetail "$(CcbUpdateFailedHelp)"
  ${EndIf}
  SendMessage $mui.Branding.Text ${WM_SETTEXT} 0 "STR:$(CcbWaitNote)"
  ShowWindow $mui.Button.Back ${SW_HIDE}
  ShowWindow $mui.Button.Next ${SW_HIDE}
  ${If} $CcbSkinned != 1
    Return
  ${EndIf}
  !insertmacro CcbPlace $mui.InstFilesPage ${CCB_LEFT} ${CCB_BODY_TOP} ${CCB_CONTENT} ${CCB_BODY_HEIGHT}
  !insertmacro CcbStyle $mui.InstFilesPage page 0
  ShowWindow $mui.InstFilesPage.Text ${SW_HIDE}
  !insertmacro CcbLabel $CcbPhase $mui.InstFilesPage ink 0 action "$(CcbPrepareInstall)" 0 9 373 28
  !insertmacro CcbLabel $CcbPercent $mui.InstFilesPage percent 0 title "0%" 377 0 99 35
  !insertmacro CcbPlace $mui.InstFilesPage.ProgressBar 0 43 ${CCB_CONTENT} 6
  !insertmacro CcbStyle $mui.InstFilesPage.ProgressBar progress $CcbPercent
  !insertmacro CcbPlace $mui.InstFilesPage.ShowLogButton 0 98 210 25
  !insertmacro CcbFont $mui.InstFilesPage.ShowLogButton small
  !insertmacro CcbStyle $mui.InstFilesPage.ShowLogButton details $mui.InstFilesPage.Log
  !insertmacro CcbStyle $mui.InstFilesPage.Log log 0
  !insertmacro CcbPlace $mui.InstFilesPage.Log 0 128 ${CCB_CONTENT} 88
  !insertmacro CcbPlace $mui.Button.Cancel 606 ${CCB_ACTION_Y} 122 39
  !insertmacro CcbLabel $CcbStep1 $mui.InstFilesPage step 1 small "$(CcbPrepareInstall)" 0 56 141 22
  !insertmacro CcbLabel $CcbStep2 $mui.InstFilesPage step 0 small "$(CcbStepInstall)" 148 56 126 22
  !insertmacro CcbLabel $CcbStep3 $mui.InstFilesPage step 0 small "$(CcbStepFinish)" 281 56 190 22
  SendMessage $mui.Button.Cancel ${WM_SETTEXT} 0 "STR:$(CcbInstallingAction)"
  SendMessage $mui.InstFilesPage.ShowLogButton ${WM_SETTEXT} 0 "STR:$(CcbInstallDetails)"
  ${If} $UpdateMode = 1
  ${OrIf} $CcbManualUpgrade = 1
    SendMessage $mui.Button.Cancel ${WM_SETTEXT} 0 "STR:$(CcbUpdatingAction)"
    SendMessage $mui.InstFilesPage.ShowLogButton ${WM_SETTEXT} 0 "STR:$(CcbUpdateDetails)"
    SendMessage $CcbPhase ${WM_SETTEXT} 0 "STR:$(CcbCheckingPrevious)"
    SendMessage $CcbStep1 ${WM_SETTEXT} 0 "STR:$(CcbStepWait)"
    SendMessage $CcbStep2 ${WM_SETTEXT} 0 "STR:$(CcbStepUpdate)"
    SendMessage $CcbStep3 ${WM_SETTEXT} 0 "STR:$(CcbStepUpdated)"
    ${If} $CcbAutoLaunch = 1
      SendMessage $CcbStep3 ${WM_SETTEXT} 0 "STR:$(CcbStepLaunch)"
    ${EndIf}
  ${EndIf}
FunctionEnd

Function CcbLeaveProgress
  IfAbort ccb_update_failed
  Return

  ccb_update_failed:
  ShowWindow $mui.InstFilesPage.Text ${SW_HIDE}
  ShowWindow $mui.InstFilesPage.ProgressBar ${SW_HIDE}
  ${If} $CcbSkinned = 1
    ; The page remains live on abort. Replace the progress group with the error and real log.
    ShowWindow $CcbPhase ${SW_HIDE}
    ShowWindow $CcbPercent ${SW_HIDE}
    ShowWindow $CcbStep1 ${SW_HIDE}
    ShowWindow $CcbStep2 ${SW_HIDE}
    ShowWindow $CcbStep3 ${SW_HIDE}
    ShowWindow $mui.Branding.Text ${SW_HIDE}
    !insertmacro CcbPlace $mui.InstFilesPage ${CCB_LEFT} 84 ${CCB_CONTENT} 338
    !insertmacro CcbLabel $0 $mui.InstFilesPage error 0 action "$CcbFailureDetail" 0 0 ${CCB_CONTENT} 57
    StrCpy $CcbFailureDetail ""
    !insertmacro CcbPlace $mui.InstFilesPage.ShowLogButton 0 70 210 25
    !insertmacro CcbPlace $mui.InstFilesPage.Log 0 99 ${CCB_CONTENT} 112
    !insertmacro CcbStyle $mui.Button.Cancel primary 0
    !insertmacro CcbPlace $mui.Button.Cancel 612 ${CCB_ACTION_Y} 116 39
    System::Call '${CCB_SKIN}::CcbClose(p $mui.Button.Cancel, p $mui.Button.Back, w "$(CcbClose)")'
  ${Else}
    ShowWindow $mui.InstFilesPage.ShowLogButton ${SW_HIDE}
  ${EndIf}
  ShowWindow $mui.InstFilesPage.Log ${SW_SHOW}
FunctionEnd

Function CcbShowFinish
  ShowWindow $mui.Button.Next ${SW_SHOW}
  ; Keep the stock reboot page intact if NSIS needs to show it.
  ${If} ${RebootFlag}
    Return
  ${EndIf}
  ShowWindow $mui.Button.Back ${SW_HIDE}
  ShowWindow $mui.Button.Cancel ${SW_HIDE}
  ShowWindow $mui.FinishPage.Image ${SW_HIDE}
  SendMessage $mui.Branding.Text ${WM_SETTEXT} 0 "STR:"
  ${If} $CcbManualUpgrade = 1
  ${OrIf} $UpdateMode = 1
    SendMessage $mui.FinishPage.Title ${WM_SETTEXT} 0 "STR:$(CcbUpdated)"
    SendMessage $mui.FinishPage.Text ${WM_SETTEXT} 0 "STR:$(CcbUpdatedBody)"
  ${ElseIf} $CcbFirewallPending = 1
    SendMessage $mui.FinishPage.Text ${WM_SETTEXT} 0 "STR:$(CcbInstalledPendingBody)"
  ${EndIf}

  ${If} $CcbSkinned != 1
    !insertmacro CcbMoveDialog $mui.FinishPage.Title 18 17 278 25
    !insertmacro CcbMoveDialog $mui.FinishPage.Text 18 46 278 24
    ${If} $CcbFirewallPending = 1
      ${NSD_CreateLabel} 18u 76u 278u 16u "$(CcbFirewall)"
      Pop $0
      ${NSD_CreateLabel} 18u 94u 278u 37u "$(CcbFirewallHelp)"
      Pop $0
    ${EndIf}
    !insertmacro CcbMoveDialog $mui.FinishPage.Run 18 139 278 18
    Return
  ${EndIf}

  !insertmacro CcbPlace $mui.FinishPage ${CCB_LEFT} 0 ${CCB_CONTENT} 425
  !insertmacro CcbStyle $mui.FinishPage page 0
  !insertmacro CcbLabel $0 $mui.FinishPage success 0 body "" 0 30 36 36
  !insertmacro CcbPlace $mui.FinishPage.Title 47 29 429 37
  !insertmacro CcbPlace $mui.FinishPage.Text 0 73 ${CCB_CONTENT} 26
  !insertmacro CcbFont $mui.FinishPage.Title title
  !insertmacro CcbFont $mui.FinishPage.Text body
  !insertmacro CcbStyle $mui.FinishPage.Title ink 0
  !insertmacro CcbStyle $mui.FinishPage.Text muted 0
  ${If} $CcbFirewallPending = 1
    !insertmacro CcbLabel $0 $mui.FinishPage warning 0 body "" 0 108 ${CCB_CONTENT} 90
    System::Call 'user32::SetWindowPos(p r0, p 1, i 0, i 0, i 0, i 0, i 0x13)'
    !insertmacro CcbLabel $0 $mui.FinishPage warningText 0 action "$(CcbFirewall)" 41 121 420 32
    !insertmacro CcbLabel $0 $mui.FinishPage warningText 0 small "$(CcbFirewallHelp)" 41 153 420 36
    !insertmacro CcbPlace $mui.FinishPage.Run 0 210 400 28
  ${Else}
    !insertmacro CcbLabel $0 $mui.FinishPage folder 1 body "" 0 120 18 18
    !insertmacro CcbLabel $0 $mui.FinishPage muted 0 body "$INSTDIR" 27 115 449 24
    !insertmacro CcbPlace $mui.FinishPage.Run 0 154 400 28
  ${EndIf}
  !insertmacro CcbFont $mui.FinishPage.Run body
  !insertmacro CcbStyle $mui.FinishPage.Run check 0
  !insertmacro CcbStyle $mui.Button.Next primary 0
  !insertmacro CcbPlace $mui.Button.Next 612 ${CCB_ACTION_Y} 116 39
  ${NSD_SetFocus} $mui.Button.Next
FunctionEnd

Function CcbConfirmCancel
  ${If} $PassiveMode = 1
  ${OrIf} $CcbStarted = 1
    Return
  ${EndIf}
  MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "$(CcbCancel)" IDYES ccb_cancel
  Abort
  ccb_cancel:
FunctionEnd

Function .onGUIEnd
  ${If} $CcbSkinned = 1
    System::Call '${CCB_SKIN}::CcbShutdown()'
    ${If} $CcbLogo != 0
      System::Call 'user32::DestroyIcon(p $CcbLogo)'
    ${EndIf}
  ${EndIf}
  ; Release the loader's reference before NSIS deletes the extracted DLL.
  ${If} $CcbSkinModule != ""
  ${AndIf} $CcbSkinModule != 0
    System::Call 'kernel32::FreeLibrary(p $CcbSkinModule)'
  ${EndIf}
FunctionEnd
