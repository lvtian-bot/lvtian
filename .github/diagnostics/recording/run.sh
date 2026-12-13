#!/usr/bin/env bash
set -euo pipefail

api=$1
apk=$2
sdk="$RUNNER_TEMP/lvtian-sdk"
export ANDROID_HOME="$sdk" ANDROID_SDK_ROOT="$sdk"
export ANDROID_EMULATOR_HOME="$RUNNER_TEMP/lvtian-emulator"
export ANDROID_AVD_HOME="$ANDROID_EMULATOR_HOME/avd"
export PATH="$sdk/platform-tools:$sdk/emulator:$PATH"
sudo chown "$(id -u):$(id -g)" /dev/kvm

install_archive() {
    local url=$1 digest=$2 destination=$3 archive
    archive=$(mktemp "$RUNNER_TEMP/lvtian-sdk-XXXXXXXX.zip")
    curl --fail --silent --show-error --location --retry 2 "$url" --output "$archive"
    printf '%s  %s\n' "$digest" "$archive" | sha1sum --check --status
    mkdir -p "$destination"
    unzip -qo "$archive" -d "$destination"
    rm -f "$archive"
    printf 'Installed %s\n' "${url##*/}"
}

repository=https://dl.google.com/android/repository
install_archive "$repository/platform-tools_r37.0.3-linux.zip" e1579b288a7ae4e9bc28dedec6a154d78b3c04ed "$sdk"
install_archive "$repository/emulator-linux_x64-16970787.zip" 5f7314368fc6c05c937f6991bb4106214dc389e7 "$sdk"
install_archive "$repository/platform-36_r02.zip" 2c1a80dd4d9f7d0e6dd336ec603d9b5c55a6f576 "$sdk/platforms"
install_archive "$repository/build-tools_r36_linux.zip" b0b6376977657e8ad9b969bacf4093601da2c6fb "$sdk/build-tools"
case "$api" in
    29) image=x86_64-29_r13.zip; digest=50c2953ab13f312ed797a961577ee74a911d087d ;;
    31) image=x86_64-31_r14.zip; digest=9aedd3e85cad7a479146f6858f4a94840c2a3f29 ;;
    36) image=x86_64-36_r07.zip; digest=c6bf44bdcd885bb902b4ba752d111a073ad7a817 ;;
    *) printf 'Unsupported API %s\n' "$api" >&2; exit 2 ;;
esac
install_archive "$repository/sys-img/google_apis/$image" "$digest" "$sdk/system-images/android-$api/google_apis"
printf '%s\n' "$sdk/platform-tools" >> "$GITHUB_PATH"

mkdir -p "$ANDROID_AVD_HOME/lvtian-recording.avd"
cat > "$ANDROID_AVD_HOME/lvtian-recording.ini" <<EOF
avd.ini.encoding=UTF-8
path=$ANDROID_AVD_HOME/lvtian-recording.avd
target=android-$api
EOF
cat > "$ANDROID_AVD_HOME/lvtian-recording.avd/config.ini" <<EOF
AvdId=lvtian-recording
abi.type=x86_64
image.sysdir.1=system-images/android-$api/google_apis/x86_64/
tag.id=google_apis
hw.cpu.arch=x86_64
hw.cpu.ncore=4
hw.ramSize=4096
hw.lcd.width=540
hw.lcd.height=960
hw.lcd.density=220
hw.gpu.enabled=yes
hw.gpu.mode=swiftshader
hw.keyboard=yes
hw.audioInput=yes
hw.audioOutput=yes
disk.dataPartition.size=4096M
PlayStore.enabled=false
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

python3 -m venv "$RUNNER_TEMP/lvtian-python"
python="$RUNNER_TEMP/lvtian-python/bin/python"
"$python" -m pip install grpcio==1.76.0 grpcio-tools==1.76.0
if [ "$api" = 36 ]; then
    "$python" -m pip install wsgidav==4.3.3 cheroot==10.0.1
fi
mkdir -p "$RUNNER_TEMP/lvtian-grpc" "$RUNNER_TEMP/lvtian-java" "$RUNNER_TEMP/lvtian-dex"
"$python" -m grpc_tools.protoc -I"$sdk/emulator/lib" --python_out="$RUNNER_TEMP/lvtian-grpc" \
    --grpc_python_out="$RUNNER_TEMP/lvtian-grpc" "$sdk/emulator/lib/emulator_controller.proto"
jar="$sdk/platforms/android-36/android.jar"
javac --release 8 -cp "$jar" -d "$RUNNER_TEMP/lvtian-java" .github/diagnostics/recording/NativeUiProbe.java
d8_path=$(find "$sdk/build-tools" -type f -name d8 -print -quit)
"$d8_path" --lib "$jar" --output "$RUNNER_TEMP/lvtian-dex" "$RUNNER_TEMP/lvtian-java/NativeUiProbe.class"

timeout 300 adb wait-for-device
timeout 300 bash -c 'until [ "$(adb shell getprop sys.boot_completed | tr -d "\r")" = 1 ]; do sleep 5; done'
for attempt in 1 2 3 4 5; do
    timeout 30 adb wait-for-device
    if [ "$(adb shell id -u 2>/dev/null | tr -d '\r' || true)" = 0 ]; then break; fi
    adb root || true
    sleep 3
done
timeout 30 adb wait-for-device
test "$(adb shell id -u | tr -d '\r')" = 0
adb shell wm size 540x960
adb shell wm density 220
for scale in window_animation_scale transition_animation_scale animator_duration_scale; do
    adb shell settings put global "$scale" 0
done
adb shell cmd connectivity airplane-mode enable || true
adb shell svc wifi disable
adb shell svc data disable
adb push "$RUNNER_TEMP/lvtian-dex/classes.dex" /data/local/tmp/lvtian-ui.dex
export PYTHONPATH="$RUNNER_TEMP/lvtian-grpc:$PWD/.github/diagnostics/recording"
if [ "${GESTURE_EMULATOR:-false}" = true ]; then
    "$python" -u .github/diagnostics/gestures/verify.py "$apk"
else
    "$python" -u .github/diagnostics/recording/shared_recordings.py "$api" "$apk"
fi
