#!/usr/bin/env bash
set -euo pipefail

# Expo 通过反射调用公开的 Context 构造方法。只查类名无法识别被 R8 清空的类。
dexdump=${1:?需要 Android SDK dexdump 路径}
apk=${2:?需要 APK 路径}
view='Lcom/lvtian/chattable/ChatTableGestureView;'
"$dexdump" -e "$apk" | awk -F "'" -v view="$view" '
  /Class descriptor/ { target = ($2 == view); constructor = 0 }
  target && /Access flags/ { target = /PUBLIC/ && !/ABSTRACT/ }
  target && /^ +name +:/ { constructor = ($2 == "<init>") }
  target && constructor && /^ +type +:/ { constructor = ($2 == "(Landroid/content/Context;)V") }
  target && constructor && /^ +access +:/ && /PUBLIC/ { found = 1 }
  END {
    if (!found) {
      print "APK 缺少可实例化的 ChatTableGestureView(Context)，请检查 R8 保留规则。" > "/dev/stderr"
      exit 1
    }
  }
'
