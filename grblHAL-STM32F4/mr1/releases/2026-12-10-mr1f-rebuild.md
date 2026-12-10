# Archived MR1F candidate rebuild guide

This is the previous MR1F-only candidate guide, retained for its recorded
source mapping and rebuild procedure. Its references to the current candidate
describe the earlier release. Use [README.md](README.md) for the new MR1H
candidate. The MR1F release record and source-input list remain unchanged.

---

# Private MR1 firmware candidate and public source mapping

The current private machine candidate is
`octopus-pro-v1.1-f429-mr1-mr1f-2026-12-10`:

- Raw image: `firmware.bin`, 221,864 bytes.
- SHA-256: `D7960EF8E277E254B89C14D3CB066F6FC53DCCC2B0C211DD13CEB18560B1C5D1`.
- Application origin: `0x08008000`; stack: `0x20030000`; reset vector: `0x08032D2D`.
- Status: private engineering candidate; physical flash and commissioning unverified.

[The release record](2026-12-10-mr1f-candidate.json) preserves the actual build
provenance. [The source file list](2026-12-10-mr1f-source-inputs.json) identifies
all 764 files captured for that build. Two clean builds, using separate source,
package and output directories, produced the same raw image. The historical
221,304-byte August image remains a different candidate.

## Publicly reachable source with the same exact tree

The recorded build used local commit
`00aea34a6f3d7d7b71682702b777179a72a37f4a`. That commit ID is retained as an honest
record of the build; it is not a promise that the local commit is publicly
reachable. Its exact repository tree was published at
[public commit 6cf48f4570777fdd5bf5d3e5f416d95d9aa06d4d](https://github.com/DeadlySIn777/FluidNC-OCTOPUS-PRO-GRBLHAL/commit/6cf48f4570777fdd5bf5d3e5f416d95d9aa06d4d).

| Identity | Verified value |
| --- | --- |
| Original local build commit | `00aea34a6f3d7d7b71682702b777179a72a37f4a` |
| Public equivalent commit | `6cf48f4570777fdd5bf5d3e5f416d95d9aa06d4d` |
| Whole repository tree, identical at both commits | `0e1e5663c7868914a45ab6deecaba93a8cf4f1dd` |
| `grblHAL-STM32F4` subtree, identical at both commits | `9d32890565332993004eb613c63d45c6008e54cf` |
| Canonical source-file record SHA-256 | `c3dc5d0929ae20dd7fee21a4bd96e7c4548bd592d00c51a049bf19273ef2ae19` |

The public commit was fetched from the repository, both tree IDs were compared,
and a firmware-subtree diff returned no differences. This addendum does not
rewrite the original build result, candidate record, source snapshot, builder
or accepted provenance hashes.

## Rebuild from the public equivalent

Use Linux x86-64, Python 3.12 or later, Git, a host `gcc`, and a checkout containing
this release's `tools/build-mr1-release.py`. The commands below run from that
checkout's root. Use fresh sibling directory names; the builder refuses to
overwrite an existing output directory.

The recorded builder supports `--repo`; it does not have `--commit` or `--ref`.
It builds the selected repository's committed `HEAD`. A detached worktree selects
the exact public source while the builder itself stays in the current checkout.

```bash
set -euo pipefail

MR1_RELEASE_ROOT="$(pwd)"
MR1_REBUILD_SOURCE="$MR1_RELEASE_ROOT/../mr1-firmware-public-2026-12-10"
MR1_BUILD_VENV="$MR1_RELEASE_ROOT/../mr1-release-python"
MR1_PIO_CACHE="$MR1_RELEASE_ROOT/../mr1-release-package-cache"
MR1_BUILD_OUTPUT="$MR1_RELEASE_ROOT/../mr1-public-rebuild-2026-12-10"

git fetch --no-tags \
  https://github.com/DeadlySIn777/FluidNC-OCTOPUS-PRO-GRBLHAL.git \
  6cf48f4570777fdd5bf5d3e5f416d95d9aa06d4d
git worktree add --detach "$MR1_REBUILD_SOURCE" \
  6cf48f4570777fdd5bf5d3e5f416d95d9aa06d4d

test "$(git -C "$MR1_REBUILD_SOURCE" rev-parse 'HEAD^{tree}')" = \
  0e1e5663c7868914a45ab6deecaba93a8cf4f1dd
test "$(git -C "$MR1_REBUILD_SOURCE" rev-parse HEAD:grblHAL-STM32F4)" = \
  9d32890565332993004eb613c63d45c6008e54cf

printf '%s  %s\n' \
  330794183208bb2c9c6c42b314ff1815e8c212084e10c7b77d37827a30025a7d \
  "$MR1_RELEASE_ROOT/tools/build-mr1-release.py" | sha256sum --check

python3 -m venv "$MR1_BUILD_VENV"
"$MR1_BUILD_VENV/bin/python" -m pip install 'platformio==6.1.19'

PLATFORMIO_CORE_DIR="$MR1_PIO_CACHE" "$MR1_BUILD_VENV/bin/pio" pkg install \
  --global --skip-dependencies \
  --platform 'platformio/ststm32@20.1.0' \
  --tool 'platformio/toolchain-gccarmnoneeabi@1.70201.0' \
  --tool 'platformio/framework-stm32cubef4@1.26.2' \
  --tool 'platformio/tool-ldscripts-ststm32@0.3.0' \
  --tool 'platformio/tool-scons@4.40801.0'

"$MR1_BUILD_VENV/bin/python" "$MR1_RELEASE_ROOT/tools/build-mr1-release.py" \
  --repo "$MR1_REBUILD_SOURCE" \
  --pio "$MR1_BUILD_VENV/bin/pio" \
  --core-dir "$MR1_PIO_CACHE" \
  --output "$MR1_BUILD_OUTPUT" \
  --cc gcc --jobs 2

printf '%s  %s\n' \
  d7960ef8e277e254b89c14d3cb066f6fc53dccc2b0c211dd13ceb18560b1c5d1 \
  "$MR1_BUILD_OUTPUT/firmware.bin" | sha256sum --check
test "$(wc -c < "$MR1_BUILD_OUTPUT/firmware.bin")" -eq 221864
```

The dependency-install commands download the pinned build tools into the
dedicated cache. The builder then verifies the complete archive hashes before
extracting fresh package trees for its two builds. A previously populated cache
with those exact archives and PlatformIO 6.1.19 may be reused instead of running
the installation commands.

The new result should identify the public commit as its source. Its
`source-snapshot.tar` and `build-result.json` need not have the original archive
or report hashes: Git archives also carry commit identity/timestamp metadata,
and the new report records its own build. The source tree, source file bytes,
and final raw firmware hash are the relevant comparison. Do not overwrite the
original evidence files or edit acceptance metadata to accept a mismatch.

## Exact original snapshot in the private machine package

The private package's `firmware-source.zip` also carries the exact original
`source-snapshot.tar` and retained component notices. That archive's SHA-256 is
`28678c64160b4f5ff95e49e2afcf7492bbc817b4c1790ba8fafcf0a896a905f0`.
It supplies the complete captured firmware source even without the original
local Git commit. The recorded builder expects a Git repository, rather than
an extracted archive as its `--repo`; use the public-equivalent worktree route
above for an executable rebuild.

No build command connects to a controller or grants physical acceptance. The
candidate's MR1F reports are instantaneous raw alarm-input snapshots; they do
not establish installed wiring, polarity, individual fault latching, or a
qualified stop chain. Public linked-binary distribution remains withheld under
the retained source/licensing notes.
