@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install_desktop.ps1" -AppRoot "%~dp0." %*
if errorlevel 1 (
  echo CableSimPro shortcut installation failed.
  if not defined CI pause
  exit /b 1
)
