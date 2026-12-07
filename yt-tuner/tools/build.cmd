@echo off
rem Build YTtuner.  Usage: build.cmd [chrome^|firefox^|all]
rem Double-clicking builds everything and keeps the window open.
node "%~dp0build.mjs" %*
if "%~1"=="" pause
