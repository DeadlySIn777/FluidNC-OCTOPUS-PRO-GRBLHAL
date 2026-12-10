#!/usr/bin/env python3
"""Build a private, uncommissioned MR1 candidate twice from one committed snapshot.

Linux x86-64 and Python 3.12+ are required for this recorded toolchain. Install
PlatformIO 6.1.19 in an isolated environment first. --core-dir points to its
package download cache; every required archive is verified against the exact
SHA-256 below before extraction. This script never downloads, connects to a
controller, uploads, flashes, changes acceptance, or writes into the checkout.

Example:
  python tools/build-mr1-release.py --pio /path/to/venv/bin/pio \
    --core-dir /path/to/platformio --output /path/to/new-candidate-directory

The two builds have separate source, package and output directories. Matching
raw images establish repeatability on this host, not physical qualification or
independent-host/hermetic reproduction. Keep component notices with any private
machine package. The repository's public linked-binary distribution restriction
is unchanged.
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import platform
import re
import shutil
import struct
import subprocess
import sys
import tarfile
from datetime import datetime, timezone


ENVIRONMENT = "btt_octopus_pro_f429_mr1"
SOURCE_SUBDIR = "grblHAL-STM32F4"
PLATFORMIO_VERSION = "6.1.19"
HISTORICAL = {
    "bytes": 221304,
    "sha256": "f4ab32bd2cb7d0985a07915cf1c4349a3a7fd8546c765265b23eb98b904e5e9d",
    "status": "historical-reference-only; original image unavailable",
}

# SHA-256 and sizes are from the official PlatformIO registry package records.
# Archive hashes identify the complete package, including compiler runtime libs.
PACKAGES = (
    dict(name="ststm32", version="20.1.0", kind="platform", id=8020,
         bytes=16381597,
         sha256="58f7990dd2a96c0f32ba20cea09356161c69818c811be7f836d32cd0916cfad3"),
    dict(name="toolchain-gccarmnoneeabi", version="1.70201.0", kind="tool", id=8207,
         bytes=113824363,
         sha256="26977183521a65bc2be43a81a6dabda0337430e104841078b20efba3fd0fddef"),
    dict(name="framework-stm32cubef4", version="1.26.2", kind="tool", id=11500,
         bytes=12597057,
         sha256="2ac42c2d9b6c76d507dee0aa976f69da977f5f68a6d8c8e916cbe8d288b25fb9"),
    dict(name="tool-ldscripts-ststm32", version="0.3.0", kind="tool", id=8167,
         bytes=148246,
         sha256="db8b044a8bcbdd9c5d4fdc4983bfe0f6dd4cb17a1079aa4241bfe08edc6dd2e0"),
    dict(name="tool-scons", version="4.40801.0", kind="tool", id=8192,
         bytes=483365,
         sha256="289b1abf389b730ab5a1018ed9fc84e22d301e0d16c64548eb9db5bf8ba59d06"),
)


def require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def canonical_json(value: object) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"),
                      ensure_ascii=True).encode("utf-8")


def write_json(path: Path, value: object) -> None:
    path.write_text(json.dumps(value, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def capture(command: list[str], *, cwd: Path | None = None,
            env: dict[str, str] | None = None, timeout: int = 60) -> str:
    result = subprocess.run(command, cwd=cwd, env=env, check=True, timeout=timeout,
                            text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    return result.stdout


def logged(command: list[str], log: Path, *, cwd: Path,
           env: dict[str, str], timeout: int = 600) -> dict[str, object]:
    print(f"Running {log.name}", flush=True)
    with log.open("w", encoding="utf-8") as stream:
        result = subprocess.run(command, cwd=cwd, env=env, timeout=timeout,
                                text=True, stdout=stream, stderr=subprocess.STDOUT)
    require(result.returncode == 0, f"Command failed ({result.returncode}); inspect {log}")
    return {"log": log.name, "exitCode": result.returncode,
            "logSha256": file_sha256(log)}


def pinned_configuration(original: str) -> str:
    # Only package resolution and a diagnostic linker-map output are changed.
    # Original tracked configuration remains intact for the source validators.
    old = "platform = ststm32\nplatform_packages = framework-stm32cubef4 @ ~1.26.2"
    require(original.count(old) == 1, "Unexpected inherited PlatformIO package configuration")
    package_lines = "\n".join(
        f"  platformio/{p['name']} @ {p['version']}" for p in PACKAGES if p["kind"] == "tool")
    result = original.replace(old,
                              "platform = platformio/ststm32 @ 20.1.0\nplatform_packages =\n"
                              + package_lines)
    include = "  -include Inc/mr1_octopus_config.h"
    require(result.count(include) == 1, "Unexpected production configuration include")
    return result.replace(include, include +
                          f"\n  -Wl,-Map,.pio/build/{ENVIRONMENT}/firmware.map")


def verified_archives(core: Path) -> dict[str, Path]:
    download_dir = core / ".cache" / "downloads"
    require(download_dir.is_dir(), f"No package download cache at {download_dir}")
    candidates = [p for p in download_dir.iterdir() if p.is_file()]
    result = {}
    for package in PACKAGES:
        matches = [p for p in candidates if p.stat().st_size == package["bytes"]
                   and file_sha256(p) == package["sha256"]]
        require(bool(matches), f"Missing verified archive: {package['name']}@{package['version']}; "
                "populate the exact package cache using PlatformIO before building")
        result[package["name"]] = matches[0]
    return result


def install_verified_packages(archives: dict[str, Path], core: Path) -> None:
    for package in PACKAGES:
        folder = "platforms" if package["kind"] == "platform" else "packages"
        destination = core / folder / package["name"]
        destination.mkdir(parents=True)
        with tarfile.open(archives[package["name"]], "r:gz") as archive:
            archive.extractall(destination, filter="data")
        manifest_name = "platform.json" if package["kind"] == "platform" else "package.json"
        metadata = json.loads((destination / manifest_name).read_text(encoding="utf-8"))
        require(metadata["name"] == package["name"] and metadata["version"] == package["version"],
                "Verified archive has unexpected package metadata")
        # PlatformIO's package manager registration; this is not firmware source.
        write_json(destination / ".piopm", {
            "type": package["kind"], "name": package["name"], "version": package["version"],
            "spec": {"owner": "platformio", "id": package["id"], "name": package["name"],
                     "requirements": None, "uri": None},
        })


def binary_facts(project: Path, core: Path, report_dir: Path) -> dict[str, object]:
    build = project / ".pio" / "build" / ENVIRONMENT
    image_path, elf_path = build / "firmware.bin", build / "firmware.elf"
    image = image_path.read_bytes()
    origin = 0x08008000
    require(8 <= len(image) <= 0xF8000, "Image does not fit the bootloader-reserved flash region")
    stack, reset = struct.unpack_from("<II", image)
    require(stack == 0x20030000, "Unexpected initial stack pointer")
    require(reset & 1 == 1 and origin <= (reset & ~1) < origin + len(image),
            "Reset vector is not Thumb code inside this application image")
    for marker in (b"[STEP TEST]", b"step pulse test", b"enter DFU bootloader",
                   b"$ODOMETERS", b"MR1 SERVO AXIS LAB"):
        require(marker not in image, f"Unexpected nonproduction marker: {marker!r}")
    for marker in (b"|MR1F:1,", b"[MR1F:1,", b"MR1 raw alarm diagnostics",
                   b"BTT Octopus Pro v1.1 F429 - Langmuir MR-1"):
        require(marker in image, f"Required current-candidate identity is missing: {marker!r}")
    require(image[-8:-5] != b"UFD", "Expected a raw image, not a DFU-suffixed image")
    prefix = core / "packages" / "toolchain-gccarmnoneeabi" / "bin" / "arm-none-eabi-"
    sections_text = capture([str(prefix) + "objdump", "-h", str(elf_path)])
    sections = []
    for line in sections_text.splitlines():
        match = re.match(r"\s*\d+\s+(\S+)\s+([0-9a-f]+)\s+([0-9a-f]+)\s+([0-9a-f]+)\s", line)
        if match:
            name, size, vma, lma = match.groups()
            sections.append({"name": name, "bytes": int(size, 16),
                             "vma": f"0x{int(vma, 16):08X}", "lma": f"0x{int(lma, 16):08X}"})
    vector = next((s for s in sections if s["name"] == ".isr_vector"), None)
    require(vector is not None and vector["vma"] == "0x08008000"
            and vector["lma"] == "0x08008000", "ELF vector section has wrong application origin")
    roundtrip = report_dir / "elf-roundtrip.bin"
    capture([str(prefix) + "objcopy", "-O", "binary", str(elf_path), str(roundtrip)])
    require(roundtrip.read_bytes() == image, "Raw image does not match its ELF loadable image")
    roundtrip.unlink()
    (report_dir / "elf-sections.txt").write_text(sections_text, encoding="utf-8")
    (report_dir / "elf-symbols.txt").write_text(
        capture([str(prefix) + "nm", "-n", "-S", str(elf_path)]), encoding="utf-8")
    attributes = capture([str(prefix) + "readelf", "-A", str(elf_path)])
    require('Tag_CPU_name: "7E-M"' in attributes or "Tag_CPU_arch: v7E-M" in attributes,
            "ELF does not identify the Cortex-M4 instruction architecture")
    (report_dir / "elf-attributes.txt").write_text(attributes, encoding="utf-8")
    return {"bytes": len(image), "sha256": sha256(image),
            "initialStackPointer": f"0x{stack:08X}", "resetVector": f"0x{reset:08X}",
            "applicationOrigin": "0x08008000", "bootloaderBytesReserved": 32768,
            "sections": sections, "elfSha256": file_sha256(elf_path),
            "mapSha256": file_sha256(build / "firmware.map"),
            "rawImageMatchesElf": True, "currentAlarmProtocolMarkersPresent": True}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--pio", required=True, type=Path)
    parser.add_argument("--core-dir", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--cc", default="gcc", help="Host C compiler for actual-module alarm tests")
    parser.add_argument("--jobs", default=2, type=int)
    args = parser.parse_args()
    require(sys.version_info >= (3, 12), "Python 3.12 or later is required")
    require(platform.system() == "Linux" and platform.machine() in {"x86_64", "amd64"},
            "This toolchain lock is for Linux x86-64 only")
    require(1 <= args.jobs <= 8, "Build jobs must be between 1 and 8")
    repo, output = args.repo.resolve(), args.output.resolve()
    require(not output.exists(), "Output must be a new directory; existing artifacts are never overwritten")
    require(not output.is_relative_to(repo), "Output must be outside the source checkout")
    pio = args.pio.resolve()
    require(pio.is_file() and os.access(pio, os.X_OK), "--pio must name an installed executable")
    version = capture([str(pio), "--version"]).strip()
    require(version == f"PlatformIO Core, version {PLATFORMIO_VERSION}", "Wrong PlatformIO Core version")
    # Source is one immutable Git snapshot. Refuse uncommitted firmware changes.
    capture(["git", "diff", "--exit-code", "HEAD", "--", SOURCE_SUBDIR], cwd=repo)
    commit = capture(["git", "rev-parse", "HEAD"], cwd=repo).strip()
    tree = capture(["git", "rev-parse", f"{commit}:{SOURCE_SUBDIR}"], cwd=repo).strip()
    archive_bytes = subprocess.check_output(
        ["git", "archive", "--format=tar", commit, SOURCE_SUBDIR], cwd=repo, timeout=60)
    files = []
    with tarfile.open(fileobj=io.BytesIO(archive_bytes)) as archive:
        for member in archive.getmembers():
            if member.isfile():
                data = archive.extractfile(member).read()
                files.append({"path": member.name, "bytes": len(data), "sha256": sha256(data)})
            else:
                require(member.isdir(), "Firmware snapshot must not contain symlinks or special files")
    files.sort(key=lambda entry: entry["path"])
    archives = verified_archives(args.core_dir.resolve())
    output.mkdir(parents=True)
    write_json(output / "source-inputs.json", files)
    (output / "source-snapshot.tar").write_bytes(archive_bytes)
    report = {
        "schemaVersion": 1, "status": "building-uncommissioned-candidate",
        "distributionScope": "private engineering machine build; public binary distribution withheld",
        "createdAt": datetime.now(timezone.utc).isoformat(), "environment": ENVIRONMENT,
        "source": {"commit": commit, "firmwareTree": tree, "snapshotSha256": sha256(archive_bytes),
                   "files": len(files), "fileManifestSha256": sha256(canonical_json(files))},
        "builder": {"path": "tools/build-mr1-release.py", "sha256": file_sha256(Path(__file__))},
        "toolchain": {"platformioCore": PLATFORMIO_VERSION, "packages": list(PACKAGES)},
        "host": {"system": platform.system(), "machine": platform.machine(),
                 "pythonVersion": platform.python_version()},
        "historicalReference": HISTORICAL,
        "acceptance": {"flashed": False, "physicalTestsPassed": False,
                       "commissioned": False, "deployedAcceptanceChanged": False},
        "validation": [], "builds": [],
    }
    # Remove inherited build-option overrides. Never inherit an upload target.
    base_env = {k: v for k, v in os.environ.items() if not k.startswith("PLATFORMIO_")
                and k not in {"CC", "CXX", "CFLAGS", "CPPFLAGS", "LDFLAGS", "SCONSFLAGS"}}
    base_env.update(PYTHONHASHSEED="0", LC_ALL="C", TZ="UTC",
                    PLATFORMIO_SETTING_ENABLE_TELEMETRY="no",
                    PLATFORMIO_SETTING_CHECK_PLATFORMIO_INTERVAL="0",
                    PLATFORMIO_SETTING_CHECK_PRUNE_SYSTEM_THRESHOLD="0")
    for label in ("build-a", "build-b"):
        build_root = output / label
        build_root.mkdir()
        core = build_root / "platformio"
        print(f"Preparing fresh verified packages for {label}", flush=True)
        install_verified_packages(archives, core)
        with tarfile.open(fileobj=io.BytesIO(archive_bytes)) as archive:
            archive.extractall(build_root, filter="data")
        project = build_root / SOURCE_SUBDIR
        config = pinned_configuration((project / "platformio.ini").read_text(encoding="utf-8"))
        (project / "release-platformio.ini").write_text(config, encoding="utf-8")
        environment = {**base_env, "PLATFORMIO_CORE_DIR": str(core)}
        if label == "build-a":
            for name, arguments in (
                ("source-export", ["tools/verify_source_export.py"]),
                ("profile-before", ["tools/validate_mr1_profile.py"]),
                ("macros", ["tools/validate_mr1_macros.py"]),
                ("workflows", ["tools/test_mr1_workflows.py"]),
                ("alarm-native", ["tools/test_mr1_alarm.py", "--cc", args.cc]),
            ):
                result = logged([sys.executable, *arguments], output / f"{name}.txt",
                                cwd=project, env=environment, timeout=60)
                report["validation"].append({"name": name, **result})
        result = logged([str(pio), "run", "-e", ENVIRONMENT, "-c", "release-platformio.ini",
                         "-j", str(args.jobs), "-v"], build_root / "build.txt",
                        cwd=project, env=environment, timeout=900)
        binary = binary_facts(project, core, build_root)
        post = logged([sys.executable, "tools/validate_mr1_profile.py"],
                      build_root / "profile-after.txt", cwd=project, env=environment, timeout=60)
        report["builds"].append({"label": label, "configurationSha256": sha256(config.encode()),
                                "binary": binary, "compile": result, "profileAfter": post})
        write_json(output / "build-result.json", report)
        print(f"{label}: {binary['bytes']} bytes, SHA-256 {binary['sha256']}", flush=True)
    first, second = (build["binary"] for build in report["builds"])
    require(first["sha256"] == second["sha256"] and first["bytes"] == second["bytes"],
            "Independent clean raw images differ; candidate is not repeatable")
    for name in ("firmware.bin", "firmware.elf", "firmware.map"):
        shutil.copyfile(output / "build-a" / SOURCE_SUBDIR / ".pio" / "build" / ENVIRONMENT / name,
                        output / name)
    report.update(status="uncommissioned-candidate", binary=first,
                  repeatability={"cleanBuilds": 2, "separateSourcesAndPackages": True,
                                 "rawImagesIdentical": True,
                                 "elfFilesIdentical": first["elfSha256"] == second["elfSha256"],
                                 "independentHostValidated": False, "hermeticBuildClaimed": False})
    report["toolchain"]["compilerVersion"] = capture([
        str(output / "build-a/platformio/packages/toolchain-gccarmnoneeabi/bin/arm-none-eabi-gcc"),
        "--version"]).splitlines()[0]
    write_json(output / "build-result.json", report)
    print(f"PASS: two clean builds match. Uncommissioned candidate: {output / 'firmware.bin'}", flush=True)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (ValueError, OSError, subprocess.SubprocessError, tarfile.TarError) as error:
        print(f"MR1 candidate build failed: {error}", file=sys.stderr)
        raise SystemExit(1)
