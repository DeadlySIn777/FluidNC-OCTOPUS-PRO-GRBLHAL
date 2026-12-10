MR-1 OCTOPUS PRO V1.1 F429 PRIVATE ENGINEERING CANDIDATE
=======================================================

Candidate: octopus-pro-v1.1-f429-mr1-mr1f-2026-12-10
Status: UNCOMMISSIONED. PHYSICAL FLASH AND MOTION UNVERIFIED.

This image is only for a board physically marked:

  BIGTREETECH OCTOPUS PRO V1.1
  STM32F429ZGT6

It is a stock-BTT-bootloader image linked at 0x08008000 and reserves the first
32 KiB. Do not flash it to an F446, H723, Octopus V1.0/V1.0.1, non-Pro Octopus,
or Scylla. The initial stack is 0x20030000; the reset vector is 0x08032D2D.

Image: firmware.bin, 221864 bytes
SHA-256:
D7960EF8E277E254B89C14D3CB066F6FC53DCCC2B0C211DD13CEB18560B1C5D1

Two separate clean builds from the same committed source, each with freshly
extracted hash-pinned packages, produced identical raw images. The source
profile, six workflow tests, real alarm-module host tests and twelve builder
rejection tests passed. This proves local build repeatability and file identity.
It does not prove what is already flashed on a connected controller.

Build/source record:
grblHAL-STM32F4/mr1/releases/2026-12-10-mr1f-candidate.json
Source commit: 00aea34a6f3d7d7b71682702b777179a72a37f4a
The private portable package includes firmware-source.zip with the exact source
snapshot, build result, release records and retained component notices.

The candidate adds read-only MR1F snapshots of raw PG12-PG15 drive-alarm inputs.
They do not latch individual faults or stop an individual axis. PB1 remains the
separate aggregate stop path. No physical polarity, wiring, motion, homing,
spindle or safety acceptance is implied by this file or by a matching hash.

Installation uses a FAT32 microSD card and BTT's USB-only MCU power jumper.
Keep 24 V, 36 V, drivers, motors, spindle, probes, outputs and all field wiring
physically disconnected. Copy firmware.bin to the card root, insert the card,
and connect USB-C. Disconnect USB before touching the card or jumper. A
successful bootloader update renames firmware.bin to FIRMWARE.CUR.

Remove the USB-power jumper before later connecting the 24 V main supply. DFU
is recovery-only because an incorrect DFU operation can overwrite the stock SD
bootloader. A board already running another image needs its own verified flash
record and exact physical preflight; the new package does not approve it.

The historical 221304-byte August 2026 image remains a historical reference in
BUILD_REPORT.md and firmware-manifest.json. This is a distinct new candidate.
Public linked-binary distribution remains withheld; preserve all component
notices and corresponding source with this private machine build.
