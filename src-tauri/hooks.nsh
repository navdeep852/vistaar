!macro NSIS_HOOK_PREINSTALL
  File "D:\Project\vistaar-main\vistaar-main\src-tauri\WebView2Loader.dll"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  Delete "$INSTDIR\WebView2Loader.dll"
!macroend
