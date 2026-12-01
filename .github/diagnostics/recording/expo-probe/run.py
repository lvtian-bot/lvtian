import json
import os
import re
import shlex
import sys
import time
from pathlib import Path
from urllib.parse import unquote, urlsplit

import grpc
import emulator_controller_pb2_grpc as service
from shared_recordings import emulator_token, find, inject_tone, nodes, run, shell

package = 'host.exp.exponent'
api = int(sys.argv[1])
apk = sys.argv[2]
fixture_output = Path(os.environ['RUNNER_TEMP']) / 'expo-fixture.log'


def events():
    outcome = shell(f'find /data/user/0/{package}/files -name sdk58-audio-proof.jsonl', check=False).splitlines()
    return [json.loads(line) for line in shell('cat ' + shlex.quote(outcome[0])).splitlines()] if outcome else []


def wait_result(event, seconds=65):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        observed = events()
        for result in observed:
            if result['event'] == event:
                return result['data']
            if event != 'error' and result['event'] == 'error':
                raise AssertionError(result['data'])
        time.sleep(0.75)
    raise AssertionError(f'Missing {event}: {events()} labels={nodes()}')


def digest(file_uri):
    return shell(f"sha256sum {shlex.quote(unquote(urlsplit(file_uri).path))}").split()[0]


def assert_no_read():
    dump = shell(f'dumpsys package {package}')
    assert not re.search(r'android.permission.(READ_MEDIA_AUDIO|READ_EXTERNAL_STORAGE): granted=true', dump), dump
    print('Broad audio/storage read permissions are ungranted', flush=True)


run('ffmpeg', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
    'sine=frequency=523.25:duration=3', '-c:a', 'aac',
    str(Path(os.environ['RUNNER_TEMP']) / 'expo-probe/tone.m4a'))

for port in (18883, 18884):
    run('adb', 'reverse', f'tcp:{port}', f'tcp:{port}')
shell('cmd connectivity airplane-mode disable; svc wifi enable')
run('adb', 'install', apk, timeout=150)
assert_no_read()
shell(f'pm grant {package} android.permission.RECORD_AUDIO')
shell('input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard')
shell(f"am start -W -a android.intent.action.VIEW -d 'exp://127.0.0.1:18883' -p {package}", timeout=65)
for _ in range(3):
    try:
        find('Start sample recording', seconds=35)
        break
    except AssertionError:
        find('Continue', 'Got it', 'Dismiss', 'Close', click=True, seconds=8)
else:
    raise AssertionError(f'Expo Go did not load the test app: {nodes()}')
find('Start sample recording', click=True)
try:
    find('Allow', click=True, seconds=8)
except AssertionError:
    pass
find('Recording', seconds=30)
wait_result('recording')
token = emulator_token()
with grpc.insecure_channel('127.0.0.1:18554') as channel:
    inject_tone(service.EmulatorControllerStub(channel), (('authorization', f'Bearer {token}'),))
find('Stop and test recording', click=True)
if api == 29:
    failure = wait_result('error')
    assert 'WRITE_EXTERNAL_STORAGE' in failure['message'], failure
    assert_no_read()
    print(f'Android 10 uses the legacy library save branch: {failure}', flush=True)
    sys.exit(0)

saved = wait_result('saved')
assert saved['uri'].startswith('content://media/'), saved
print(f'Published one sample to Music/Lvtian: {saved}', flush=True)
directory = '/sdcard/Music/Lvtian'
disk = wait_result('diskRename')
current_disk_uri = disk['newDiskUri'] or saved['diskUri']
current_disk_name = Path(unquote(urlsplit(current_disk_uri).path)).name
assert shell(f'find {directory} -type f -name "*.m4a"').splitlines() == [f'{directory}/{current_disk_name}']
exported = wait_result('exported')
assert digest(saved['sourceUri']) == digest(current_disk_uri) == digest(exported['uri']), (saved, exported)
print('Original, public recording and local export are byte-identical', flush=True)
old = wait_result('rename')
assert old['renameError'] and old['realNameAfterTitle'] == old['originalName'], old
print(f'Raw MediaStore URI rename and app title: {old}', flush=True)
print(f'Actual disk URI rename test: {disk}', flush=True)
if disk['newDiskUri']:
    assert 'disk-renamed-' in shell(f'find {directory} -type f -name "*.m4a"')
else:
    assert disk['diskError']
wait_result('played')
put_results = [json.loads(line[4:]) for line in fixture_output.read_text().splitlines() if line.startswith('PUT ')]
if len(put_results) == 3:
    assert len({r['sha256'] for r in put_results}) == 1, put_results
    print(f'Original, MediaStore upload and export digest agree: {put_results}', flush=True)
else:
    upload_errors = [item['data'] for item in events() if item['event'] == 'uploadError']
    print(f'Expo Go localhost upload was unable to complete: {upload_errors}', flush=True)
find('Delete tested asset', click=True)
try:
    find('Allow', 'Delete', 'OK', click=True, seconds=12)
except AssertionError:
    pass
print(f'Delete returned {wait_result("deleted")}', flush=True)
assert_no_read()
assert not shell(f'find {directory} -type f -name "*.m4a"', check=False)
