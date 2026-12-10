# Private MR1 firmware candidate and public source mapping

The current private machine candidate is
`octopus-pro-v1.1-f429-mr1-mr1h-2026-12-10`:

- Raw image: `firmware.bin`, 222,320 bytes.
- SHA-256: `A5023168D1C17CDF537881E4D298785568E99BAE61574EE6F7AE9E7FE40F2AF9`.
- Application origin: `0x08008000`; stack: `0x20030000`; reset vector: `0x08032E65`.
- Status: private engineering candidate; physical flash and commissioning unverified.

[The release record](2026-12-10-mr1h-candidate.json) preserves the actual build
provenance. [The source file list](2026-12-10-mr1h-source-inputs.json) identifies
all 771 files captured for that build. Two clean builds, using separate source,
package and output directories, produced the same raw image. The previous MR1F-only
image and historical August image remain separate candidates; see the history
links below. No physical flash or commissioning acceptance follows from a build.

## Publicly reachable source with the same exact tree

The recorded build used local commit
`58f47f746ef6f000213f9fdf16abd1b4d58c5023`. That commit ID is retained as an honest
record of the build; it is not a promise that the local commit is publicly
reachable. Its exact repository tree was published at
[public commit 7a4e123deb595d84637442362bac90ab5e105a92](https://github.com/DeadlySIn777/FluidNC-OCTOPUS-PRO-GRBLHAL/commit/7a4e123deb595d84637442362bac90ab5e105a92).

| Identity | Verified value |
| --- | --- |
| Original local build commit | `58f47f746ef6f000213f9fdf16abd1b4d58c5023` |
| Public equivalent commit | `7a4e123deb595d84637442362bac90ab5e105a92` |
| Whole repository tree, identical at both commits | `9bb9ef304fbd17edbaedc3933adc72330853254f` |
| `grblHAL-STM32F4` subtree, identical at both commits | `25263e1fd939ab773f0626f8591a623c5fc611e2` |
| Canonical source-file record SHA-256 | `04924a9dda5cef5995bfc173cf8e4d893d7e597bd5c326297dbc9f998584ff14` |

The repository publication mapped the original whole source tree to this
public commit. The executable rebuild below checks both exact tree IDs before
building. This mapping does not rewrite the original build result, candidate
record, source snapshot, builder or accepted provenance hashes.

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
MR1_REBUILD_SOURCE="$MR1_RELEASE_ROOT/../mr1-firmware-mr1h-public-2026-12-10"
MR1_BUILD_VENV="$MR1_RELEASE_ROOT/../mr1-release-python"
MR1_PIO_CACHE="$MR1_RELEASE_ROOT/../mr1-release-package-cache"
MR1_BUILD_OUTPUT="$MR1_RELEASE_ROOT/../mr1-mr1h-public-rebuild-2026-12-10"

git fetch --no-tags \
  https://github.com/DeadlySIn777/FluidNC-OCTOPUS-PRO-GRBLHAL.git \
  7a4e123deb595d84637442362bac90ab5e105a92
git worktree add --detach "$MR1_REBUILD_SOURCE" \
  7a4e123deb595d84637442362bac90ab5e105a92

test "$(git -C "$MR1_REBUILD_SOURCE" rev-parse 'HEAD^{tree}')" = \
  9bb9ef304fbd17edbaedc3933adc72330853254f
test "$(git -C "$MR1_REBUILD_SOURCE" rev-parse HEAD:grblHAL-STM32F4)" = \
  25263e1fd939ab773f0626f8591a623c5fc611e2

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
  a5023168d1c17cdf537881e4d298785568e99bae61574ee6f7ae9e7fe40f2af9 \
  "$MR1_BUILD_OUTPUT/firmware.bin" | sha256sum --check
test "$(wc -c < "$MR1_BUILD_OUTPUT/firmware.bin")" -eq 222320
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
`2bb287b832929848c878e9951240d14f0134ebf036b1ab1f044012295726e764`.
It supplies the complete captured firmware source even without the original
local Git commit. The recorded builder expects a Git repository, rather than
an extracted archive as its `--repo`; use the public-equivalent worktree route
above for an executable rebuild.

No build command connects to a controller or grants physical acceptance. MR1H reports the raw X/PG6, Y-left/PG9, Z/PG10 and Y-right/PG11 home inputs
independently; MR1F retains raw PG12-PG15 alarm snapshots. Neither field
establishes installed wiring, active polarity, individual fault latching,
accepted homing, or a qualified stop chain. Existing limit, homing and motion
behavior is unchanged. Public linked-binary distribution remains withheld
under the retained source/licensing notes.

## Preserved previous candidates

- [Previous MR1F release record](2026-12-10-mr1f-candidate.json):
  221,864 bytes; SHA-256
  `D7960EF8E277E254B89C14D3CB066F6FC53DCCC2B0C211DD13CEB18560B1C5D1`.
- [Previous MR1F source-input list](2026-12-10-mr1f-source-inputs.json) and
  [archived public-source rebuild guide](2026-12-10-mr1f-rebuild.md).
- [Historical August build report](../BUILD_REPORT.md): 221,304 bytes; SHA-256
  `F4AB32BD2CB7D0985A07915CF1C4349A3A7FD8546C765265B23EB98B904E5E9D`.

These records identify different images. Neither a previous bundled package nor
an existing flashed controller is silently relabeled as the current candidate.
