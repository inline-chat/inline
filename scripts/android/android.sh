#!/usr/bin/env bash
# The Android app from the command line. `bun run android help` lists the commands; android/AGENTS.md explains the project.
set -euo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
AVD=${AVD:-inline}

usage() {
  cat <<'EOF'
Usage: bun run android <command>

  test [filter]          The core's tests, on this computer. No phone needed. For example: test '*SyncTest*'
  check                  Everything CI runs: all tests, lint, debug and release builds. Waits its turn in the build line.
  run [debug|demo]       Build, install and open the app on the connected phone.
                         debug: talks to a server on this computer (port 8000). Default.
                         demo: the release build with a made-up account beside signing in. Use it to judge speed.
  alpha                  Build and sign the app for testers, from what is committed. Says where the file is.
                         alpha key: makes the key that it is signed with, once.
  speed [rounds]         Scrolls a made-up chat, lets an agent answer in another, and prints how even that was. About 2 minutes.
  emulator               Start the virtual phone without a window and wait until it is up.
  shot <file.png>        A picture of the phone's screen.
  log                    Follow the app's log.
  stop                   Stop the virtual phone and Gradle.

INLINE_BESIDE=x makes speed measure an app of its own, for a phone that has the demo with something in it.
With a real phone and the virtual one both there, the real one is used. ANDROID_SERIAL picks another.
EOF
}

die() { echo "android: $*" >&2; exit 1; }

java_home() {
  [ -n "${JAVA_HOME:-}" ] && { echo "$JAVA_HOME"; return; }
  local brew=/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home
  [ -d "$brew" ] && { echo "$brew"; return; }
  /usr/libexec/java_home -v 21 2>/dev/null || die "Java 21 is missing: brew install openjdk@21"
}

setup() {
  JAVA_HOME=$(java_home); export JAVA_HOME
  export ANDROID_HOME=${ANDROID_HOME:-$HOME/Library/Android/sdk}
  [ -d "$ANDROID_HOME/platforms" ] || die "no Android SDK at $ANDROID_HOME (see android/AGENTS.md, Setup)"
  export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$PATH"
}

gradle() { "$ROOT/android/gradlew" -p "$ROOT/android" --console=plain "$@"; }

# One heavy build at a time on this computer, shared with the Apple builds.
in_line() { (cd "$ROOT" && bun scripts/check/index.ts --lock -- "$@"); }

# Testers get an update only if it is signed with the same key as the app they have. Losing it means that they all start anew.
ALPHA=${INLINE_ANDROID_ALPHA:-$HOME/.config/inline/android-alpha}

alpha_key() {
  [ ! -e "$ALPHA/alpha.jks" ] || die "there is one already: $ALPHA/alpha.jks"
  mkdir -p "$ALPHA"; chmod 700 "$ALPHA"
  (umask 077; openssl rand -hex 24 >"$ALPHA/password")
  "$JAVA_HOME/bin/keytool" -genkeypair -keystore "$ALPHA/alpha.jks" -storetype PKCS12 -storepass:file "$ALPHA/password" -alias alpha -keyalg RSA -keysize 4096 -validity 12000 -dname "CN=Inline Alpha"
  chmod 600 "$ALPHA/alpha.jks"
  echo "made $ALPHA/alpha.jks, with its password beside it. Keep a copy of both somewhere safe."
}

alpha() {
  [ -f "$ALPHA/alpha.jks" ] || die "no key at $ALPHA. Take the one that the last alpha was signed with, or, if there was none yet: bun run android alpha key"
  # Whoever reads a crash report later has to find the code that was in it.
  [ -z "$(git -C "$ROOT" status --porcelain -- android proto)" ] || die "commit what is changed in android/ first"
  local build commit last out tools apk push=()
  # The project for Google's push service, "project application key sender". It is in every APK, but not in the code, which is public.
  if [ -f "$ALPHA/push" ]; then push=("-Pinline.push=$(<"$ALPHA/push")"); else echo "no $ALPHA/push: this one stays connected by itself instead of being woken by Google"; fi
  build=$(git -C "$ROOT" rev-list --count HEAD); commit=$(git -C "$ROOT" rev-parse --short=9 HEAD)
  # A phone takes only a higher number than the one it has, and another branch, or commits put together, can count fewer.
  last=$(ls "$ALPHA/builds" 2>/dev/null | sed 's/-.*//' | sort -n | tail -1 || true); [ "$build" -gt "${last:-0}" ] || build=$((last + 1))
  out="$ALPHA/builds/$build-$commit"; tools=$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -1)
  in_line "$ROOT/android/gradlew" -p "$ROOT/android" --console=plain -q :app:assembleAlpha "-Pinline.build=$build" "-Pinline.commit=$commit" ${push[@]+"${push[@]}"} "$@"
  # It can wait long for its turn, and others work in the same folder.
  [ "$(git -C "$ROOT" rev-parse --short=9 HEAD)" = "$commit" ] && [ -z "$(git -C "$ROOT" status --porcelain -- android proto)" ] || die "the code changed while it was built. Start this again"
  mkdir -p "$out"; apk="$out/Inline-Alpha-0.1.0-$build.apk"
  "$tools/zipalign" -f -P 16 4 "$ROOT/android/app/build/outputs/apk/alpha/app-alpha-unsigned.apk" "$out/aligned.apk"
  "$tools/apksigner" sign --ks "$ALPHA/alpha.jks" --ks-pass "file:$ALPHA/password" --ks-key-alias alpha --min-sdk-version 30 --v1-signing-enabled false --v2-signing-enabled true --v3-signing-enabled true --v4-signing-enabled false --out "$apk" "$out/aligned.apk"
  rm "$out/aligned.apk"
  "$tools/apksigner" verify --min-sdk-version 30 --print-certs "$apk" | grep -i "SHA-256 digest" | head -1
  # Without it a crash report from this build can't be read.
  gzip -c "$ROOT/android/app/build/outputs/mapping/alpha/mapping.txt" >"$out/mapping.txt.gz"
  shasum -a 256 "$apk"
}

pick_phone() {
  [ -n "${ANDROID_SERIAL:-}" ] && return
  local phones; phones=$(adb devices | awk '$2 == "device" { print $1 }')
  ANDROID_SERIAL=$(grep -v '^emulator-' <<<"$phones" | head -1 || true)
  [ -n "$ANDROID_SERIAL" ] || ANDROID_SERIAL=$(head -1 <<<"$phones")
  if [ -z "$ANDROID_SERIAL" ]; then
    adb devices | grep -q unauthorized && die "the phone waits for you to allow USB debugging on its screen"
    die "no phone. Connect one with USB debugging on, or run: bun run android emulator"
  fi
  export ANDROID_SERIAL
}

install() {
  local kind=$1 task=Debug; shift
  [ "$kind" = demo ] && task=Demo
  in_line "$ROOT/android/gradlew" -p "$ROOT/android" --console=plain -q ":app:assemble$task" "$@"
  local said
  said=$(adb install -r "$ROOT/android/app/build/outputs/apk/$kind/app-$kind.apk" 2>&1) || case $said in
    *USER_RESTRICTED*) die "the phone didn't let the app in. Xiaomi phones need \"Install via USB\" on in Developer options, and a tap on Install on their screen within 10 seconds" ;;
    *) die "$said" ;;
  esac
}

command=${1:-help}; [ $# -gt 0 ] && shift
case $command in
  test)
    setup
    gradle :core:test ${1:+--tests "$1"}
    ;;
  check)
    setup
    in_line "$ROOT/android/gradlew" -p "$ROOT/android" --console=plain check :app:assembleDebug :app:assembleRelease "$@"
    ;;
  run)
    kind=debug
    case ${1:-} in debug | demo) kind=$1; shift ;; esac
    for option in "$@"; do case $option in -P*) ;; *) die "run takes debug or demo, not $option" ;; esac; done
    [ "$kind" = debug ] || [ $# = 0 ] || die "options are for the debug app only"
    setup; pick_phone; install "$kind" "$@"
    # The phone's own port 8000 leads to this computer's.
    [ "$kind" = debug ] && adb reverse tcp:8000 tcp:8000 >/dev/null
    adb shell am start -n "chat.inline.android.$kind/chat.inline.android.MainActivity" >/dev/null
    echo "open on $(adb shell getprop ro.product.model | tr -d '\r') ($ANDROID_SERIAL)"
    ;;
  alpha)
    setup
    if [ "${1:-}" = key ]; then alpha_key; else alpha "$@"; fi
    ;;
  speed)
    setup; pick_phone; install demo ${INLINE_BESIDE:+"-Pinline.beside=$INLINE_BESIDE"}
    bun "$ROOT/scripts/android/speed.ts" "$@"
    ;;
  emulator)
    setup
    adb devices | grep -q '^emulator-.*device$' && { echo "already up"; exit 0; }
    emulator -list-avds | grep -qx "$AVD" || die "no virtual phone called $AVD (see android/AGENTS.md, Setup)"
    log="$ROOT/.tmp/android-emulator.log"; mkdir -p "$ROOT/.tmp"
    nohup emulator -avd "$AVD" -no-window -no-audio -no-boot-anim -no-snapshot >"$log" 2>&1 &
    pid=$!
    for _ in $(seq 90); do
      kill -0 $pid 2>/dev/null || { tail -5 "$log" >&2; die "the virtual phone ended, log: $log"; }
      if [ "$(adb -e shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ]; then
        # Without this a system dialog can cover the app when the computer is busy.
        adb -e shell settings put global hide_error_dialogs 1
        echo "up"; exit 0
      fi
      sleep 2
    done
    die "not up after 3 minutes, log: $log"
    ;;
  shot)
    [ $# = 1 ] || die "shot takes a file name"
    setup; pick_phone
    adb exec-out screencap -p >"$1"; echo "$1"
    ;;
  log)
    setup; pick_phone
    adb logcat -v time -s Inline:V AndroidRuntime:E
    ;;
  stop)
    setup
    if adb devices | grep -q '^emulator-'; then adb -e emu kill >/dev/null; echo "virtual phone stopped"; fi
    gradle --stop | tail -1
    ;;
  help | -h | --help) usage ;;
  *) usage >&2; exit 2 ;;
esac
