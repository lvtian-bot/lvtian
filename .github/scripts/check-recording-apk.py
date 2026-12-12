import argparse
import re
import struct
import subprocess
import sys
import zipfile
from pathlib import Path


REQUIRED_NATIVE_STRINGS = (
    "recordingUri",
    "lastRecordingResult",
    "wasInterrupted",
    "registerAudioRecordingCallback",
    "isClientSilenced",
    "expo.modules.audio.action.STOP_RECORDING",
)
DEX_ENTRY = re.compile(r"classes(?:[0-9]+)?\.dex")
RUNTIME_RESOURCE = re.compile(
    r'^\s*resource 0x[0-9a-f]+ string/expo_runtime_version[ \t]*\n'
    r'[ \t]*\(\) "([^"\n]+)"[ \t]*$', re.MULTILINE,
)


def check_apk(apk: Path, expected_abi: str | None = None) -> None:
    # Each DEX string starts with a ULEB128 UTF-16 length. These ASCII strings
    # fit in one length byte. Read the string table so JS or arbitrary bytes
    # that merely contain the names cannot satisfy the check.
    missing = {
        bytes([len(name)]) + name.encode("ascii") + b"\0": name
        for name in REQUIRED_NATIVE_STRINGS
    }
    longest = max(map(len, missing))
    with zipfile.ZipFile(apk) as archive:
        if expected_abi:
            abis = {
                name.split("/")[1] for name in archive.namelist()
                if re.fullmatch(r"lib/[^/]+/[^/]+\.so", name)
            }
            if abis != {expected_abi}:
                raise ValueError(f"Expected only {expected_abi} in APK, found {sorted(abis)}")
        dex_entries = [name for name in archive.namelist() if DEX_ENTRY.fullmatch(name)]
        if not dex_entries:
            raise ValueError("APK contains no application DEX files")
        for name in dex_entries:
            dex = archive.read(name)
            if len(dex) < 0x70 or not dex.startswith(b"dex\n"):
                raise ValueError(f"Invalid DEX header in {name}")
            count, start = struct.unpack_from("<II", dex, 0x38)
            end = start + count * 4
            if count and (start < 0x70 or end > len(dex)):
                raise ValueError(f"Invalid DEX string table in {name}")
            for (offset,) in struct.iter_unpack("<I", dex[start:end]):
                terminator = dex.find(b"\0", offset, offset + longest)
                if terminator >= 0:
                    missing.pop(dex[offset : terminator + 1], None)
            if not missing:
                return
    raise ValueError(
        "Android recording patch missing from APK DEX: "
        + ", ".join(missing.values())
        + ". Check Android expo.autolinking.buildFromSource and package postinstall."
    )


def check_runtime(resources: str, expected: str) -> None:
    match = RUNTIME_RESOURCE.search(resources)
    if not match:
        raise ValueError("APK is missing the default expo_runtime_version string resource")
    if match[1] != expected:
        raise ValueError(f"APK runtime {match[1]!r} differs from expected {expected!r}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Verify the compiled Android audio recording patch.")
    parser.add_argument("apk", type=Path)
    parser.add_argument("--expected-abi", choices=("arm64-v8a", "x86_64"))
    parser.add_argument("--aapt2", type=Path)
    parser.add_argument("--runtime-version")
    args = parser.parse_args()
    if (args.aapt2 is None) != (args.runtime_version is None):
        parser.error("--aapt2 and --runtime-version must be used together")
    try:
        check_apk(args.apk, args.expected_abi)
        if args.aapt2 is not None:
            resources = subprocess.check_output(
                [args.aapt2, "dump", "resources", args.apk], text=True,
            )
            check_runtime(resources, args.runtime_version)
            print(f"{args.apk}: verified runtime {args.runtime_version}.")
    except (OSError, ValueError, subprocess.CalledProcessError, zipfile.BadZipFile) as error:
        sys.exit(f"{args.apk}: {error}")
    print(f"{args.apk}: verified native recording stop and interruption fields.")
