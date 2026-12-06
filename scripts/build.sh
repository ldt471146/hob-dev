#!/usr/bin/env bash
# 一条命令出包：./scripts/build.sh [debug|release|all]
# 需要 JAVA_HOME 指向 JDK 17，ANDROID_HOME 指向 Android SDK（本机已写在 local.properties）。
set -euo pipefail

cd "$(dirname "$0")/.."

export JAVA_HOME="${JAVA_HOME:-/usr/lib/jvm/java-17-openjdk-amd64}"
export ANDROID_HOME="${ANDROID_HOME:-/opt/android-sdk}"
export PATH="$JAVA_HOME/bin:$PATH"

TARGET="${1:-all}"

case "$TARGET" in
  debug)   TASKS=(assembleDebug) ;;
  release) TASKS=(assembleRelease) ;;
  all)     TASKS=(assembleDebug assembleRelease) ;;
  *) echo "用法: $0 [debug|release|all]" >&2; exit 2 ;;
esac

./gradlew "${TASKS[@]}"

mkdir -p dist
VERSION="$(grep -oE 'versionName "[^"]+"' app/build.gradle | head -1 | sed -E 's/.*"(.*)"/\1/')"
if [[ -f app/build/outputs/apk/release/app-release.apk ]]; then
  cp -f app/build/outputs/apk/release/app-release.apk "dist/HobClient-${VERSION}-release.apk"
  echo "release -> dist/HobClient-${VERSION}-release.apk"
fi
if [[ -f app/build/outputs/apk/debug/app-debug.apk ]]; then
  cp -f app/build/outputs/apk/debug/app-debug.apk "dist/HobClient-${VERSION}-debug.apk"
  echo "debug   -> dist/HobClient-${VERSION}-debug.apk"
fi

ls -lh dist/*.apk

# release 包顺手发布到服务端分发目录（/api/client/latest 读的那份）。
# 想跳过就设 HOB_SKIP_PUBLISH=1。
if [[ -z "${HOB_SKIP_PUBLISH:-}" && -f dist/HobClient-${VERSION}-release.apk ]]; then
  ./scripts/publish-client.sh || echo "（发布到分发目录失败，dist/ 里的包仍然可用）" >&2
fi
