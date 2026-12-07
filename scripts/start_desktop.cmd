@echo off
setlocal
set PYTHONUTF8=1
if exist "%~dp0runtime\python\pythonw.exe" (
  start "" "%~dp0runtime\python\pythonw.exe" -I -B "%~dp0scripts\desktop_launcher.py" %*
  exit /b 0
)
if exist "%~dp0.venv\Scripts\pythonw.exe" (
  start "" "%~dp0.venv\Scripts\pythonw.exe" -I -B "%~dp0scripts\desktop_launcher.py" %*
  exit /b 0
)
echo CableSimPro: bundled pythonw.exe is missing. Extract the complete Windows release package.
if not defined CI pause
exit /b 1
