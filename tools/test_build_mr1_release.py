#!/usr/bin/env python3
"""Negative-path checks for the private MR1 firmware builder; no hardware access."""

from __future__ import annotations

import importlib.util
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).with_name("build-mr1-release.py")
SPEC = importlib.util.spec_from_file_location("mr1_release_builder", SCRIPT)
BUILDER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BUILDER)


class CandidateBuilderTests(unittest.TestCase):
    def test_cached_archive_with_matching_name_and_size_but_wrong_hash_is_rejected(self):
        with tempfile.TemporaryDirectory() as name:
            core = Path(name)
            cache = core / ".cache/downloads"
            cache.mkdir(parents=True)
            (cache / "plausible-package-name.tar.gz").write_bytes(b"bad!")
            lock = ({"name": "example", "version": "1", "bytes": 4,
                     "sha256": BUILDER.sha256(b"good")},)
            with patch.object(BUILDER, "PACKAGES", lock):
                with self.assertRaisesRegex(ValueError, "Missing verified archive"):
                    BUILDER.verified_archives(core)

    def test_archive_is_selected_by_content_not_cache_filename(self):
        with tempfile.TemporaryDirectory() as name:
            core = Path(name)
            cache = core / ".cache/downloads"
            cache.mkdir(parents=True)
            payload = b"verified package fixture"
            valid = cache / "opaque-cache-id"
            valid.write_bytes(payload)
            (cache / "example-1.tar.gz").write_bytes(b"x" * len(payload))
            lock = ({"name": "example", "version": "1", "bytes": len(payload),
                     "sha256": BUILDER.sha256(payload)},)
            with patch.object(BUILDER, "PACKAGES", lock):
                self.assertEqual(BUILDER.verified_archives(core), {"example": valid})

    def test_unrecognized_package_resolution_is_not_silently_rewritten(self):
        configuration = "[env]\nplatform = another-controller\n"
        with self.assertRaisesRegex(ValueError, "Unexpected inherited"):
            BUILDER.pinned_configuration(configuration)

    def test_ambiguous_production_configuration_is_rejected(self):
        configuration = ("platform = ststm32\n"
                         "platform_packages = framework-stm32cubef4 @ ~1.26.2\n"
                         "  -include Inc/mr1_octopus_config.h\n"
                         "  -include Inc/mr1_octopus_config.h\n")
        with self.assertRaisesRegex(ValueError, "production configuration include"):
            BUILDER.pinned_configuration(configuration)

    def test_pin_overlay_keeps_motion_configuration_and_only_pins_build_packages(self):
        original = (SCRIPT.parent.parent / "grblHAL-STM32F4/platformio.ini").read_text()
        pinned = BUILDER.pinned_configuration(original)
        for line in original.splitlines():
            if line.startswith(("  -D ", "  -include ", "board =", "board_build.",
                                "upload_protocol =")):
                self.assertIn(line, pinned)
        self.assertIn("platform = platformio/ststm32 @ 20.1.0", pinned)
        for package in BUILDER.PACKAGES:
            if package["kind"] == "tool":
                self.assertIn(f"platformio/{package['name']} @ {package['version']}", pinned)

    def assert_invalid_image(self, image, expected_message):
        with tempfile.TemporaryDirectory() as name:
            root = Path(name)
            project = root / "project"
            build = project / ".pio/build" / BUILDER.ENVIRONMENT
            build.mkdir(parents=True)
            (build / "firmware.bin").write_bytes(image)
            # Invalid raw images must fail before any external ELF inspection.
            with patch.object(BUILDER, "capture", side_effect=AssertionError("external tool called")):
                with self.assertRaisesRegex(ValueError, expected_message):
                    BUILDER.binary_facts(project, root / "core", root)

    @staticmethod
    def plausible_image():
        return (struct.pack("<II", 0x20030000, 0x08008009)
                + b"|MR1F:1,\0[MR1F:1,\0MR1 raw alarm diagnostics\0"
                + b"BTT Octopus Pro v1.1 F429 - Langmuir MR-1\0")

    def test_truncated_image_is_rejected(self):
        self.assert_invalid_image(b"short", "does not fit")

    def test_invalid_stack_is_rejected(self):
        image = bytearray(self.plausible_image())
        struct.pack_into("<I", image, 0, 0x20080000)
        self.assert_invalid_image(image, "stack pointer")

    def test_non_thumb_reset_and_reset_outside_image_are_rejected(self):
        for reset in (0x08008008, 0x08000001, 0x08090001):
            with self.subTest(reset=hex(reset)):
                image = bytearray(self.plausible_image())
                struct.pack_into("<I", image, 4, reset)
                self.assert_invalid_image(image, "Reset vector")

    def test_old_image_without_current_alarm_protocol_is_rejected(self):
        image = struct.pack("<II", 0x20030000, 0x08008009) + b"old image without diagnostics"
        self.assert_invalid_image(image, "current-candidate identity")

    def test_laboratory_or_direct_step_test_binary_is_rejected(self):
        for marker in (b"MR1 SERVO AXIS LAB", b"[STEP TEST]", b"enter DFU bootloader"):
            with self.subTest(marker=marker):
                self.assert_invalid_image(self.plausible_image() + marker, "nonproduction marker")

    def test_dfu_suffix_is_rejected(self):
        self.assert_invalid_image(self.plausible_image() + b"UFD12345", "DFU-suffixed")

    def test_existing_output_is_preserved_before_any_build_command(self):
        with tempfile.TemporaryDirectory() as name:
            root = Path(name)
            output = root / "existing"
            output.mkdir()
            sentinel = output / "existing-candidate.bin"
            sentinel.write_bytes(b"do not overwrite")
            result = subprocess.run([
                sys.executable, str(SCRIPT), "--pio", str(root / "not-installed"),
                "--core-dir", str(root / "not-installed"), "--output", str(output),
            ], text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10)
            self.assertEqual(result.returncode, 1)
            self.assertIn("existing artifacts are never overwritten", result.stderr)
            self.assertEqual(sentinel.read_bytes(), b"do not overwrite")
            self.assertEqual(sorted(p.name for p in output.iterdir()), [sentinel.name])


if __name__ == "__main__":
    unittest.main()
