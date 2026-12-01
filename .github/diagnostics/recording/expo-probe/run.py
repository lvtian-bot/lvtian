import json
import os
import re
import sys
import time
from pathlib import Path

import grpc
import emulator_controller_pb2_grpc as service
from shared_recordings import emulator_token, find, inject_tone, nodes, run, shell

package = 'host.exp.exponent'
api = int(sys.argv[1])
apk = sys.argv[2]
fixture_output = Path(os.environ['RUNNER_TEMP']) / 'expo-fixture.log'


def results(event):
    return [json.loads(line[6:])['data'] for line in fixture_output.read_text().splitlines()
            if line.startswith('PROBE ') and json.loads(line[6:])['event'] == event]


def wait_result(event, seconds=65):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if result := results(event):
            return result[-1]
        if event != 'error' and (errors := results('error')):
            raise AssertionError(errors[-1])
        time.sleep(0.75)
    raise AssertionError(f'Missing {event}: {fixture_output.read_text()}')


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
directory = '/sdcard/Music/Lvtian'
assert shell(f'find {directory} -type f -name "*.m4a"').splitlines() == [f"{directory}/{saved['filename']}"]
old = wait_result('rename')
assert old['renameError'] and old['realNameAfterTitle'] == old['originalName'], old
print(f'Raw MediaStore URI rename and app title: {old}', flush=True)
disk = wait_result('diskRename')
print(f'Actual disk URI rename test: {disk}', flush=True)
if disk['newDiskUri']:
    assert 'disk-renamed-' in shell(f'find {directory} -type f -name "*.m4a"')
else:
    assert disk['diskError']
wait_result('played')
put_results = [json.loads(line[4:]) for line in fixture_output.read_text().splitlines() if line.startswith('PUT ')]
assert len(put_results) == 3 and len({r['sha256'] for r in put_results}) == 1, put_results
print(f'Original, MediaStore upload and export digest agree: {put_results}', flush=True)
find('Delete tested asset', click=True)
try:
    find('Allow', 'Delete', 'OK', click=True, seconds=12)
except AssertionError:
    pass
print(f'Delete returned {wait_result("deleted")}', flush=True)
assert_no_read()
assert not shell(f'find {directory} -type f -name "*.m4a"', check=False)
