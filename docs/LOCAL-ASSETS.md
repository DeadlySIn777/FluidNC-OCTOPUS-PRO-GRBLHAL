# Local firmware and reference assets

The public source contains the application, firmware source, candidate manifest
and project wiring data. Seven reference files remain local imports until their
redistribution terms are recorded. Exact sizes and hashes are in
[`local-asset-manifest.json`](../local-asset-manifest.json).

The importer copies from an existing MR1 application source folder or native
portable package. It never downloads, flashes or connects a controller. It
refuses changed files and never replaces a mismatched destination.

At the repository root, using Node.js 24:

```powershell
node tools/import-local-assets.mjs --from "D:\Your existing MR1 package" --only firmware
node tools/import-local-assets.mjs --verify --only firmware
cd mr1-control
npm run build
npm run controller
```

Use your actual local folder. The public repository does not provide that
prebuilt package. Omit `--only firmware` to import any of the seven exact files
available locally. `--verify` reports absent files as missing;
`--verify --only firmware` also fails when the required image is absent.
File verification is not on-device flash verification or permission to machine.

| ID | Purpose | Required for native startup? |
| --- | --- | --- |
| `firmware` | Private uncommissioned F429 MR1H candidate, 222,320 bytes; SHA-256 `A5023168D1C17CDF537881E4D298785568E99BAE61574EE6F7AE9E7FE40F2AF9` | Yes |
| `mr1-model` | Manufacturer machine CAD reference | No |
| `fixture-model` | Existing custom fixture CAD reference | No |
| `vise-model` | SMW vise CAD reference | No |
| `fusion-post` | Existing Autodesk-derived CPS | No |
| `board-pinout` | Offline BIGTREETECH board reference | No |
| `usb-power-image` | Offline BIGTREETECH USB-power reference | No |

The current candidate is `octopus-pro-v1.1-f429-mr1-mr1h-2026-12-10`.
Its [build provenance](../grblHAL-STM32F4/mr1/releases/2026-12-10-mr1h-candidate.json)
records two separate clean builds with identical raw images, exact source and
package hashes, and successful source/profile/alarm/home/workflow checks. The private
portable package carries `firmware-source.zip` with the corresponding source,
records and notices. MR1H exposes X, Y-left, Z and Y-right raw home inputs
independently for wiring checks, without changing homing or motion behavior.
The previous 221,864-byte MR1F candidate and the 221,304-byte August image
remain historical records; neither satisfies the current import gate.

For a repeat build, use [`tools/build-mr1-release.py`](../tools/build-mr1-release.py)
with its recorded Linux x86-64 toolchain, PlatformIO 6.1.19 and verified package
cache. The script builds twice in a new directory without changing the source
checkout or connecting hardware. Import its exact result using
`node tools/import-local-assets.mjs --from "path/to/candidate-directory" --only firmware`.
The importer also accepts the existing application and `.pio/build` locations.
A different hash is a different candidate: the native verifier will reject it.
Do not edit the manifest to bypass that check. Build repeatability and file
verification do not establish what is installed on a board, completed electrical
acceptance, or permission to move the machine.

Imported files are ignored by Git. Packaging them locally does not establish
permission for a public binary distribution. See [distribution notes](DISTRIBUTION.md).
