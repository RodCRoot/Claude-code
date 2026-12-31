@echo off
rem Double-click on Windows. The first run sets up the folder, later runs update the dashboard.
cd /d "%~dp0"
where py >nul 2>nul || (echo Python 3 is missing. Get it from python.org, then double-click this again. & pause & exit /b 1)
if not defined TEAMWORK_DATA set "TEAMWORK_DATA=%USERPROFILE%\teamwork-data"
if not exist "%TEAMWORK_DATA%\athletes.csv" (
  py -3 sync\teamwork_sync.py --init
  start "" "%TEAMWORK_DATA%\inbox"
  echo Put your exports in the inbox folder that just opened. Then double-click this again.
) else (
  py -3 sync\teamwork_sync.py --add-members --open
)
pause
