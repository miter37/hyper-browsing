@echo off
setlocal
node "%~dp0..\scripts\webctl-rpc.mjs" %*
if not "%ERRORLEVEL%"=="42" exit /b %ERRORLEVEL%
node "%~dp0..\scripts\launcher.mjs" webctl %*
exit /b %ERRORLEVEL%
