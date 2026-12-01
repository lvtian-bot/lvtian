#!/usr/bin/env bash
set -euo pipefail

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
install_archive "$repository/platform-tools_r37.0.3-linux.zip" e1579b288a7ae4e9bc28dedec6a154d78b3c04ed "$ANDROID_HOME"
install_archive "$repository/emulator-linux_x64-16970787.zip" 5f7314368fc6c05c937f6991bb4106214dc389e7 "$ANDROID_HOME"
install_archive "$repository/sys-img/google_apis/x86_64-36_r07.zip" c6bf44bdcd885bb902b4ba752d111a073ad7a817 "$ANDROID_HOME/system-images/android-36/google_apis"
install_archive "$repository/platform-36_r02.zip" 2c1a80dd4d9f7d0e6dd336ec603d9b5c55a6f576 "$ANDROID_HOME/platforms"
install_archive "$repository/build-tools_r36_linux.zip" b0b6376977657e8ad9b969bacf4093601da2c6fb "$ANDROID_HOME/build-tools"
printf '%s\n' "$ANDROID_HOME/platform-tools" >> "$GITHUB_PATH"

mkdir -p "$ANDROID_AVD_HOME/lvtian36.avd"
cat > "$ANDROID_AVD_HOME/lvtian36.ini" <<EOF
avd.ini.encoding=UTF-8
path=$ANDROID_AVD_HOME/lvtian36.avd
target=android-36
EOF
cat > "$ANDROID_AVD_HOME/lvtian36.avd/config.ini" <<'EOF'
AvdId=lvtian36
avd.ini.encoding=UTF-8
abi.type=x86_64
image.sysdir.1=system-images/android-36/google_apis/x86_64/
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
