import hashlib
import os
import re
import shlex
import sys
import tempfile
import zipfile
from pathlib import Path

from shared_recordings import PACKAGE, PRIVATE, files, history, launch, play, run, shell


def cert_digest(apksigner, apk):
    output = run(str(apksigner), 'verify', '--print-certs', str(apk), timeout=90)
    return re.findall(r'Signer #\d+ certificate SHA-256 digest: ([a-f0-9]+)', output)


def install_emulator_libraries(apk, folder):
    # The x86_64/ARM translation layer used in CI does not extract this ARM64 APK for SoLoader.
    # Copy the original signed APK's native library bytes into the emulator's extraction path.
    package_path = shell(f'pm path {PACKAGE}').removeprefix('package:')
    assert package_path.endswith('/base.apk'), package_path
    destination = str(Path(package_path).parent / 'lib/arm64')
    with zipfile.ZipFile(apk) as archive:
        for entry in archive.namelist():
            if entry.startswith('lib/arm64-v8a/') and entry.endswith('.so'):
                (folder / Path(entry).name).write_bytes(archive.read(entry))
    assert (folder / 'libreactnative.so').is_file()
    shell(f'mkdir -p {shlex.quote(destination)} && chmod 755 {shlex.quote(destination)}')
    run('adb', 'push', str(folder) + '/.', destination + '/', timeout=90)
    shell(f'chmod 644 {shlex.quote(destination)}/*.so && restorecon -RF {shlex.quote(destination)}')


def main(previous, new, work):
    build_tools = Path(os.environ['ANDROID_HOME']) / 'build-tools'
    apksigner = next(build_tools.glob('*/apksigner'))
    aapt2 = apksigner.with_name('aapt2')
    previous_digest = cert_digest(apksigner, previous)
    assert previous_digest and cert_digest(apksigner, new) == previous_digest
    print(f'SIGNING_CERT_MATCH {previous_digest[0]}', flush=True)

    for apk, version, code in ((previous, '0.3.9', 27), (new, '0.4.0', 28)):
        package_info = run(str(aapt2), 'dump', 'badging', str(apk))
        assert f"package: name='{PACKAGE}' versionCode='{code}' versionName='{version}'" in package_info
    print(run('python3', '.github/scripts/check-recording-apk.py', str(new), '--aapt2', str(aapt2),
              '--runtime-version', '0.4.0'), flush=True)

    assert 'arm64-v8a' in shell('getprop ro.product.cpu.abilist')
    print(run('adb', 'install', '-g', '--abi', 'arm64-v8a', str(previous), timeout=90), flush=True)
    recording_title = 'Saved before the signed upgrade'
    fixture = work / f'{recording_title}.m4a'
    run('ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=523.25:duration=10', '-c:a', 'aac', str(fixture))
    recording_dir = f'{PRIVATE}/1733020000000-0123456789abcdef'
    old_recording = f'{recording_dir}/{fixture.name}'
    app_data = f'/data/user/0/{PACKAGE}'
    old_owner = shell(f'stat -c %u:%g {app_data}')
    assert re.fullmatch(r'\d+:\d+', old_owner)
    shell(f'mkdir -p {shlex.quote(recording_dir)}')
    run('adb', 'push', str(fixture), old_recording)
    shell(f'chown -R {old_owner} {app_data}/files && restorecon -RF {app_data}/files')
    assert files(PRIVATE) == [old_recording]

    print(run('adb', 'install', '-r', '--abi', 'arm64-v8a', str(new), timeout=90), flush=True)
    assert 'versionCode=28 ' in shell(f'dumpsys package {PACKAGE}')
    assert shell(f'stat -c %u:%g {app_data}') == old_owner
    assert files(PRIVATE) == [old_recording]
    expected = hashlib.sha256(fixture.read_bytes()).hexdigest()
    assert shell(f'sha256sum {shlex.quote(old_recording)}').split()[0] == expected
    print(f'SIGNED_UPGRADE_RETAINED_RECORDING {expected}', flush=True)

    libs = work / 'native-libraries'
    libs.mkdir()
    install_emulator_libraries(new, libs)
    launch()
    history()
    play(recording_title)
    print('SIGNED_UPGRADE_PLAYED_PREVIOUS_RECORDING', flush=True)


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='lvtian-signed-upgrade-') as directory:
        main(Path(sys.argv[1]), Path(sys.argv[2]), Path(directory))
