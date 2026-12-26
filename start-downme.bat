@echo off
title DownMe Local Server
cd /d "%~dp0"
echo Starting DownMe server ...
uv run python run_app.py --open
pause
