"""在 540 × 960、220 dpi 的离线模拟器上检查真实手势分发。"""
import re
import struct
import subprocess
import sys
import time
from shared_recordings import activate_app, find, install, label, nodes, shell


def bounds(label):
    node = find(label, seconds=8)
    return tuple(map(int, re.findall(r'-?\d+', node['bounds'])))


def swipe(x, y, dx, dy, ms=300):
    shell(f'input swipe {x} {y} {x + dx} {y + dy} {ms}')
    time.sleep(0.9)


def middle_row():
    for node in nodes():
        match = re.fullmatch(r'Row-(\d+)', label(node))
        if match:
            _, top, _, bottom = map(int, re.findall(r'-?\d+', node['bounds']))
            if 360 < top < 570:
                return int(match[1]), (top + bottom) // 2
    raise AssertionError('屏幕中部没有可测试的录音卡片')


def table_pixels(y):
    # 原生表格的单元格不一定进入无障碍树，比较表格内部像素，排除系统栏和滚动条。
    frame = subprocess.check_output(['adb', 'exec-out', 'screencap'], timeout=12)
    width, height, fmt = struct.unpack_from('<III', frame)
    assert (width, height) == (540, 960) and fmt in (1, 2)
    stride = width * 4
    pixels = frame[-height * stride:]
    return b''.join(pixels[row * stride + 240:row * stride + 1920] for row in range(y - 30, y + 30))


def verify(apk):
    install(apk, 36)
    shell('input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard')
    activate_app()
    find('Ready')
    above = bounds('Above')
    y = above[3] + 75
    first = table_pixels(y)
    swipe(110, y, 305, 0, 130)
    assert bounds('Above') == above and table_pixels(y) == first, '左边界右滑改变了表格或列表'
    find('Ready', seconds=3)
    swipe(415, y, -310, 28)
    assert bounds('Above') == above and table_pixels(y) != first, '斜向横滑没有移动表格或带动列表'
    for _ in range(3):
        swipe(90, y, 355, 0, 180)
    assert bounds('Above') == above and table_pixels(y) == first, '右滑没有回到首列'
    find('Ready', seconds=3)
    swipe(103, bounds('Below')[1] - 32, 280, 4)
    find('Quoted', seconds=3)
    swipe(270, y, -45, 155, 380)
    assert bounds('Above')[1] > above[1] + 45, '表格内下滑未翻阅聊天'
    find('Quoted', click=True)
    find('List')
    first, middle = middle_row()
    swipe(360, middle, -140, -245, 210)
    find('List', seconds=3)
    row, middle = middle_row()
    assert row > first, '斜向上滑没有滚动录音列表'
    # 一次按下先竖滑再横移。竖滑越过阈值后，即使最终位移偏横也不能展开卡片。
    shell(f'cmd input motionevent DOWN 400 {middle}; cmd input motionevent MOVE 395 {middle + 65}; '
          f'cmd input motionevent MOVE 140 {middle + 70}; cmd input motionevent UP 120 {middle + 70}')
    time.sleep(1)
    find('List', seconds=3)
    row, middle = middle_row()
    swipe(400, middle, -285, 4)
    find(f'Open-{row}', seconds=3)
    swipe(88, middle, 260, 0)
    find('List', seconds=3)
    print('表格首列边界、横滑往返、正文引用、聊天竖滑及录音卡片方向检查通过')


if __name__ == '__main__':
    verify(sys.argv[1])
