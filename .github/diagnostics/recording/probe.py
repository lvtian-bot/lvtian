import concurrent.futures
import json
import math
import os
from pathlib import Path
import re
import shlex
import sqlite3
import struct
import subprocess
import tempfile
import time
import wave
import xml.etree.ElementTree as ET

import grpc
import emulator_controller_pb2 as emulator
import emulator_controller_pb2_grpc as service

PACKAGE = 'com.lvtian'
DATA = f'/data/user/0/{PACKAGE}'
EXPECTED_UPDATE = '01a22fb6-5b92-7caa-aea0-0bb1e2a225b6'
RECORDING_FILES = f'{DATA}/files/meeting-recordings'
UI_XML = '/data/local/tmp/lvtian-ui.xml'
ROOT = Path(tempfile.mkdtemp(prefix='lvtian-audio-'))
SAMPLE_RATE = 44100
AUDIO = emulator.AudioFormat(samplingRate=SAMPLE_RATE, channels=emulator.AudioFormat.Mono,
                             format=emulator.AudioFormat.AUD_FMT_S16)


def run(*args, check=True, timeout=45):
    return subprocess.run(args, check=check, timeout=timeout, text=True, capture_output=True)


def shell(command, *, check=True, timeout=25):
    return run('adb', 'shell', command, check=check, timeout=timeout).stdout.strip()


def live_ui(timeout=25):
    live_tree = shell('CLASSPATH=/data/local/tmp/lvtian-native-sound-probe.dex '
                      'app_process /system/bin NativeUiProbe', check=False, timeout=timeout)
    if live_tree.startswith('['):
        return json.loads(live_tree)
    return []


def ui():
    live_tree = live_ui()
    if live_tree:
        return live_tree
    shell(f'rm -f {UI_XML}; uiautomator dump {UI_XML}', check=False)
    xml = shell(f'cat {UI_XML}', check=False)
    try:
        return list(ET.fromstring(xml).iter('node'))
    except ET.ParseError:
        return []


def wait_node(*labels, press=False, control=False, deadline_seconds=35):
    deadline = time.monotonic() + deadline_seconds
    while time.monotonic() < deadline:
        nodes = ui()
        for node in nodes:
            if control and node.get('content-desc') not in labels:
                continue
            value = node.get('text') or node.get('content-desc') or ''
            if value not in labels and not any(value.startswith(label + ',') for label in labels):
                continue
            if press:
                x1, y1, x2, y2 = (int(v) for v in re.findall(r'\d+', node.get('bounds', '')))
                print(f'Tap {value!r}: enabled={node.get("enabled")} clickable={node.get("clickable")}', flush=True)
                shell(f'input tap {(x1 + x2) // 2} {(y1 + y2) // 2}')
            return node
        time.sleep(1)
    raise RuntimeError(f'Could not find {labels!r}, last UI ' + str([
        node.get('text') or node.get('content-desc') for node in nodes if node.get('text') or node.get('content-desc')]))


def files():
    return set(shell(f'find {RECORDING_FILES} -type f -name "*.m4a"', check=False).splitlines())


def read_emulator_connection():
    runtime = Path(os.environ.get('XDG_RUNTIME_DIR') or f'/run/user/{os.getuid()}')
    homes = [runtime, Path(os.environ['ANDROID_EMULATOR_HOME']), Path.home() / '.android']
    for home in homes:
        for path in (home / 'avd' / 'running').glob('pid_*.ini'):
            config = dict(line.partition('=')[::2] for line in path.read_text().splitlines() if '=' in line)
            if config.get('grpc.port') == '18554' and config.get('grpc.token'):
                return config['grpc.token']
    raise RuntimeError('The isolated emulator did not register its gRPC token')


def inject_tone(rpc, metadata, seconds):
    def packets():
        frames = SAMPLE_RATE // 50
        for index in range(50 * seconds):
            samples = [int(15000 * math.sin(2 * math.pi * 523.25 * (index * frames + n) / SAMPLE_RATE))
                       for n in range(frames)]
            yield emulator.AudioPacket(format=AUDIO, audio=struct.pack(f'<{frames}h', *samples))
    rpc.injectAudio(packets(), timeout=seconds + 20, metadata=metadata)


def capture_output(path):
    run('ffmpeg', '-hide_banner', '-f', 'pulse', '-i', 'lvtian.monitor', '-t', '9', '-ac', '1',
        '-ar', str(SAMPLE_RATE), str(path), timeout=26)


def capture_guest_output(rpc, metadata, path):
    with wave.open(str(path), 'wb') as output:
        output.setparams((1, 2, SAMPLE_RATE, 0, 'NONE', 'not compressed'))
        try:
            for packet in rpc.streamAudio(AUDIO, timeout=9, metadata=metadata):
                output.writeframes(packet.audio)
        except grpc.RpcError as error:
            if error.code() != grpc.StatusCode.DEADLINE_EXCEEDED:
                print(f'Guest output capture unavailable: {error.code()}', flush=True)


def stop_button(rpc, metadata):
    labels = ('End recording', '结束录音')
    for _ in range(8):
        for node in live_ui():
            if node.get('content-desc') in labels and node.get('enabled'):
                x1, y1, x2, y2 = (int(v) for v in re.findall(r'\d+', node.get('bounds', '')))
                return ((x1 + x2) // 2, (y1 + y2) // 2)
        frame = rpc.getScreenshot(emulator.ImageFormat(format=emulator.ImageFormat.RGB888),
                                  timeout=10, metadata=metadata)
        width, height = frame.width, frame.height
        rgb = frame.image
        # The recording page uses the dangerStrong red for the broad End recording button.
        if width > 0 and height > 0 and len(rgb) == width * height * 3:
            for y in range(height // 2, height - 20, 6):
                red = [x for x in range(18, width // 2)
                       if tuple(rgb[(y * width + x) * 3:(y * width + x) * 3 + 3]) == (211, 47, 47)]
                if len(red) > width // 4:
                    print('End recording button located from its visible red fill', flush=True)
                    return ((red[0] + red[-1]) // 2, y + 8)
        time.sleep(0.5)
    raise RuntimeError('Could not locate the visible End recording button')


def volume(path):
    log = run('ffmpeg', '-hide_banner', '-i', str(path), '-af', 'volumedetect', '-f', 'null', '-').stderr
    value = re.search(r'max_volume: ([-.0-9]+) dB', log)
    return float(value[1]) if value else None


def tone_level(path):
    """Measure the injected 523.25 Hz tone apart from system taps and notifications."""
    rate = 22050
    pcm = subprocess.run(('ffmpeg', '-v', 'error', '-i', str(path), '-f', 's16le', '-ac', '1',
                          '-ar', str(rate), '-'), capture_output=True, check=True, timeout=25).stdout
    length = rate // 8
    basis = [2 * math.pi * 523.25 * n / rate for n in range(length)]
    sine, cosine = [math.sin(n) for n in basis], [math.cos(n) for n in basis]
    strongest = 0
    for start in range(0, len(pcm) - 2 * length, 2 * length):
        values = struct.unpack_from(f'<{length}h', pcm, start)
        vertical = sum(a * b for a, b in zip(values, sine))
        horizontal = sum(a * b for a, b in zip(values, cosine))
        strongest = max(strongest, 2 * math.hypot(vertical, horizontal) / (32768 * length))
    return round(20 * math.log10(strongest), 1) if strongest else None


def launch():
    shell('input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard')
    print(f'Activity launch: {shell(f"am start -W -n {PACKAGE}/.MainActivity", timeout=60)}', flush=True)
    try:
        wait_node('Flash', '闪念', deadline_seconds=16)
    except RuntimeError:
        print('Launcher state after first activity launch:', shell('dumpsys activity activities | grep topResumedActivity', check=False), flush=True)
        wait_node('Lvtian', '绿天', press=True, deadline_seconds=12)
        wait_node('Flash', '闪念', deadline_seconds=35)


def record(rpc, metadata, label):
    previous = files()
    wait_node('Flash', '闪念', press=True)
    wait_node('Start recording', '开始录音', press=True)
    x, y = stop_button(rpc, metadata)
    try:
        inject_tone(rpc, metadata, 12)
    finally:
        print('Tap End recording', flush=True)
        shell(f'input tap {x} {y}')
    wait_node('Recording saved', '录音已保存')
    created = files() - previous
    if len(created) != 1:
        raise RuntimeError(f'Expected exactly one persisted recording for {label}, got {len(created)}')
    recording = created.pop()
    copy = ROOT / f'{label}.m4a'
    run('adb', 'pull', recording, str(copy))
    info = json.loads(run('ffprobe', '-v', 'error', '-select_streams', 'a:0', '-show_entries',
                          'stream=codec_name,channels:format=duration,size', '-of', 'json', str(copy)).stdout)
    peak = volume(copy)
    print(f'{label} persisted from Android recorder: {json.dumps(info)}; peak dBFS={peak}', flush=True)
    if not info.get('streams') or float(info['format']['duration']) <= 1:
        raise RuntimeError(f'{label} did not contain a decodable audio track')
    if peak is None or peak < -70:
        print(f'{label}: injected virtual microphone tone was faint; use the original recording for comparisons', flush=True)
    shell('input keyevent 4')
    return recording


def play_from_history(rpc, metadata, recording, label, *, dedicated):
    wait_node('Me', '我', press=True)
    try:
        wait_node('Recordings', '录音', press=True, deadline_seconds=7)
    except RuntimeError:
        shell('input swipe 260 834 260 290 350')
        wait_node('Recordings', '录音', press=True)
    wait_node(Path(recording).stem, press=True)
    if dedicated:
        nodes = ui()
        if not any((n.get('text') or '') in ('Play recording', '播放录音') for n in nodes):
            raise RuntimeError('Independent player header not present; stop before testing a stale OTA')
    output = ROOT / f'{label}-android-output.wav'
    guest_output = ROOT / f'{label}-guest-output.wav'
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as threads:
        before = wait_node('Play recording', '播放录音', control=True)
        audio = threads.submit(capture_output, output)
        guest_audio = threads.submit(capture_guest_output, rpc, metadata, guest_output)
        time.sleep(0.3)
        x1, y1, x2, y2 = (int(v) for v in re.findall(r'\d+', before.get('bounds', '')))
        print(f'{label} Play control: enabled={before.get("enabled")} clickable={before.get("clickable")}', flush=True)
        shell(f'input tap {(x1 + x2) // 2} {(y1 + y2) // 2}')
        time.sleep(3.5)
        session = shell(f'dumpsys media_session | grep -A16 -m1 {PACKAGE} | head -17', check=False)
        print(f'{label} native media session:\n{session}', flush=True)
        try:
            view = live_ui(timeout=3)
        except subprocess.TimeoutExpired:
            view = []
        markers = [n.get('text') or n.get('content-desc') for n in view]
        print(f'{label} UI during playback: {list(filter(None, markers))}', flush=True)
        focus = shell(f'dumpsys audio | grep -Ei "{PACKAGE}|focus stack" | tail -22', check=False)
        print(f'{label} native audio state:\n{focus}', flush=True)
        try:
            audio.result()
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
            print(f'Host output capture unavailable: {error}', flush=True)
        guest_audio.result()
    peaks = [volume(path) for path in (output, guest_output) if path.exists() and path.stat().st_size > 44]
    audible = [peak for peak in peaks if peak is not None]
    peak = max(audible, default=None)
    print(f'{label} captured Android output peaks dBFS={peaks}', flush=True)
    levels = [tone_level(path) for path in (output, guest_output) if path.exists() and path.stat().st_size > 44]
    tone = max((level for level in levels if level is not None), default=None)
    print(f'{label} captured 523.25 Hz tone dBFS={levels}', flush=True)
    changed = any(marker in ('Pause playback', '暂停播放') for marker in markers)
    progressed = any(marker and re.fullmatch(r'00:0[1-9]', marker) for marker in markers)
    shell('input keyevent 4')
    shell('input keyevent 4')
    native_position = re.search(r'state=PLAYING\(3\), position=(\d+)', session)
    return {'pause_icon': changed, 'ui_advanced': progressed, 'output_peak': peak, 'tone_level': tone,
            'native_position': int(native_position[1]) if native_position else 0}


def set_ringer(mode):
    shell(f'cmd audio set-ringer-mode {mode}')
    actual = shell('dumpsys audio | grep -i -A3 "Ringer mode" | head -8', check=False)
    print(f'Ringer requested {mode}: {actual}', flush=True)


def compare_platform_player(recording, label):
    path = f'/data/local/tmp/{label}.m4a'
    shell(f'cp {shlex.quote(recording)} {path} && chmod 644 {path}')
    output = shell('CLASSPATH=/data/local/tmp/lvtian-native-sound-probe.dex '
                   f'app_process /system/bin NativeSoundProbe {path}', check=False, timeout=45)
    print(f'{label} Android platform MediaPlayer on same file:\n{output}', flush=True)
    return 'observedMs=' in output


def applied_update():
    database = ROOT / 'updates.db'
    for suffix in ('', '-wal', '-shm'):
        source = subprocess.run(('adb', 'exec-out', 'cat', f'{DATA}/databases/updates.db{suffix}'),
                                capture_output=True, timeout=25)
        # SQLite files are binary. Never reuse a WAL from a preceding snapshot.
        destination = Path(str(database) + suffix)
        destination.unlink(missing_ok=True)
        if source.returncode == 0:
            destination.write_bytes(source.stdout)
    if not database.exists():
        return False
    with sqlite3.connect(f'file:{database}?mode=ro', uri=True) as conn:
        rows = conn.execute('SELECT manifest, runtime_version, successful_launch_count, assets.relative_path '
                            'FROM updates LEFT JOIN assets ON assets.id = updates.launch_asset_id').fetchall()
    for manifest, runtime, launches, asset_path in rows:
        if json.loads(manifest).get('id') == EXPECTED_UPDATE and runtime == '0.3.9-audio2' and launches > 0:
            print(f'Applied production OTA {EXPECTED_UPDATE}, runtime {runtime}, successful launches {launches}', flush=True)
            return asset_path
    return None


def exercise_candidate(rpc, metadata, recording, asset_path):
    if not re.fullmatch(r'[A-Za-z0-9_.-]+', asset_path) or asset_path in ('.', '..'):
        raise RuntimeError('Unexpected Expo launch asset path')
    bundle = os.environ['LVTIAN_CANDIDATE_BUNDLE']
    asset = f'{DATA}/files/.expo-internal/{asset_path}'
    backup = '/data/local/tmp/lvtian-production-bundle.hbc'
    candidate = '/data/local/tmp/lvtian-candidate-bundle.hbc'
    shell('cmd connectivity airplane-mode enable; svc wifi disable; svc data disable')
    shell(f'am force-stop {PACKAGE}; test -f {asset}; cp {asset} {backup}')
    run('adb', 'push', bundle, candidate)
    try:
        shell(f'cat {candidate} > {asset}')
        expected = run('sha256sum', bundle).stdout.split()[0]
        actual = shell(f'sha256sum {asset}').split()[0]
        if expected != actual:
            raise RuntimeError('Candidate bundle hash differs inside isolated emulator')
        print(f'Locally loaded PR candidate {expected}; production Android APK and recorder unchanged', flush=True)
        launch()
        set_ringer('NORMAL')
        record(rpc, metadata, 'candidate-new')
        set_ringer('VIBRATE')
        result = play_from_history(rpc, metadata, recording, 'candidate-vibrate-after-record', dedicated=True)
        set_ringer('NORMAL')
        return result
    finally:
        shell(f'am force-stop {PACKAGE}; cat {backup} > {asset}')


def get_production_ota():
    shell('cmd connectivity airplane-mode disable; svc wifi enable; svc data enable')
    for _ in range(4):
        shell(f'am force-stop {PACKAGE}')
        launch()
        time.sleep(20)
        asset_path = applied_update()
        if asset_path:
            return asset_path
    raise RuntimeError('The expected production OTA was not loaded')


def focused_comparison(rpc, metadata):
    asset_path = get_production_ota()
    set_ringer('NORMAL')
    reference = record(rpc, metadata, 'focused-reference')
    detected = tone_level(ROOT / 'focused-reference.m4a')
    print(f'Reference test tone in persisted recording: {detected} dBFS', flush=True)
    if detected is None or detected < -55:
        reference = record(rpc, metadata, 'focused-reference-retry')
        detected = tone_level(ROOT / 'focused-reference-retry.m4a')
        print(f'Reference test tone in second persisted recording: {detected} dBFS', flush=True)
    platform_ok = compare_platform_player(reference, 'focused-control')
    normal = play_from_history(rpc, metadata, reference, 'focused-production-normal', dedicated=True)
    set_ringer('VIBRATE')
    blocked = play_from_history(rpc, metadata, reference, 'focused-production-vibrate', dedicated=True)
    candidate = exercise_candidate(rpc, metadata, reference, asset_path)
    print(json.dumps(dict(reference_tone=detected, platform_ok=platform_ok, normal=normal,
                          production_vibrate=blocked, candidate_vibrate=candidate)), flush=True)
    if not platform_ok or normal['native_position'] <= 0 or blocked['native_position'] > 0 or candidate['native_position'] <= 0:
        raise RuntimeError('Native normal/vibrate comparison did not show the expected recovery')


def main():
    token = read_emulator_connection()
    credentials = (('authorization', f'Bearer {token}'),)
    with grpc.insecure_channel('127.0.0.1:18554') as channel:
        rpc = service.EmulatorControllerStub(channel)
        if os.environ.get('LVTIAN_DIAG_FOCUSED_VIBRATE') == '1':
            focused_comparison(rpc, credentials)
            return
        launch()
        set_ringer('NORMAL')
        old_recording = record(rpc, credentials, 'embedded')
        platform_old = compare_platform_player(old_recording, 'embedded-control')
        embedded_ok = play_from_history(rpc, credentials, old_recording, 'embedded', dedicated=False)
        asset_path = get_production_ota()
        set_ringer('NORMAL')
        old_normal_before = play_from_history(rpc, credentials, old_recording, 'production-normal-before-record', dedicated=True)
        set_ringer('VIBRATE')
        old_vibrate_before = play_from_history(rpc, credentials, old_recording, 'production-vibrate-before-record', dedicated=True)
        set_ringer('NORMAL')
        new_recording = record(rpc, credentials, 'production-new')
        old_normal_after = play_from_history(rpc, credentials, old_recording, 'production-normal-after-record', dedicated=True)
        set_ringer('VIBRATE')
        old_vibrate_after = play_from_history(rpc, credentials, old_recording, 'production-vibrate-after-record', dedicated=True)
        set_ringer('NORMAL')
        platform_new = compare_platform_player(new_recording, 'production-control')
        new_ok = play_from_history(rpc, credentials, new_recording, 'production-new', dedicated=True)
        candidate_vibrate = exercise_candidate(rpc, credentials, old_recording, asset_path)
        print(json.dumps(dict(embedded_ok=embedded_ok, platform_old=platform_old,
                              old_normal_before=old_normal_before, old_vibrate_before=old_vibrate_before,
                              old_normal_after=old_normal_after, old_vibrate_after=old_vibrate_after,
                              platform_new=platform_new, candidate_vibrate_after_record=candidate_vibrate,
                              production_new=new_ok)), flush=True)
        def played(result):
            return result['native_position'] > 0
        if not all((platform_old, played(old_normal_before), played(old_vibrate_before),
                    played(old_normal_after), not played(old_vibrate_after), platform_new,
                    played(new_ok), played(candidate_vibrate))):
            raise RuntimeError('Expected normal / vibrate playback observations were not reproduced')


if __name__ == '__main__':
    main()
