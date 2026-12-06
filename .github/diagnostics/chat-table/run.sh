#!/usr/bin/env bash
set -euo pipefail
sudo chown "$(id -u):$(id -g)" /dev/kvm
export PATH="$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/emulator:$ANDROID_HOME/platform-tools:$PATH"
image='system-images;android-36;google_apis;x86_64'
yes | sdkmanager --licenses >/dev/null || true
sdkmanager --install 'platform-tools' 'emulator' "$image"
export ANDROID_EMULATOR_HOME="$RUNNER_TEMP/chat-table-emulator"
export ANDROID_AVD_HOME="$ANDROID_EMULATOR_HOME/avd"
mkdir -p "$ANDROID_AVD_HOME/lvtian-chat-table.avd"
cat > "$ANDROID_AVD_HOME/lvtian-chat-table.ini" <<CONFIG
avd.ini.encoding=UTF-8
path=$ANDROID_AVD_HOME/lvtian-chat-table.avd
target=android-36
CONFIG
cat > "$ANDROID_AVD_HOME/lvtian-chat-table.avd/config.ini" <<'CONFIG'
AvdId=lvtian-chat-table
abi.type=x86_64
image.sysdir.1=system-images/android-36/google_apis/x86_64/
tag.id=google_apis
hw.cpu.arch=x86_64
hw.cpu.ncore=4
hw.ramSize=3072
hw.lcd.width=540
hw.lcd.height=960
hw.lcd.density=220
hw.gpu.enabled=yes
hw.gpu.mode=swiftshader
hw.keyboard=yes
disk.dataPartition.size=2048M
PlayStore.enabled=false
CONFIG
emulator -list-avds | grep -Fx lvtian-chat-table
emulator -avd lvtian-chat-table -accel on -no-window -no-boot-anim -gpu swiftshader -feature -Vulkan -no-snapshot -no-metrics > "$RUNNER_TEMP/chat-emulator.log" 2>&1 &
emulator_pid=$!
on_exit() {
    status=$?
    if [ "$status" != 0 ]; then
        timeout 10 adb exec-out screencap -p > "$RUNNER_TEMP/chat-table-screen.png" || true
        timeout 10 adb logcat -b all -d | grep -Ei 'ReactNativeJS|AndroidRuntime|ExpoUpdates|Hermes|lvtian.*(exception|error)' | cut -c1-400 | tail -90 || true
        timeout 10 adb shell dumpsys activity activities | grep -E 'mResumedActivity|topResumedActivity' || true
    fi
    adb emu kill || true
}
trap on_exit EXIT
for attempt in $(seq 1 40); do
    if adb devices | grep -Eq 'emulator-[0-9]+[[:space:]]+device'; then break; fi
    if ! kill -0 "$emulator_pid" 2>/dev/null; then tail -60 "$RUNNER_TEMP/chat-emulator.log"; exit 1; fi
    sleep 2
done
timeout 300 adb wait-for-device
timeout 300 bash -c 'until [ "$(adb shell getprop sys.boot_completed | tr -d "\r")" = 1 ]; do sleep 4; done'
adb shell wm size 540x960
adb shell wm density 220
for scale in window_animation_scale transition_animation_scale animator_duration_scale; do adb shell settings put global "$scale" 0; done
adb shell cmd connectivity airplane-mode enable || true
adb shell svc wifi disable
adb shell svc data disable
adb install "$1"
adb shell wm dismiss-keyguard || true
adb shell am start -W -n com.lvtian/.MainActivity
python3 -u .github/diagnostics/chat-table/verify.py
