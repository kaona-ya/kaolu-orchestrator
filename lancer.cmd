@echo off
rem Kaolu Orchestrator (Windows). Un double-clic ici passe la main a start-windows.vbs (application de bureau, ou
rem serveur cache et fenetre d'application en repli) puis se ferme aussitot : aucune console ne reste ouverte.
rem Depannage seulement : "lancer.cmd --console" garde cette console, qui affiche le journal (la fermer arrete le cockpit).
cd /d "%~dp0"
if /i "%~1"=="--console" goto console
start "" "%SystemRoot%\System32\wscript.exe" "%~dp0start-windows.vbs" %*
exit /b 0

:console
title Kaolu Orchestrator (depannage)
where node >NUL 2>NUL || (echo Node.js 20 ou plus est introuvable dans le PATH : https://nodejs.org & pause & exit /b 1)
node serveur.js %2 %3
if errorlevel 1 pause
