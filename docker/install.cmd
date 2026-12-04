@echo off
setlocal

REM 兼容历史拼写 xzyw 与当前名称 xyzw 的镜像包。
set "ARCHIVE=.\xyzw_web_helper.docker"
if not exist "%ARCHIVE%" set "ARCHIVE=.\xzyw_web_helper.docker"

docker load -i "%ARCHIVE%"
if errorlevel 1 exit /b 1

docker run -d -p 8080:80 --name my_xyzw_web_helper xyzw_web_helper:latest
