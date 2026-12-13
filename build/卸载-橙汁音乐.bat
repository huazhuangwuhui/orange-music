@echo off
setlocal
pushd "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$q=[char]34; $s=(Get-Location).Path + '\uninstall.ps1'; Start-Process powershell -Verb RunAs -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -NoExit -File ' + $q + $s + $q)"
popd
endlocal
