#!/usr/bin/env sh
set -eu

# 兼容历史拼写 xzyw 与当前名称 xyzw 的镜像包。
ARCHIVE="./xyzw_web_helper.docker"
if [ ! -f "$ARCHIVE" ]; then
  ARCHIVE="./xzyw_web_helper.docker"
fi

docker load -i "$ARCHIVE"
docker run -d -p 8080:80 --name my_xyzw_web_helper xyzw_web_helper:latest
