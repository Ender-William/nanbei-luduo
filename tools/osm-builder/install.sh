#!/bin/bash
# 安装/刷新服务器端 OSM 区域包构建工具链（构建期联网，运行时不使用）。
# 用法：从仓库根目录执行
#   bash tools/osm-builder/install.sh [目标目录]
# Linux x86_64 构建机使用；运行时读取服务无需安装。
set -euo pipefail

REPO_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
TARGET=${1:-"$REPO_ROOT/.runtime/buildtool"}
NODE_VERSION=v24.6.0
PLANETILER_VERSION=v0.10.2

mkdir -p "$TARGET/sources" "$TARGET/builds"
cd "$TARGET"
TARGET=$(pwd)

fetch() {
  local url="$1" out="$2"
  if [ -s "$out" ]; then return; fi
  curl -fSL --retry 4 --retry-delay 2 -o "$out.partial" "$url"
  mv "$out.partial" "$out"
}

if [ ! -x "node-$NODE_VERSION-linux-x64/bin/node" ]; then
  fetch "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-linux-x64.tar.xz" node.tar.xz
  tar -xf node.tar.xz
fi

if [ ! -x jre/bin/java ]; then
  fetch "https://api.adoptium.net/v3/binary/latest/21/ga/linux/x64/jre/hotspot/normal/eclipse" jre.tar.gz
  mkdir -p jre
  tar -xzf jre.tar.gz -C jre --strip-components=1
fi

fetch "https://github.com/onthegomap/planetiler/releases/download/$PLANETILER_VERSION/planetiler.jar" planetiler.jar

mkdir -p mapdata
cp -R "$REPO_ROOT/services/map-data/tools" mapdata/
cp "$REPO_ROOT/services/map-data/"{package.json,package-lock.json,search-db.mjs} mapdata/
PATH="$TARGET/node-$NODE_VERSION-linux-x64/bin:$PATH" npm --prefix mapdata ci

# Planetiler 构建源缓存，避免每个任务重复下载大文件。
fetch "https://naciscdn.org/naturalearth/packages/natural_earth_vector.sqlite.zip" \
  sources/natural_earth_vector.sqlite.zip
fetch "https://osmdata.openstreetmap.de/download/water-polygons-split-3857.zip" \
  sources/water-polygons-split-3857.zip
fetch "https://github.com/acalcutt/osm-lakelines/releases/download/v12/lake_centerline.shp.zip" \
  sources/lake_centerline.shp.zip

cat <<EOF
OSM 构建工具链已就绪：$TARGET
启动 map-manager 前设置 MAP_BUILDER_ROOT=$TARGET
EOF
