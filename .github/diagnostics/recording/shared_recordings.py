import hashlib
import json
import math
import os
import re
import shlex
import struct
import subprocess
import sys
import tempfile
import time
import xml.etree.ElementTree as ET
from pathlib import Path, PurePosixPath
from urllib.parse import quote

import grpc
import emulator_controller_pb2 as emulator
import emulator_controller_pb2_grpc as service

PACKAGE = 'com.lvtian'
DATA = f'/data/user/0/{PACKAGE}/files'
PRIVATE = f'{DATA}/meeting-recordings'
TEMP = f'{DATA}/Audio'
LEGACY_TITLE = 'Legacy recording E2E'
RENAMED = 'Public recording E2E'
EXPORT = '/sdcard/Documents/Lvtian-export-test'
RATE = 44100
AUDIO = emulator.AudioFormat(samplingRate=RATE, channels=emulator.AudioFormat.Mono,
                            format=emulator.AudioFormat.AUD_FMT_S16)


def run(*args, check=True, timeout=30):
    result = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    if check and result.returncode:
        raise RuntimeError(f'{args!r}: {result.stdout}\n{result.stderr}')
    return result.stdout.strip()


def shell(command, *, check=True, timeout=18):
    return run('adb', 'shell', command, check=check, timeout=timeout)


def live_nodes(timeout=8):
    try:
        snapshot = shell('CLASSPATH=/data/local/tmp/lvtian-ui.dex app_process /system/bin NativeUiProbe',
                         check=False, timeout=timeout)
    except subprocess.TimeoutExpired:
        return []
    if snapshot.startswith('['):
        return json.loads(snapshot)
    return []


def nodes():
    snapshot = live_nodes()
    if snapshot:
        return snapshot
    xml = '/data/local/tmp/lvtian-ui.xml'
    shell(f'rm -f {xml}; uiautomator dump {xml}', check=False)
    try:
        return [item.attrib for item in ET.fromstring(shell(f'cat {xml}', check=False)).iter('node')]
    except ET.ParseError:
        return []


def label(node):
    return node.get('text') or node.get('content-desc') or ''


def tap(node):
    left, top, right, bottom = map(int, re.findall(r'-?\d+', node['bounds']))
    shell(f'input tap {(left + right) // 2} {(top + bottom) // 2}')


def find(*labels, click=False, seconds=38, field=None):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        snapshot = nodes()
        for node in snapshot:
            value = node.get(field) if field else label(node)
            if value and any(value.casefold() == text.casefold() or value.casefold().startswith(text.casefold() + ',')
                             for text in labels):
                if click:
                    print(f'Tapping {value}', flush=True)
                    tap(node)
                return node
        time.sleep(0.4)
    raise AssertionError(f'Missing {labels!r}, visible labels {[label(node) for node in snapshot if label(node)]}')


def activate_app():
    print(shell(f'am start -W -n {PACKAGE}/.MainActivity', timeout=60), flush=True)


def launch():
    shell('input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard')
    activate_app()
    find('Flash', '闪念')


def install(apk, api):
    run('adb', 'install', str(apk), timeout=90)
    shell(f'pm grant {PACKAGE} android.permission.RECORD_AUDIO')
    if api >= 33:
        shell(f'pm grant {PACKAGE} android.permission.POST_NOTIFICATIONS')


def emulator_token():
    for home in (Path(os.environ['XDG_RUNTIME_DIR']), Path(os.environ['ANDROID_EMULATOR_HOME']), Path.home() / '.android'):
        for path in (home / 'avd' / 'running').glob('pid_*.ini'):
            config = dict(line.split('=', 1) for line in path.read_text().splitlines() if '=' in line)
            if config.get('grpc.port') == '18554' and config.get('grpc.token'):
                return config['grpc.token']
    raise RuntimeError('Could not get the local emulator gRPC token')


def inject_tone(rpc, metadata):
    def packets():
        frames = RATE // 50
        for index in range(500):
            samples = [int(15000 * math.sin(2 * math.pi * 523.25 * (index * frames + n) / RATE))
                       for n in range(frames)]
            yield emulator.AudioPacket(format=AUDIO, audio=struct.pack(f'<{frames}h', *samples))
    rpc.injectAudio(packets(), timeout=30, metadata=metadata)


def recording_end():
    for _ in range(7):
        for node in live_nodes(timeout=3):
            if node.get('content-desc') in ('End recording', '结束录音'):
                return node
        # The live waveform can keep UiAutomation busy. The red End button remains centered.
        png = subprocess.check_output(('adb', 'exec-out', 'screencap', '-p'), timeout=8)
        width, height = struct.unpack_from('>II', png, 16)
        pixels = subprocess.run(('ffmpeg', '-v', 'error', '-i', 'pipe:0', '-f', 'rawvideo', '-pix_fmt',
                                 'rgb24', 'pipe:1'), input=png, capture_output=True, check=True, timeout=8).stdout
        for y in range(height // 2, height - 20, 6):
            red = [x for x in range(width * 3 // 8, width * 5 // 8)
                   if pixels[(y * width + x) * 3:(y * width + x) * 3 + 3] == b'\xd3\x2f\x2f']
            if len(red) > width // 8:
                return {'bounds': f'[{red[0]},{y}][{red[-1]},{y + 8}]'}
        time.sleep(0.5)
    raise AssertionError('Could not find the visible End recording button')


def record(rpc, metadata, fail_copy=False):
    find('Flash', '闪念', click=True)
    find('Start recording', '开始录音', click=True)
    try:
        end = recording_end()
    except AssertionError:
        # A cold emulator can hit Expo Audio's foreground-service binding timeout.
        find('Could not start recording. Check whether another app is using the microphone.',
             '无法开始录音。请检查麦克风是否被其他应用占用。', seconds=3)
        print('First recording start failed. Retrying from the recording page.', flush=True)
        find('Start recording', '开始录音', click=True)
        end = recording_end()
    inject_tone(rpc, metadata)
    if fail_copy:
        # MediaRecorder still has its output descriptor. The later copy must reopen the file.
        staged = files(TEMP)
        assert len(staged) == 1, staged
        shell(f'chmod 000 {shlex.quote(staged[0])}')
    tap(end)


def files(folder):
    return shell(f'find {shlex.quote(folder)} -type f -name "*.m4a"', check=False).splitlines()


def inspect_file(path, work, name):
    destination = work / f'{name}.m4a'
    run('adb', 'pull', path, str(destination))
    result = json.loads(run('ffprobe', '-v', 'error', '-select_streams', 'a:0', '-show_entries',
                            'stream=codec_name:format=duration,size', '-of', 'json', str(destination)))
    print(f'{name}: {result}', flush=True)
    assert result['streams'] == [{'codec_name': 'aac'}] and float(result['format']['duration']) > 2, result
    run('ffmpeg', '-v', 'error', '-i', str(destination), '-f', 'null', '-')
    return hashlib.sha256(destination.read_bytes()).hexdigest()


def public_rows(relative):
    selection = shlex.quote(f"relative_path IN ('{relative}/', '{relative}')")
    for volume in ('external_primary', 'external'):
        rows = shell(f'content query --uri content://media/{volume}/audio/media '
                     f'--projection _id:_display_name:relative_path:is_pending --where {selection}', check=False)
        if 'Row:' in rows:
            return rows
    return rows


def assert_public(relative, title):
    rows = public_rows(relative)
    assert rows.count('Row:') == 1 and f'_display_name={title}.m4a' in rows and 'is_pending=1' not in rows, rows
    print(f'Published MediaStore audio: {rows}', flush=True)
    return re.search(r'_id=(\d+)', rows)[1]


def browse_public(relative, title):
    directory = 'content://com.android.externalstorage.documents/document/' + quote(f'primary:{relative}', safe='')
    shell('am start -W -a android.intent.action.OPEN_DOCUMENT -c android.intent.category.OPENABLE '
          f'-t audio/mp4 --eu android.provider.extra.INITIAL_URI {shlex.quote(directory)}')
    find(title + '.m4a')
    print(f'System file picker shows {relative}/{title}.m4a', flush=True)
    shell('input keyevent 4')
    activate_app()
    find('Recording saved', '录音已保存')


def history():
    find('Me', '我', click=True)
    try:
        find('Recordings', '录音', click=True, seconds=5)
    except AssertionError:
        shell('input swipe 260 834 260 290 350')
        find('Recordings', '录音', click=True)


def play(title):
    find(title, click=True)
    find('Play recording', '播放录音', click=True, field='content-desc')
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        sessions = shell('dumpsys media_session')
        candidates = re.findall(r'[^\n]*com\.lvtian[^\n]*\n(?:.*\n){0,16}', sessions)
        for session in candidates:
            progress = re.search(r'state=(?:PLAYING\(3\)|3), position=(\d+)', session)
            if progress and int(progress[1]) > 0:
                print(f'In-app playback advanced for {title} to {progress[1]} ms', flush=True)
                return
        time.sleep(0.5)
    raise AssertionError(f'Android playback did not advance for {title}: {candidates}')

def open_recording_menu():
    find('More options', '更多选项', click=True, field='content-desc')
    find('Rename', '重命名')


def verify_player_layout():
    def pixels():
        png = subprocess.check_output(('adb', 'exec-out', 'screencap', '-p'), timeout=8)
        size = struct.unpack_from('>II', png, 16)
        rgb = subprocess.run(('ffmpeg', '-v', 'error', '-i', 'pipe:0', '-f', 'rawvideo', '-pix_fmt',
                              'rgb24', 'pipe:1'), input=png, capture_output=True, check=True, timeout=8).stdout
        return (*size, rgb)

    find('Pause playback', '暂停播放', click=True, field='content-desc')
    status = find('Ready to play', '准备播放')
    track = find('Playback position', '播放进度', field='content-desc')
    _, _, _, top = map(int, re.findall(r'-?\d+', status['bounds']))
    _, bottom, _, _ = map(int, re.findall(r'-?\d+', track['bounds']))
    for _ in range(6):
        width, height, before = pixels()
        # Exclude the blue slider and look for decoded peak bars across the waveform.
        def blue_at(x, y):
            r, g, b = before[(y * width + x) * 3:(y * width + x) * 3 + 3]
            return b - r > 29 and b - g > 13
        columns = sum(any(blue_at(x, y) for y in range(top + 15, bottom - 18, 3))
                      for x in range(16, width - 16))
        if columns > width // 10:
            break
        time.sleep(1)
    else:
        raise AssertionError(f'Expected real decoded waveform bars across the plot, found {columns} columns')
    open_recording_menu()
    _, _, after = pixels()
    # The popup ends in the upper third; the waveform, seek track and transport remain in place.
    offset = height * width * 3 * 2 // 5
    assert before[offset:] == after[offset:], 'The player layout shifted under its popup'
    print(f'Decoded waveform used {columns} visible columns and the overlay preserved the underlying pixels', flush=True)
    shell('input keyevent 4')
    left, top, right, bottom = map(int, re.findall(r'-?\d+', track['bounds']))
    y = (top + bottom) // 2
    shell(f'input swipe {left + (right - left) // 4} {y} {left + (right - left) * 3 // 4} {y} 450')
    find('00:00:07', seconds=8)
    print('Dragging the seek bar moved the paused position to 7 seconds', flush=True)
    open_recording_menu()

def rename():
    open_recording_menu()
    find('Rename', '重命名', click=True)
    for _ in range(3):
        editor = find('android.widget.EditText', click=True, field='class')
        current = editor.get('text') or ''
        if current:
            shell('input keyevent 123; input keyevent ' + ' '.join(['67'] * len(current)))
        time.sleep(0.5)
        shell('input text ' + shlex.quote(RENAMED.replace(' ', '%s')))
        editor = find('android.widget.EditText', field='class')
        if editor.get('text') == RENAMED:
            break
    else:
        raise AssertionError(f'The rename field did not receive the full title: {editor.get("text")}')
    find('Save', '保存', click=True)
    find('More options', '更多选项', field='content-desc')
    find(RENAMED)


def export_original():
    shell(f'mkdir -p {EXPORT}')
    find('Export original file', '导出原文件', click=True)
    try:
        find('Documents', '文档', click=True, seconds=4)
    except AssertionError:
        find('Show roots', 'Open navigation drawer', '显示根目录', click=True)
        model = shell('getprop ro.product.model')
        try:
            find(model, 'Internal storage', '内部存储空间', click=True, seconds=3)
        except AssertionError:
            shell('input keyevent 4')
            find('More options', '更多选项', click=True)
            find('Show internal storage', '显示内部存储空间', click=True)
            find('Show roots', 'Open navigation drawer', '显示根目录', click=True)
            find(model, 'Internal storage', '内部存储空间', click=True)
        find('Documents', '文档', click=True)
    find(PurePosixPath(EXPORT).name, click=True)
    find('Use this folder', '使用此文件夹', 'Allow access to "Lvtian-export-test"', click=True)
    find('Allow', '允许', click=True)
    find('M4A file exported', '已导出 M4A 文件')
    find('OK', '确定', click=True)


def enter_setting(value, *labels):
    try:
        caption = find(*labels, seconds=3)
    except AssertionError:
        shell('input swipe 265 800 265 470 280')
        caption = find(*labels)
    caption_bottom = int(re.findall(r'-?\d+', caption['bounds'])[-1])
    editors = [node for node in nodes() if node.get('class') == 'android.widget.EditText']
    editor = next((node for node in editors if int(re.findall(r'-?\d+', node['bounds'])[1]) >= caption_bottom), None)
    if editor is None:
        shell('input swipe 265 800 265 600 280')
        caption = find(*labels)
        caption_bottom = int(re.findall(r'-?\d+', caption['bounds'])[-1])
        editor = next(node for node in nodes() if node.get('class') == 'android.widget.EditText'
                      and int(re.findall(r'-?\d+', node['bounds'])[1]) >= caption_bottom)
    tap(editor)
    time.sleep(0.5)
    current = editor.get('text') or ''
    if current:
        shell('input keyevent 123; input keyevent ' + ' '.join(['67'] * len(current)))
    shell('input text ' + shlex.quote(value))
    if shell('dumpsys input_method | grep -m1 "mInputShown=true"', check=False):
        shell('input keyevent 4')


def wait_for(predicate, description, seconds=70):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if value := predicate():
            return value
        time.sleep(0.5)
    raise AssertionError(description)


def configure_webdav(port):
    run('adb', 'reverse', f'tcp:{port}', f'tcp:{port}')
    shell('cmd connectivity airplane-mode disable; svc wifi enable')
    wait_for(lambda: 'COMPLETED' in shell('cmd wifi status'), 'The emulator Wi-Fi did not reconnect')
    find('Me', '我', click=True)
    try:
        find('Cloud Sync', '云端同步', click=True, seconds=5)
    except AssertionError:
        shell('input swipe 260 834 260 310 350')
        find('Cloud Sync', '云端同步', click=True)
    enter_setting(f'http://127.0.0.1:{port}/repo', 'Server Address', '服务器地址 (Server)')
    enter_setting('testuser', 'Username', '账户 (Username)')
    enter_setting('testpassword', 'Password', '密码 (Password)')
    enter_setting('notes', 'Flash notes folder', '闪念笔记文件夹')
    enter_setting('calls/audio', 'Recordings folder', '录音文件夹')
    try:
        find('Validate and Save', '验证并保存配置', click=True, seconds=5)
    except AssertionError:
        shell('input swipe 265 830 265 510 280')
        find('Validate and Save', '验证并保存配置', click=True)
    shell('input swipe 265 420 265 830 300')
    find('WebDAV · Connected', 'WebDAV · 已连接', seconds=45)
    shell('input keyevent 4')


def verify_webdav(work, legacy, rpc, metadata, folder, relative):
    from webdav_fixture import test_server

    root = work / 'dav'
    repo = root / 'repo'
    notes = repo / 'notes'
    remote_folder = repo / 'calls/audio'
    notes.mkdir(parents=True)
    retained_note = notes / 'existing.md'
    retained_note.write_text('Existing flash note', encoding='utf-8')
    remote_folder.mkdir(parents=True)
    retained_audio = remote_folder / 'existing.m4a'
    retained_audio.write_bytes(legacy.read_bytes())
    with test_server(root, 0) as port:
        try:
            configure_webdav(port)
            record(rpc, metadata)
            find('Recording saved', '录音已保存')
            created = files(folder)
            assert len(created) == 1, created
            title = PurePosixPath(created[0]).stem
            digest = inspect_file(created[0], work, 'webdav-local')
            assert_public(relative, title)
            remote = wait_for(lambda: next((item for item in remote_folder.glob('meeting-*.m4a')
                                           if hashlib.sha256(item.read_bytes()).hexdigest() == digest), None),
                              'WebDAV did not receive the original M4A bytes')
            assert sorted(remote_folder.glob('*.m4a')) == sorted([retained_audio, remote])
            print('WebDAV upload matches the original public M4A bytes', flush=True)
            shell('input keyevent 4')
            history()
            play(title)
            open_recording_menu()
            find('Delete', '删除', click=True)
            find('Delete recording?', '删除录音？')
            find('Cancel', '取消', click=True)
            assert remote.exists() and files(folder) == created
            open_recording_menu()
            find('Delete', '删除', click=True)
            find('Delete recording?', '删除录音？')
            find('Delete', '删除', click=True)
            find(LEGACY_TITLE)
            wait_for(lambda: not remote.exists(), 'The confirmed app delete did not remove its WebDAV file')
            assert not files(folder)
            assert retained_audio.read_bytes() == legacy.read_bytes()
            assert retained_note.read_text(encoding='utf-8') == 'Existing flash note'
            print('Confirmed delete removed only the selected local and WebDAV recording', flush=True)
            shell('input keyevent 4')
        finally:
            run('adb', 'reverse', '--remove', f'tcp:{port}', check=False)


def main(api, apk, work, rpc, metadata):
    relative = 'Music/Lvtian'
    folder = f'/sdcard/{relative}'
    install(apk, api)
    permissions = shell(f'dumpsys package {PACKAGE}')
    assert not re.search(r'android\.permission\.(READ_MEDIA_AUDIO|READ_EXTERNAL_STORAGE|WRITE_EXTERNAL_STORAGE): granted=true',
                         permissions), permissions
    launch()
    legacy = work / f'{LEGACY_TITLE}.m4a'
    run('ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=523.25:duration=10', '-c:a', 'aac', str(legacy))
    legacy_folder = f'{PRIVATE}/1733020000000-0123456789abcdef'
    legacy_path = f'{legacy_folder}/{legacy.name}'
    shell(f'mkdir -p {legacy_folder}')
    run('adb', 'push', str(legacy), legacy_path)
    shell(f'chown -R "$(stat -c %u:%g {DATA})" {PRIVATE}; restorecon -RF {PRIVATE}')
    recording = files(PRIVATE)
    assert recording == [legacy_path], recording
    time.sleep(15)

    if api >= 31:
        if api == 31:
            shell('CLASSPATH=/data/local/tmp/lvtian-ui.dex app_process /system/bin NativeUiProbe vibrate')
        else:
            shell('cmd audio set-ringer-mode VIBRATE')
        ringer = shell('dumpsys audio | grep -i -A3 "Ringer mode" | head -8')
        print(ringer, flush=True)
        assert 'VIBRATE' in ringer.upper(), ringer
    record(rpc, metadata)
    find('Recording saved', '录音已保存')
    created = files(folder)
    assert len(created) == 1 and not files(TEMP), created
    original = created[0]
    title = PurePosixPath(original).stem
    digest = inspect_file(original, work, 'shared')
    assert_public(relative, title)
    browse_public(relative, title)
    assert files(PRIVATE) == [legacy_path]
    shell('input keyevent 4')
    history()
    play(LEGACY_TITLE)
    verify_player_layout()
    export_original()
    exported = files(EXPORT)
    assert len(exported) == 1 and inspect_file(exported[0], work, 'exported') == hashlib.sha256(legacy.read_bytes()).hexdigest(), exported
    shell('input keyevent 4')
    play(title)

    rename()
    renamed = f'{folder}/{RENAMED}.m4a'
    assert files(folder) == [renamed]
    assert_public(relative, RENAMED)
    assert inspect_file(renamed, work, 'renamed') == digest
    open_recording_menu()
    assert not any(label(n) in ('Export original file', '导出原文件') for n in nodes())
    find('Delete', '删除', click=True)
    find('Delete recording?', '删除录音？')
    find('Delete', '删除', click=True)
    find(LEGACY_TITLE)
    assert not files(folder) and files(PRIVATE) == [legacy_path]
    assert inspect_file(legacy_path, work, 'legacy') == hashlib.sha256(legacy.read_bytes()).hexdigest()

    shell('input keyevent 4')
    if api == 36:
        verify_webdav(work, legacy, rpc, metadata, folder, relative)
    record(rpc, metadata, fail_copy=True)
    find('Retry saving', '重试保存')
    assert not any(label(node) in ('Recording saved', '录音已保存') for node in nodes())
    staged = files(TEMP)
    assert len(staged) == 1 and 'Row:' not in public_rows(relative), staged
    staged_digest = inspect_file(staged[0], work, 'staged')

    shell(f'am force-stop {PACKAGE}')
    launch()
    find('Flash', '闪念', click=True)
    find('Start recording', '开始录音', click=True)
    find('Retry saving', '重试保存')
    shell(f'chmod 600 {shlex.quote(staged[0])}')
    find('Retry saving', '重试保存', click=True)
    find('Recording saved', '录音已保存')
    recovered = files(folder)
    assert len(recovered) == 1 and not files(TEMP), recovered
    assert_public(relative, PurePosixPath(recovered[0]).stem)
    assert inspect_file(recovered[0], work, 'retried') == staged_digest

    run('adb', 'uninstall', PACKAGE)
    assert files(folder) == recovered
    assert inspect_file(recovered[0], work, 'after-uninstall') == staged_digest
    install(apk, api)
    launch()
    history()
    find('No recordings yet', '暂无录音')
    assert files(folder) == recovered

    # Lose the source of a failed save, then verify the next recording can still start.
    shell('input keyevent 4')
    record(rpc, metadata, fail_copy=True)
    find('Retry saving', '重试保存')
    lost = files(TEMP)
    assert len(lost) == 1 and files(folder) == recovered, lost
    shell(f'am force-stop {PACKAGE}; rm {shlex.quote(lost[0])}')
    launch()
    record(rpc, metadata)
    find('Recording saved', '录音已保存')
    assert len(files(folder)) == 2 and not files(TEMP)
    print(f'Android API {api} shared recording checks passed', flush=True)


if __name__ == '__main__':
    token = emulator_token()
    with tempfile.TemporaryDirectory(prefix='lvtian-recording-') as work:
        with grpc.insecure_channel('127.0.0.1:18554') as channel:
            main(int(sys.argv[1]), Path(sys.argv[2]), Path(work), service.EmulatorControllerStub(channel),
                 (('authorization', f'Bearer {token}'),))
