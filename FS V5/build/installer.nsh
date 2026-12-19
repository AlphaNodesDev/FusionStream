; FusionStream installer customisation (electron-builder nsis.include).
; Opera-style flow: Welcome ("Accept and install" + Options link) -> optional Options -> progress -> Finish (Launch).
;
; Compile-order rules (this file is included BEFORE installer.nsi declares its Vars and includes MUI2,
; and it is compiled twice: with and without BUILD_UNINSTALLER; warnings are errors):
;  - top level holds only defines, guarded includes, fs* Vars (installer pass), macros, and un.fsGuiInit (uninstaller pass)
;  - every installer Function lives inside the hook macro that first needs it
;  - no electron-builder string-contains helper include (it has no include guard)

!include LogicLib.nsh
!include nsDialogs.nsh
!include WinMessages.nsh

!define FS_BG "050807"
!define FS_SURFACE "111A15"
!define FS_TEXT "F2FFF6"
!define FS_MUTED "B7C9BE"
!define FS_GREEN "2EE66B"
!define MUI_BGCOLOR "050807"
!define MUI_TEXTCOLOR "F2FFF6"
!define /ifndef PBM_SETBARCOLOR 0x0409
!define /ifndef PBM_SETBKCOLOR 0x2001
!define /ifndef BM_SETIMAGE 0x00F7
!define /ifndef SS_CENTER 0x1
; BS_BITMAP (0x80) | BS_FLAT (0x8000)
!define FS_BS_BITMAPFLAT 0x8080

!ifndef BUILD_UNINSTALLER
  !define MUI_CUSTOMFUNCTION_GUIINIT fsGuiInit
  Var fsShowOptions
  Var fsChosenDir
  Var fsDesktop
  Var fsStartMenu
  Var fsFontTitle
  Var fsFontBody
  Var fsFontSmall
  Var fsDlg
  Var fsImgLogo
  Var fsImgBtn
  Var fsCtlDir
  Var fsCtlDesk
  Var fsCtlStart
  Var fsLaunch
!else
  !define MUI_CUSTOMFUNCTION_UNGUIINIT un.fsGuiInit
  Function un.fsGuiInit
    SetCtlColors $HWNDPARENT ${FS_TEXT} ${FS_BG}
    GetDlgItem $0 $HWNDPARENT 1028
    ShowWindow $0 ${SW_HIDE}
    GetDlgItem $0 $HWNDPARENT 1256
    ShowWindow $0 ${SW_HIDE}
  FunctionEnd
!endif

; ---- helpers (macros only; no Vars of their own) ----
!macro fsShowCtl ID STATE
  GetDlgItem $0 $HWNDPARENT ${ID}
  ShowWindow $0 ${STATE}
!macroend

!macro fsHideHeader
  LockWindow on
  !insertmacro fsShowCtl 1034 ${SW_HIDE}
  !insertmacro fsShowCtl 1037 ${SW_HIDE}
  !insertmacro fsShowCtl 1038 ${SW_HIDE}
  !insertmacro fsShowCtl 1039 ${SW_HIDE}
  !insertmacro fsShowCtl 1046 ${SW_HIDE}
  !insertmacro fsShowCtl 1 ${SW_HIDE}
  !insertmacro fsShowCtl 2 ${SW_HIDE}
  !insertmacro fsShowCtl 3 ${SW_HIDE}
  LockWindow off
!macroend

!macro fsShowHeader
  LockWindow on
  !insertmacro fsShowCtl 1034 ${SW_SHOW}
  !insertmacro fsShowCtl 1037 ${SW_SHOW}
  !insertmacro fsShowCtl 1038 ${SW_SHOW}
  !insertmacro fsShowCtl 1046 ${SW_SHOW}
  !insertmacro fsShowCtl 2 ${SW_SHOW}
  LockWindow off
!macroend

; Turns a pushbutton into a bitmap face (falls back to the plain text button if the bitmap can't load).
!macro fsMakeImageButton CTL PATH W H
  System::Call 'user32::LoadImageW(p 0, w "${PATH}", i 0, i ${W}, i ${H}, i 0x10)p.s'
  Pop $fsImgBtn
  ${If} $fsImgBtn != 0
    ${NSD_AddStyle} ${CTL} ${FS_BS_BITMAPFLAT}
    System::Call 'uxtheme::SetWindowTheme(p ${CTL}, w " ", w " ")'
    SendMessage ${CTL} ${BM_SETIMAGE} 0 $fsImgBtn
  ${EndIf}
!macroend

!macro fsLabel X Y W H TEXT FONT COLOR CENTER
  ${NSD_CreateLabel} ${X} ${Y} ${W} ${H} "${TEXT}"
  Pop $0
  SetCtlColors $0 ${COLOR} transparent
  SendMessage $0 ${WM_SETFONT} ${FONT} 1
  !if "${CENTER}" == "1"
    ${NSD_AddStyle} $0 ${SS_CENTER}
  !endif
!macroend

!macro fsLink X Y W H TEXT HANDLER
  ${NSD_CreateLink} ${X} ${Y} ${W} ${H} "${TEXT}"
  Pop $0
  SetCtlColors $0 ${FS_GREEN} ${FS_BG}
  SendMessage $0 ${WM_SETFONT} $fsFontBody 1
  ${NSD_OnClick} $0 ${HANDLER}
!macroend

!macro fsFreeImages
  ${If} $fsImgBtn != 0
  ${AndIf} $fsImgBtn != ""
    System::Call 'gdi32::DeleteObject(p $fsImgBtn)'
    StrCpy $fsImgBtn 0
  ${EndIf}
  ${If} $fsImgLogo != ""
    ${NSD_FreeImage} $fsImgLogo
    StrCpy $fsImgLogo ""
  ${EndIf}
!macroend

; ---------------------------------------------------------------------------
; Welcome + Options pages
; ---------------------------------------------------------------------------
!macro customWelcomePage
!ifndef BUILD_UNINSTALLER
  Function fsGuiInit
    SetCtlColors $HWNDPARENT ${FS_TEXT} ${FS_BG}
    !insertmacro fsShowCtl 1028 ${SW_HIDE}
    !insertmacro fsShowCtl 1256 ${SW_HIDE}
    !insertmacro fsShowCtl 1035 ${SW_HIDE}
    !insertmacro fsShowCtl 1045 ${SW_HIDE}
    CreateFont $fsFontTitle "Segoe UI Semibold" 18 600
    CreateFont $fsFontBody "Segoe UI" 10 400
    CreateFont $fsFontSmall "Segoe UI" 8 400
  FunctionEnd

  ; Creates the full-window dialog; leaves its handle in $fsDlg ("error" on failure).
  Function fsEnterFullWindow
    nsDialogs::Create 1044
    Pop $fsDlg
    ${If} $fsDlg == error
      Return
    ${EndIf}
    !insertmacro fsHideHeader
    SetCtlColors $fsDlg ${FS_TEXT} ${FS_BG}
  FunctionEnd

  ; In: $R0 = string, $R1 = character set. Out: $R2 = 1 if any char of the set occurs in the string.
  Function fsFindChars
    StrCpy $R2 0
    StrCpy $R3 0
    fsFindOuter:
      StrCpy $R5 $R0 1 $R3
      StrCmp $R5 "" fsFindDone
      StrCpy $R4 0
      fsFindInner:
        StrCpy $R6 $R1 1 $R4
        StrCmp $R6 "" fsFindNext
        StrCmp $R5 $R6 fsFindHit
        IntOp $R4 $R4 + 1
        Goto fsFindInner
      fsFindNext:
      IntOp $R3 $R3 + 1
      Goto fsFindOuter
    fsFindHit:
    StrCpy $R2 1
    fsFindDone:
  FunctionEnd

  Function fsWelcomeCreate
    ${If} ${isUpdated}
      Abort
    ${EndIf}
    Call fsEnterFullWindow
    ${If} $fsDlg == error
      Abort
    ${EndIf}
    ${NSD_CreateButton} 108 196 280 44 "Accept and install"
    Pop $1
    !insertmacro fsMakeImageButton $1 "$PLUGINSDIR\fs-btn-install.bmp" 280 44
    ${NSD_OnClick} $1 fsOnAccept
    ${NSD_CreateBitmap} 200 24 96 96 ""
    Pop $0
    ${NSD_SetImage} $0 "$PLUGINSDIR\fs-logo-96.bmp" $fsImgLogo
    !insertmacro fsLabel 0 130 497 32 "FusionStream" $fsFontTitle ${FS_TEXT} 1
    !insertmacro fsLabel 0 164 497 20 "Movies and series, all in one place." $fsFontBody ${FS_MUTED} 1
    !insertmacro fsLabel 24 250 449 16 "By installing, you agree to the FusionStream license terms and privacy policy." $fsFontSmall ${FS_MUTED} 1
    !insertmacro fsLink 20 284 80 18 "Options" fsOnOptions
    !insertmacro fsLink 290 284 90 18 "License terms" fsOnLicense
    !insertmacro fsLink 390 284 90 18 "Privacy policy" fsOnPrivacy
    ${NSD_SetFocus} $1
    nsDialogs::Show
  FunctionEnd

  Function fsWelcomeLeave
    !insertmacro fsFreeImages
  FunctionEnd

  Function fsOnAccept
    Pop $0
    StrCpy $fsShowOptions 0
    SendMessage $HWNDPARENT ${WM_COMMAND} 1 0
  FunctionEnd

  Function fsOnOptions
    Pop $0
    StrCpy $fsShowOptions 1
    SendMessage $HWNDPARENT ${WM_COMMAND} 1 0
  FunctionEnd

  Function fsOnLicense
    Pop $0
    ${StdUtils.ExecShellAsUser} $0 "https://github.com/AlphaNodesDev/FusionStream/blob/main/license.txt" "open" ""
  FunctionEnd

  Function fsOnPrivacy
    Pop $0
    ${StdUtils.ExecShellAsUser} $0 "https://github.com/AlphaNodesDev/FusionStream/blob/main/PRIVACY.md" "open" ""
  FunctionEnd

  Function fsOnBack
    Pop $0
    SendMessage $HWNDPARENT ${WM_COMMAND} 3 0
  FunctionEnd

  Function fsOnBrowse
    Pop $0
    ${NSD_GetText} $fsCtlDir $1
    nsDialogs::SelectFolderDialog "Choose an install folder" $1
    Pop $0
    ${If} $0 != error
      ${NSD_SetText} $fsCtlDir $0
    ${EndIf}
  FunctionEnd

  Function fsOptionsCreate
    ${If} $fsShowOptions != 1
    ${OrIf} ${isUpdated}
      Abort
    ${EndIf}
    Call fsEnterFullWindow
    ${If} $fsDlg == error
      Abort
    ${EndIf}
    !insertmacro fsLabel 16 16 465 32 "Install options" $fsFontTitle ${FS_TEXT} 0
    !insertmacro fsLabel 16 52 465 18 "Install location" $fsFontBody ${FS_MUTED} 0
    ${NSD_CreateButton} 108 226 280 44 "Accept and install"
    Pop $1
    !insertmacro fsMakeImageButton $1 "$PLUGINSDIR\fs-btn-install.bmp" 280 44
    ${NSD_OnClick} $1 fsOnAccept
    ${If} $fsChosenDir == ""
      StrCpy $2 $INSTDIR
    ${Else}
      StrCpy $2 $fsChosenDir
    ${EndIf}
    ${NSD_CreateDirRequest} 16 72 380 24 "$2"
    Pop $fsCtlDir
    SetCtlColors $fsCtlDir ${FS_TEXT} ${FS_SURFACE}
    SendMessage $fsCtlDir ${WM_SETFONT} $fsFontBody 1
    ${NSD_CreateBrowseButton} 404 71 77 26 "Browse..."
    Pop $0
    ${NSD_OnClick} $0 fsOnBrowse
    ${IfNot} $hasPerMachineInstallation == "1"
    ${OrIfNot} $hasPerUserInstallation == "0"
      !insertmacro fsLabel 16 102 465 16 "FusionStream installs for your Windows user. No administrator rights needed." $fsFontSmall ${FS_MUTED} 0
    ${EndIf}
    ${NSD_CreateCheckbox} 16 136 465 22 "Create a desktop shortcut"
    Pop $fsCtlDesk
    System::Call 'uxtheme::SetWindowTheme(p $fsCtlDesk, w " ", w " ")'
    SetCtlColors $fsCtlDesk ${FS_TEXT} ${FS_BG}
    SendMessage $fsCtlDesk ${WM_SETFONT} $fsFontBody 1
    ${If} $fsDesktop == 1
      ${NSD_Check} $fsCtlDesk
    ${EndIf}
    ${NSD_CreateCheckbox} 16 164 465 22 "Add to the Start menu"
    Pop $fsCtlStart
    System::Call 'uxtheme::SetWindowTheme(p $fsCtlStart, w " ", w " ")'
    SetCtlColors $fsCtlStart ${FS_TEXT} ${FS_BG}
    SendMessage $fsCtlStart ${WM_SETFONT} $fsFontBody 1
    ${If} $fsStartMenu == 1
      ${NSD_Check} $fsCtlStart
    ${EndIf}
    !insertmacro fsLink 20 284 80 18 "< Back" fsOnBack
    ${NSD_SetFocus} $1
    nsDialogs::Show
  FunctionEnd

  Function fsOptionsLeave
    ${NSD_GetText} $fsCtlDir $0
    ; trim one trailing backslash
    StrLen $1 $0
    ${If} $1 > 3
      StrCpy $2 $0 1 -1
      ${If} $2 == "\"
        StrCpy $0 $0 -1
      ${EndIf}
    ${EndIf}
    ${If} $0 == ""
      MessageBox MB_ICONEXCLAMATION "Choose an install folder."
      Abort
    ${EndIf}
    ; absolute: drive form (X:\...) or UNC (\\server\...)
    StrCpy $2 $0 1 1
    StrCpy $3 $0 1 2
    StrCpy $4 $0 2
    ${If} $4 != "\\"
      ${If} $2 != ":"
      ${OrIf} $3 != "\"
        MessageBox MB_ICONEXCLAMATION "Enter a full folder path, like C:\Users\you\Apps."
        Abort
      ${EndIf}
    ${EndIf}
    StrLen $1 $0
    ${If} $1 > 200
      MessageBox MB_ICONEXCLAMATION "That folder path is too long."
      Abort
    ${EndIf}
    StrCpy $R0 $0 "" 2
    StrCpy $R1 ":"
    Call fsFindChars
    StrCpy $5 $R2
    StrCpy $R0 $0
    StrCpy $R1 `<>"|?*`
    Call fsFindChars
    ${If} $5 == 1
    ${OrIf} $R2 == 1
      MessageBox MB_ICONEXCLAMATION "That folder name contains characters Windows doesn't allow."
      Abort
    ${EndIf}
    ; make sure the path ends with the app folder (mirrors electron-builder's instFilesPre)
    StrCpy $3 "\${APP_FILENAME}"
    StrLen $4 $3
    IntOp $4 0 - $4
    StrCpy $5 $0 "" $4
    ${If} $5 != $3
      StrCpy $0 "$0$3"
    ${EndIf}
    ; writability probe; removes only the empty leaf folder it created
    StrCpy $4 0
    ${If} ${FileExists} "$0\*.*"
      StrCpy $4 1
    ${EndIf}
    ClearErrors
    CreateDirectory "$0"
    FileOpen $5 "$0\.fs-write-test" w
    ${If} ${Errors}
      ${If} $4 == 0
        RMDir "$0"
      ${EndIf}
      MessageBox MB_ICONEXCLAMATION "FusionStream can't install to this folder. Choose a folder you can write to, such as one inside your user folder."
      Abort
    ${EndIf}
    FileClose $5
    Delete "$0\.fs-write-test"
    ${If} $4 == 0
      RMDir "$0"
    ${EndIf}
    StrCpy $fsChosenDir $0
    ${NSD_GetState} $fsCtlDesk $fsDesktop
    ${NSD_GetState} $fsCtlStart $fsStartMenu
    !insertmacro fsFreeImages
  FunctionEnd

  Page custom fsWelcomeCreate fsWelcomeLeave
  Page custom fsOptionsCreate fsOptionsLeave
!endif
!macroend

; ---------------------------------------------------------------------------
; Install mode: new installs are per-user (no UAC); existing per-machine installs stay per-machine.
; Called from the install-mode PRE in both passes, so the body is pass-guarded.
; ---------------------------------------------------------------------------
!macro customInstallMode
!ifndef BUILD_UNINSTALLER
  ${If} $hasPerMachineInstallation == "1"
  ${AndIf} $hasPerUserInstallation == "0"
    StrCpy $isForceMachineInstall "1"
  ${Else}
    StrCpy $isForceCurrentInstall "1"
  ${EndIf}
!endif
!macroend

; ---------------------------------------------------------------------------
; Apply the chosen folder (install-mode PRE resets $INSTDIR) + progress page styling
; ---------------------------------------------------------------------------
!macro customPageAfterChangeDir
!ifndef BUILD_UNINSTALLER
  Function fsApplyDir
    ${If} $fsChosenDir != ""
      StrCpy $INSTDIR $fsChosenDir
    ${EndIf}
    Abort
  FunctionEnd

  Function fsInstFilesShow
    ; MUI2 only calls SetAutoClose from its Finish page, which customFinishPage replaces.
    ; Without this the installer would sit on the progress page after copying.
    SetAutoClose true
    !insertmacro fsShowHeader
    FindWindow $0 "#32770" "" $HWNDPARENT
    SetCtlColors $0 "" ${FS_BG}
    GetDlgItem $1 $0 1004
    System::Call 'uxtheme::SetWindowTheme(p $1, w " ", w " ")'
    SendMessage $1 ${PBM_SETBARCOLOR} 0 0x6BE62E
    SendMessage $1 ${PBM_SETBKCOLOR} 0 0x1D2418
    System::Call '*(i, i, i, i) p.r2'
    System::Call 'user32::GetClientRect(p $1, p r2)'
    System::Call '*$2(i, i, i .r3, i)'
    System::Free $2
    System::Call 'user32::SetWindowPos(p $1, p 0, i 0, i 0, i $3, i 10, i 0x6)'
    GetDlgItem $1 $0 1006
    SetCtlColors $1 ${FS_MUTED} ${FS_BG}
    GetDlgItem $1 $0 1016
    ShowWindow $1 ${SW_HIDE}
    GetDlgItem $1 $0 1027
    ShowWindow $1 ${SW_HIDE}
  FunctionEnd

  Page custom fsApplyDir
  !define MUI_PAGE_HEADER_TEXT "Installing FusionStream"
  !define MUI_PAGE_HEADER_SUBTEXT "This only takes a moment."
  !define MUI_INSTFILESPAGE_FINISHHEADER_TEXT "FusionStream is installed"
  !define MUI_INSTFILESPAGE_PROGRESSBAR "smooth"
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW fsInstFilesShow
!endif
!macroend

; ---------------------------------------------------------------------------
; Finish page (replaces MUI_PAGE_FINISH / StartApp)
; ---------------------------------------------------------------------------
!macro customFinishPage
!ifndef BUILD_UNINSTALLER
  Function fsFinishCreate
    ${If} ${isUpdated}
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "--updated"
      Abort
    ${EndIf}
    Call fsEnterFullWindow
    ${If} $fsDlg == error
      Abort
    ${EndIf}
    ${NSD_CreateButton} 108 196 280 44 "Launch FusionStream"
    Pop $1
    !insertmacro fsMakeImageButton $1 "$PLUGINSDIR\fs-btn-launch.bmp" 280 44
    ${NSD_OnClick} $1 fsOnLaunch
    ${NSD_CreateBitmap} 200 24 96 96 ""
    Pop $0
    ${NSD_SetImage} $0 "$PLUGINSDIR\fs-logo-96.bmp" $fsImgLogo
    !insertmacro fsLabel 0 130 497 32 "FusionStream is ready" $fsFontTitle ${FS_TEXT} 1
    !insertmacro fsLabel 0 164 497 20 "Enjoy movies and series in one place." $fsFontBody ${FS_MUTED} 1
    !insertmacro fsLink 228 262 40 18 "Close" fsOnClose
    ${NSD_SetFocus} $1
    nsDialogs::Show
  FunctionEnd

  ; Launch happens on leave, so Enter (routed to the hidden Next button) launches too; only "Close" skips it.
  Function fsFinishLeave
    !insertmacro fsFreeImages
    ${If} $fsLaunch == 1
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" ""
      ${If} $0 != "ok"
        MessageBox MB_ICONEXCLAMATION "FusionStream was installed but couldn't be started. Open it from the Start menu."
      ${EndIf}
    ${EndIf}
  FunctionEnd

  Function fsOnLaunch
    Pop $0
    StrCpy $fsLaunch 1
    SendMessage $HWNDPARENT ${WM_COMMAND} 1 0
  FunctionEnd

  Function fsOnClose
    Pop $0
    StrCpy $fsLaunch 0
    SendMessage $HWNDPARENT ${WM_COMMAND} 1 0
  FunctionEnd

  Page custom fsFinishCreate fsFinishLeave
!endif
!macroend

; ---------------------------------------------------------------------------
; .onInit (after initMultiUser): extract bitmaps, defaults, interactive per-machine upgrade elevation
; ---------------------------------------------------------------------------
!macro customInit
!ifndef BUILD_UNINSTALLER
  InitPluginsDir
  File "/oname=$PLUGINSDIR\fs-logo-96.bmp" "${BUILD_RESOURCES_DIR}\installer\fs-logo-96.bmp"
  File "/oname=$PLUGINSDIR\fs-btn-install.bmp" "${BUILD_RESOURCES_DIR}\installer\fs-btn-install.bmp"
  File "/oname=$PLUGINSDIR\fs-btn-launch.bmp" "${BUILD_RESOURCES_DIR}\installer\fs-btn-launch.bmp"
  StrCpy $fsShowOptions 0
  StrCpy $fsChosenDir ""
  StrCpy $fsDesktop 1
  StrCpy $fsStartMenu 1
  StrCpy $fsImgBtn 0
  StrCpy $fsImgLogo ""
  StrCpy $fsLaunch 1
  ${IfNot} ${Silent}
  ${AndIfNot} ${UAC_IsInnerInstance}
  ${AndIf} $hasPerMachineInstallation == "1"
  ${AndIf} $hasPerUserInstallation == "0"
  ${AndIfNot} ${UAC_IsAdmin}
    !insertmacro UAC_RunElevated
    ${If} $0 = 0
    ${AndIf} $1 = 1
      Quit
    ${ElseIf} $0 = 1223
      MessageBox MB_ICONSTOP "Administrator permission is needed to update the existing FusionStream installation."
    ${ElseIf} $0 = 0
      ${If} $1 = 3
      ${OrIf} $2 = 0x666666
        MessageBox MB_ICONSTOP "Sign in with an administrator account to update the existing FusionStream installation."
      ${Else}
        MessageBox MB_ICONSTOP "FusionStream couldn't update the existing installation (code $2)."
      ${EndIf}
    ${Else}
      MessageBox MB_ICONSTOP "Unable to elevate, error $0"
    ${EndIf}
    Quit
  ${EndIf}
!endif
!macroend

; ---------------------------------------------------------------------------
; Install section (after shortcuts and $launchLink): honour the Options checkboxes
; ---------------------------------------------------------------------------
!macro customInstall
!ifndef BUILD_UNINSTALLER
  ${IfNot} ${isUpdated}
    ${If} $fsDesktop == 0
      WinShell::UninstShortcut "$newDesktopLink"
      Delete "$newDesktopLink"
    ${EndIf}
    ${If} $fsStartMenu == 0
      WinShell::UninstShortcut "$newStartMenuLink"
      Delete "$newStartMenuLink"
      StrCpy $launchLink "$appExe"
    ${EndIf}
  ${EndIf}
!endif
!macroend
