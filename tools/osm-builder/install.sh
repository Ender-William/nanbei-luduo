#!/usr/bin/env bash
# GNU/Linux x86_64 构建机。MAP_BUILD_OFFLINE=1 时只使用预置的工具和 npm 缓存。
set -euo pipefail
repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
target=${1:-"$repo/.runtime/buildtool"}
python=${MAP_BUILD_PYTHON:-python3}
offline=${MAP_BUILD_OFFLINE:-0}
[[ $(uname -sm) == 'Linux x86_64' ]] || { echo '需要 GNU/Linux x86_64 环境' >&2; exit 1; }
mkdir -p "$target/builds" "$target/toolchains"
target=$(cd "$target" && pwd)
tools=${MAP_TOOL_CACHE:-"$target/tool-cache"}
npm_cache=${MAP_NPM_CACHE:-"$target/npm-cache"}
entry="$target/luduo-current"
if [[ -e "$entry" && ! -L "$entry" ]]; then
  echo "现有路径并非安装工具维护的链接，已保留 $entry" >&2
  exit 1
fi

flags=()
if [[ "$offline" == 1 ]]; then
  flags+=(--offline)
  "$python" -c 'import osmium'
else
  "$python" -S "$repo/tools/offline.py" source-download \
    --plan "$repo/tools/offline/linux-x64.toml" --cache "$tools"
  "$python" -S "$repo/tools/offline.py" source-download \
    --plan "$repo/tools/offline/reference.toml" --cache "$target/reference-cache"
  "$python" -S "$repo/tools/offline.py" deploy \
    --cache "$target/reference-cache" --target "$target/reference-data"
fi

release=$(mktemp -d "$target/toolchains/release.XXXXXXXX")
"$python" -S "$repo/tools/osm-builder/unpack.py" "$tools" "$release"
bin="$release/node-local/bin"
service="$release/app/services/map-data"
style="$release/app/packages/map-sdk/src/style"
mkdir -p "$service/tools" "$style"
cp "$repo/services/map-data/tools/"*.{py,mjs} "$service/tools/"
cp "$repo/services/map-data/"{package.json,package-lock.json,*.mjs} "$service/"
cp "$repo/packages/map-sdk/src/style/"*.ts "$style/"
(
  cd "$service"
  env -i HOME="$release" PATH="$bin:$PATH" "$bin/npm" ci --cache "$npm_cache" \
    --ignore-scripts --no-audit --no-fund "${flags[@]}"
  "$bin/node" --input-type=module -e "await import('./tools/overview.mjs')"
  "$bin/node" tools/derive-package.mjs --help | grep -F -- '--compact-overviews' >/dev/null
  "$release/jre/bin/java" -version
)
ln -s "toolchains/${release##*/}" "$release/activate"
mv -Tf "$release/activate" "$entry"
printf '南北路多制图工具已就绪\nMAP_BUILDER_ROOT=%s\n' "$target"
