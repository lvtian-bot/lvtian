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


def elf64_fixture(align: int = 0x4000) -> bytes:
    header = bytearray(64)
    header[0:4] = b"\x7fELF"
    header[4] = 2  # ELFCLASS64
    header[5] = 1  # ELFDATA2LSB
    header[6] = 1  # EV_CURRENT
    struct.pack_into("<HHI", header, 16, 3, 183, 1)
    struct.pack_into("<Q", header, 32, 64)
    struct.pack_into("<HHH", header, 52, 64, 56, 1)
    phdr = struct.pack("<IIQQQQQQ", 1, 5, 0, 0, 0, 120, 120, align)
    return bytes(header + phdr)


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
                    entries.update({f"lib/{abi}/libreactnative.so": elf64_fixture(0x4000) for abi in abis})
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

    def test_rejects_4kb_elf_alignment_for_64bit_libraries(self):
        for abi in ("arm64-v8a", "x86_64"):
            with self.subTest(abi=abi):
                result = self.verify({
                    "classes.dex": dex_fixture(RESULT_FIELDS + NATIVE_ACTIONS),
                    f"lib/{abi}/libfs2.so": elf64_fixture(0x1000),
                })
                self.assertEqual(result.returncode, 1)
                self.assertIn(f"lib/{abi}/libfs2.so", result.stderr)
                self.assertIn("16 KB", result.stderr)

    def test_rejects_unaligned_stored_so_zip_offset(self):
        with tempfile.TemporaryDirectory() as directory:
            apk = Path(directory) / "Lvtian.apk"
            with zipfile.ZipFile(apk, "w", zipfile.ZIP_DEFLATED) as archive:
                archive.writestr("classes.dex", dex_fixture(RESULT_FIELDS + NATIVE_ACTIONS))
                archive.writestr("lib/arm64-v8a/libnative.so", elf64_fixture(0x4000), compress_type=zipfile.ZIP_STORED)
            result = subprocess.run(
                [sys.executable, str(SCRIPT), str(apk)],
                check=False,
                capture_output=True,
                text=True,
            )
            self.assertEqual(result.returncode, 1)
            self.assertIn("lib/arm64-v8a/libnative.so", result.stderr)
            self.assertIn("16 KB", result.stderr)

    def test_accepts_16kb_aligned_stored_so_zip_offset(self):
        with tempfile.TemporaryDirectory() as directory:
            apk = Path(directory) / "Lvtian.apk"
            so_name = "lib/arm64-v8a/libnative.so"
            pad_name = "assets/pad"
            with zipfile.ZipFile(apk, "w", zipfile.ZIP_DEFLATED) as archive:
                archive.writestr("classes.dex", dex_fixture(RESULT_FIELDS + NATIVE_ACTIONS))
                archive.fp.flush()
                pos = archive.fp.tell()
                pad_entry_overhead = 30 + len(pad_name)
                so_entry_header = 30 + len(so_name)
                pad_len = (16384 - (pos + pad_entry_overhead + so_entry_header) % 16384) % 16384
                archive.writestr(pad_name, b"\0" * pad_len, compress_type=zipfile.ZIP_STORED)
                archive.writestr(so_name, elf64_fixture(0x4000), compress_type=zipfile.ZIP_STORED)
            result = subprocess.run(
                [sys.executable, str(SCRIPT), str(apk), "--expected-abi", "arm64-v8a"],
                check=False,
                capture_output=True,
                text=True,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("verified 1 64-bit native libraries are 16 KB aligned", result.stdout)


if __name__ == "__main__":
    unittest.main()
