@echo off
setlocal
pushd "%~dp0.." || exit /b 1
if not exist "dist\cli.js" (
  echo Build the project first with npm run build.
  popd
  pause
  exit /b 1
)
node dist\cli.js --tui --tasks --check-code --write --snapshots --session tui
set "result=%errorlevel%"
popd
if not "%result%"=="0" pause
exit /b %result%
