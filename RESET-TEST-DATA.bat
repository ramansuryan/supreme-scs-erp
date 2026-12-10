@echo off
cd /d "%~dp0"
echo This deletes all TEST data and creates fresh sample data next time you start.
set /p ok=Type YES to continue: 
if /i not "%ok%"=="YES" exit /b
rmdir /s /q test-data
echo Test data reset. Run START-TEST-VERSION.bat again.
pause
