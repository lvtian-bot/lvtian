import runpy
import struct
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path


SCRIPT = Path(__file__).with_name("check-recording-apk.py")
RESULT_FIELDS = ("recordingUri", "lastRecordingResult", "wasInterrupted")
NATIVE_ACTIONS = (
    "registerAudioRecordingCallback",
    "isClientSilenced",
    "expo.modules.audio.action.STOP_RECORDING",
)


def dex_fixture(strings: tuple[str, ...]) -> bytes:
    header = bytearray(0x70)
    header[:8] = b"dex\n035\0"
    struct.pack_into("<II", header, 0x38, len(strings), len(header))
    string_ids = bytearray()
    string_data = bytearray()
    data_start = len(header) + 4 * len(strings)
    for string in strings:
        string_ids += struct.pack("<I", data_start + len(string_data))
        string_data += bytes([len(string)]) + string.encode("ascii") + b"\0"
    return bytes(header + string_ids + string_data)


class RecordingApkTest(unittest.TestCase):
    def verify(self, entries: dict[str, bytes], *args: str) -> subprocess.CompletedProcess[str]:
        with tempfile.TemporaryDirectory() as directory:
            apk = Path(directory) / "Lvtian.apk"
            with zipfile.ZipFile(apk, "w", zipfile.ZIP_DEFLATED) as archive:
                for name, data in entries.items():
                    archive.writestr(name, data)
            return subprocess.run(
                [sys.executable, str(SCRIPT), str(apk), *args],
                check=False,
                capture_output=True,
                text=True,
            )

    def test_accepts_native_contract_across_multiple_dex_files(self):
        result = self.verify({
            "classes.dex": dex_fixture(RESULT_FIELDS),
            "classes2.dex": dex_fixture(NATIVE_ACTIONS),
        })
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_requires_exactly_the_target_abi(self):
        device, emulator = "arm64-v8a", "x86_64"
        for expected in (device, emulator):
            for abis in ((), (device,), (emulator,), (device, emulator)):
                with self.subTest(expected=expected, abis=abis):
                    entries = {"classes.dex": dex_fixture(RESULT_FIELDS + NATIVE_ACTIONS)}
                    entries.update({f"lib/{abi}/libreactnative.so": b"" for abi in abis})
                    result = self.verify(entries, "--expected-abi", expected)
                    if abis == (expected,):
                        self.assertEqual(result.returncode, 0, result.stderr)
                    else:
                        self.assertEqual(result.returncode, 1)
                        self.assertIn(f"Expected only {expected}", result.stderr)

    def test_rejects_unpatched_native_recorder_even_with_js_result_fields(self):
        result = self.verify({
            "classes.dex": dex_fixture(("The media server has crashed", NATIVE_ACTIONS[-1])),
            "assets/index.android.bundle": b"\0".join(s.encode("ascii") for s in RESULT_FIELDS),
        })
        self.assertEqual(result.returncode, 1)
        self.assertIn("recordingUri, lastRecordingResult, wasInterrupted", result.stderr)

    def test_requires_interruption_callback_in_native_code(self):
        result = self.verify({"classes.dex": dex_fixture(RESULT_FIELDS + ("isClientSilenced", NATIVE_ACTIONS[-1]))})
        self.assertEqual(result.returncode, 1)
        self.assertIn("registerAudioRecordingCallback", result.stderr)

    def test_compares_the_named_default_runtime_resource(self):
        check_runtime = runpy.run_path(str(SCRIPT))["check_runtime"]
        resources = (
            '    resource 0x7f1300ba string/unrelated\n'
            '      () "1.2.4"\n'
            '    resource 0x7f1300bb string/expo_runtime_version\n'
            '      () "1.2.3"\n'
        )
        check_runtime(resources, "1.2.3")
        with self.assertRaisesRegex(ValueError, "differs from expected"):
            check_runtime(resources, "1.2.4")


if __name__ == "__main__":
    unittest.main()
