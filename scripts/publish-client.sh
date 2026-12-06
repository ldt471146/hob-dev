#!/usr/bin/env bash
# 把 dist/ 里最新的 release APK 发布到服务端分发的目录，并写 version.json。
#
#   ./scripts/publish-client.sh [目标目录] [更新说明]
#
# 默认目标 /root/hob-dev-home/client/（Hob 测试实例 30149 的 HOB_HOME），
# 产出 hob-client.apk + version.json：
#   { "versionCode": 2, "versionName": "1.0.1", "size": 5542xxx, "sha256": "...", "notes": "..." }
# 服务端 /api/client/latest 和 /api/client/apk 读的就是这两样。
set -euo pipefail

cd "$(dirname "$0")/.."

DEST="${1:-/root/hob-dev-home/client}"
NOTES="${2:-}"

VERSION_CODE="$(grep -oE 'versionCode [0-9]+' app/build.gradle | head -1 | grep -oE '[0-9]+')"
VERSION_NAME="$(grep -oE 'versionName "[^"]+"' app/build.gradle | head -1 | sed -E 's/.*"(.*)"/\1/')"
SRC="dist/HobClient-${VERSION_NAME}-release.apk"

if [[ ! -f "$SRC" ]]; then
  echo "找不到 $SRC —— 先跑 ./scripts/build.sh all" >&2
  exit 1
fi

mkdir -p "$DEST"
cp -f "$SRC" "$DEST/hob-client.apk"
chmod 644 "$DEST/hob-client.apk"

SIZE="$(stat -c %s "$DEST/hob-client.apk")"
SHA="$(sha256sum "$DEST/hob-client.apk" | cut -d' ' -f1)"

python3 - "$DEST/version.json" "$VERSION_CODE" "$VERSION_NAME" "$SIZE" "$SHA" "$NOTES" <<'PY'
import json, sys
path, code, name, size, sha, notes = sys.argv[1:7]
data = {"versionCode": int(code), "versionName": name, "size": int(size), "sha256": sha}
if notes.strip():
    data["notes"] = notes.strip()
with open(path, "w", encoding="utf-8") as fh:
    json.dump(data, fh, ensure_ascii=False, indent=2)
    fh.write("\n")
PY

echo "published -> $DEST/hob-client.apk  ($SIZE bytes, sha256 $SHA)"
cat "$DEST/version.json"
