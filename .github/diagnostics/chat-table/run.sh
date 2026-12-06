#!/usr/bin/env bash
set -euo pipefail
sudo chown "$(id -u):$(id -g)" /dev/kvm
export PATH="$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/emulator:$ANDROID_HOME/platform-tools:$PATH"
image='system-images;android-36;google_apis;x86_64'
yes | sdkmanager --licenses >/dev/null || true
sdkmanager --install 'platform-tools' 'emulator' "$image"
printf 'no\n' | avdmanager create avd --force --name lvtian-chat-table --package "$image"
emulator -avd lvtian-chat-table -accel on -no-window -no-boot-anim -gpu swiftshader -feature -Vulkan -no-snapshot -no-metrics > "$RUNNER_TEMP/chat-emulator.log" 2>&1 &
trap 'adb emu kill || true' EXIT
timeout 300 adb wait-for-device
timeout 300 bash -c 'until [ "$(adb shell getprop sys.boot_completed | tr -d "\r")" = 1 ]; do sleep 4; done'
adb shell wm size 540x960
adb shell wm density 220
for scale in window_animation_scale transition_animation_scale animator_duration_scale; do adb shell settings put global "$scale" 0; done
adb shell cmd connectivity airplane-mode enable || true
adb shell svc wifi disable
adb shell svc data disable
adb install "$1"
adb shell am start -n com.lvtian/.MainActivity
python3 -u .github/diagnostics/chat-table/verify.py
