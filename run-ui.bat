@echo off
title Zoom Recording Downloader (Web UI)
echo Starting Zoom Downloader Web UI...
start "" "http://localhost:3000"
node "%~dp0zoom-dl.js" --ui
pause

