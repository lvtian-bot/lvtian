#!/usr/bin/env bash
set -euo pipefail

api=$1
apk=$2
sdk=${ANDROID_HOME:?Android SDK is required}
export ANDROID_EMULATOR_HOME="$RUNNER_TEMP/lvtian-emulator"
export ANDROID_AVD_HOME="$ANDROID_EMULATOR_HOME/avd"
export PATH="$sdk/platform-tools:$sdk/emulator:$PATH"
mkdir -p "$ANDROID_AVD_HOME"
sudo chown "$(id -u):$(id -g)" /dev/kvm
image="system-images;android-$api;google_apis;x86_64"
sdkmanager --install emulator platform-tools "platforms;android-36" build-tools\;36.0.0 "$image" < <(yes)
printf 'no\n' | avdmanager create avd --name lvtian-recording --package "$image" --force
cat >> "$ANDROID_AVD_HOME/lvtian-recording.avd/config.ini" <<'EOF'
hw.lcd.width=540
hw.lcd.height=960
hw.lcd.density=220
hw.audioInput=yes
hw.audioOutput=yes
EOF

if ! command -v ffprobe >/dev/null || ! command -v pulseaudio >/dev/null || ! command -v pactl >/dev/null; then
    sudo apt-get update
    sudo apt-get install -y ffmpeg pulseaudio pulseaudio-utils
fi
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
pulseaudio --start --exit-idle-time=-1
pactl load-module module-null-sink sink_name=lvtian
pactl set-default-sink lvtian
export PULSE_SERVER="$(pactl info | sed -n 's/^Server String: //p')"

emulator -avd lvtian-recording -accel on -no-window -no-boot-anim -gpu swiftshader \
    -feature -Vulkan -no-snapshot -no-metrics -grpc 18554 -grpc-use-token \
    > "$RUNNER_TEMP/lvtian-emulator.log" 2>&1 &
emulator_pid=$!
trap 'kill "$emulator_pid" 2>/dev/null || true' EXIT

python3 -m venv "$RUNNER_TEMP/lvtian-python"
python="$RUNNER_TEMP/lvtian-python/bin/python"
"$python" -m pip install grpcio==1.76.0 grpcio-tools==1.76.0
mkdir -p "$RUNNER_TEMP/lvtian-grpc" "$RUNNER_TEMP/lvtian-java" "$RUNNER_TEMP/lvtian-dex"
"$python" -m grpc_tools.protoc -I"$sdk/emulator/lib" --python_out="$RUNNER_TEMP/lvtian-grpc" \
    --grpc_python_out="$RUNNER_TEMP/lvtian-grpc" "$sdk/emulator/lib/emulator_controller.proto"
jar="$sdk/platforms/android-36/android.jar"
javac --release 8 -cp "$jar" -d "$RUNNER_TEMP/lvtian-java" .github/diagnostics/recording/NativeUiProbe.java
"$sdk/build-tools/36.0.0/d8" --lib "$jar" --output "$RUNNER_TEMP/lvtian-dex" "$RUNNER_TEMP/lvtian-java/NativeUiProbe.class"

timeout 300 adb wait-for-device
timeout 300 bash -c 'until [ "$(adb shell getprop sys.boot_completed | tr -d "\r")" = 1 ]; do sleep 5; done'
adb root
timeout 60 adb wait-for-device
test "$(adb shell id -u | tr -d '\r')" = 0
adb shell wm size 540x960
adb shell wm density 220
adb shell cmd connectivity airplane-mode enable || true
adb shell svc wifi disable
adb shell svc data disable
adb push "$RUNNER_TEMP/lvtian-dex/classes.dex" /data/local/tmp/lvtian-ui.dex
PYTHONPATH="$RUNNER_TEMP/lvtian-grpc" "$python" -u .github/diagnostics/recording/shared_recordings.py "$api" "$apk"
