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
SO_ENTRY = re.compile(r"lib/([^/]+)/[^/]+\.so")
SIXTEEN_KB = 16384
ALIGNED_64BIT_ABIS = frozenset({"arm64-v8a", "x86_64"})
RUNTIME_RESOURCE = re.compile(
    r'^\s*resource 0x[0-9a-f]+ string/expo_runtime_version[ \t]*\n'
    r'[ \t]*\(\) "([^"\n]+)"[ \t]*$', re.MULTILINE,
)


def check_elf_16kb(name: str, data: bytes) -> None:
    if len(data) < 64 or data[:4] != b"\x7fELF" or data[4] != 2 or data[5] not in (1, 2):
        raise ValueError(f"{name}: invalid 64-bit ELF header for 16 KB alignment check")
    endian = "<" if data[5] == 1 else ">"
    (e_phoff,) = struct.unpack_from(endian + "Q", data, 32)
    e_phentsize, e_phnum = struct.unpack_from(endian + "HH", data, 54)
    if e_phentsize < 56 or e_phoff + e_phentsize * e_phnum > len(data):
        raise ValueError(f"{name}: invalid ELF program header table for 16 KB alignment check")
    load_aligns = []
    for idx in range(e_phnum):
        off = e_phoff + idx * e_phentsize
        p_type, _flags, _offset, _vaddr, _paddr, _filesz, _memsz, p_align = struct.unpack_from(
            endian + "IIQQQQQQ", data, off,
        )
        if p_type == 1:  # PT_LOAD
            load_aligns.append(p_align)
    if not load_aligns:
        raise ValueError(f"{name}: ELF has no PT_LOAD segments for 16 KB alignment check")
    if any(align < SIXTEEN_KB or align % SIXTEEN_KB != 0 for align in load_aligns):
        formatted = [hex(align) for align in load_aligns]
        raise ValueError(f"{name}: not 16 KB aligned (PT_LOAD p_align={formatted})")


def check_zip_16kb(raw_file, info: zipfile.ZipInfo) -> None:
    raw_file.seek(info.header_offset)
    header = raw_file.read(30)
    if len(header) != 30:
        raise ValueError(f"{info.filename}: truncated local ZIP header")
    sig, _ver, _flag, _comp, _mt, _md, _crc, _csz, _usz, fn_len, extra_len = struct.unpack(
        "<IHHHHHIIIHH", header,
    )
    if sig != 0x04034B50:
        raise ValueError(f"{info.filename}: invalid local ZIP header signature")
    # zipalign writes alignment padding into the local file header, not the central directory.
    data_offset = info.header_offset + 30 + fn_len + extra_len
    if data_offset % SIXTEEN_KB != 0:
        raise ValueError(f"{info.filename}: uncompressed .so ZIP offset 0x{data_offset:x} is not 16 KB aligned")


def check_apk(apk: Path, expected_abi: str | None = None) -> None:
    # Each DEX string starts with a ULEB128 UTF-16 length. These ASCII strings
    # fit in one length byte. Read the string table so JS or arbitrary bytes
    # that merely contain the names cannot satisfy the check.
    missing = {
        bytes([len(name)]) + name.encode("ascii") + b"\0": name
        for name in REQUIRED_NATIVE_STRINGS
    }
    longest = max(map(len, missing))
    with zipfile.ZipFile(apk) as archive, apk.open("rb") as raw_file:
        so_entries = [
            (info, match.group(1))
            for info in archive.infolist()
            if (match := SO_ENTRY.fullmatch(info.filename))
        ]
        if expected_abi:
            abis = {abi for _info, abi in so_entries}
            if abis != {expected_abi}:
                raise ValueError(f"Expected only {expected_abi} in APK, found {sorted(abis)}")
        aligned_64bit_count = 0
        for info, abi in so_entries:
            if abi not in ALIGNED_64BIT_ABIS:
                continue
            check_elf_16kb(info.filename, archive.read(info.filename))
            if info.compress_type == zipfile.ZIP_STORED:
                check_zip_16kb(raw_file, info)
            aligned_64bit_count += 1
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
                break
        if missing:
            raise ValueError(
                "Android recording patch missing from APK DEX: "
                + ", ".join(missing.values())
                + ". Check Android expo.autolinking.buildFromSource and package postinstall."
            )
        if aligned_64bit_count:
            print(f"{apk}: verified {aligned_64bit_count} 64-bit native libraries are 16 KB aligned.")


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
