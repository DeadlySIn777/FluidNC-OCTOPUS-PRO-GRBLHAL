# MR-1: wire, set up, cut

This is the simple starting screen for the existing Langmuir MR-1 retrofit: Octopus Pro V1.1 / F429, grblHAL, four CL57T V4.1 drives and X / Y-left / Z / Y-right motors. The physical installation still needs commissioning. Software checks do not establish that the machine has passed its wiring or motion tests.

## Open the simple screen

- Source checkout: run `START-MR1-SOURCE.cmd` from this folder.
- Extracted native package: run `START-MR1-NATIVE.cmd`.
- Local address: http://127.0.0.1:5174/start.html?native=1.

Extract the whole portable ZIP to a folder on the Windows machine PC, then double-click `START-MR1-NATIVE.cmd`. The portable package includes its own Windows Node runtime and serial driver binding; a separate Node/npm installation is unnecessary. Keep the folder together rather than running the launcher from inside the ZIP.

The launcher checks the installation, starts the local controller service in the background and opens the screen. Choose the controller port explicitly; it does not connect or move on startup. To stop the service, disconnect the controller, then use Close local service under Commissioning & recovery. Closing the browser page does not shut down the background service.

The December 10 candidate was built twice from the same firmware source with identical raw images. It is a private, uncommissioned machine build. The Windows runtime and serial binding were checked as real x64 Windows binaries. Actual Windows startup and physical board operation still need verification on the machine PC; a software test result is not physical commissioning.

For a fresh source checkout, use Node.js 24 and install/build from `mr1-control`:

```powershell
npm ci
npm run build
```

The native service also needs the exact pinned firmware file. It is included in the private portable package; the public source checkout excludes the binary. For rebuilding from source, the repository's `tools/build-mr1-release.py` records the pinned build packages, corresponding source and repeat-build verification. Follow `docs/LOCAL-ASSETS.md` to import a matching image, then rebuild the UI. The service verifies the bundled file; that check does not verify what is flashed on the physical board.

To inspect the screen without a controller or firmware image, use `npm run dev` and open `http://127.0.0.1:5173/start.html`. This is an offline preview.

## 1. Wire

Use the Wire tab and its existing wire-by-wire guide. The map comes from the canonical machine I/O manifest, so there is one source for pin assignments. Detailed instructions remain in [the wiring card](https://github.com/DeadlySIn777/FluidNC-OCTOPUS-PRO-GRBLHAL/blob/main/docs/wiring/mr1/WIRING_SIMPLE.md) and [CL57T wiring](https://github.com/DeadlySIn777/FluidNC-OCTOPUS-PRO-GRBLHAL/blob/main/docs/wiring/mr1/CL57T_QUICK_WIRING.md).

The unfinished home switches are the next practical item. A verified bare NC contact can use signal and controller ground; the current plan also supports conditioned stock signals. Identify the installed circuit before connecting it. The original shared Y2/Z circuit must become independent Z and Y-right inputs. A logical Y indicator alone does not prove the two Y switches are independent.

| Switch | Signal header | MCU pin | Return |
| --- | --- | --- | --- |
| X | STOP0 SIG | PG6 | Controller GND |
| Y-left | STOP1 SIG | PG9 | Controller GND |
| Z | STOP2 SIG | PG10 | Controller GND |
| Y-right | STOP3 SIG | PG11 | Controller GND |

For a verified bare NC switch, leave the header's 5 V cavity unused and retain the specified input protection. If the existing switch is part of a powered stock circuit, follow the isolated input instructions instead of applying its powered output to a raw Octopus input.

Follow the existing guide for the power domains, driver interface and physical stop. The screen shows unknown states until the controller actually reports them.

The Wire tab also provides the exact bundled firmware and its board-only flash instructions. The file is in `dist/firmware/octopus-pro-v1.1-f429-mr1/firmware.bin`. Disconnect the machine power and external loads as described in that README before preparing a board-only flash. The current candidate remains physically unverified until its installed firmware and readback are checked on this board.

## 2. Set up and measure

Connect the controller and review the identity/settings result. The Next step card reads the native service’s current state and evidence. Selecting a tab or ticking a preparation box does not pass a check.

Use Setup evidence to record one actual check:

1. Choose the check and read its criterion.
2. Explicitly choose the actual PASS or FAIL result and evidence source.
3. Enter the operator, instrument details when required, measurement and notes.
4. Select the original photo, measurement log or document. Its SHA-256 is calculated locally; keep the original file.
5. Use Save and load evidence while the checked controller is stopped and disarmed. Save check locally also works when the controller is unavailable or a test session is still open.

Existing advanced-workspace bundles can be imported. Export your saved bundle for backup; it contains records and artifact hashes, not the original photo/log contents. Loading evidence asks the native service to evaluate it. It does not begin a stage or start motion.

Use the existing reviewed stages for uncoupled motor checks, coupled homing, measured travel, probe/setter and spindle qualification. Each stage has its own permitted commands. End the test stage, record its actual result, then load the updated evidence. After an uncoupled session, restore the temporary homing profile using the existing recovery control before coupled work.

### Travel correction

The page reads the current scale from the controller. Enter commanded travel and independently measured travel. The calculator uses:

`candidate steps/mm = current steps/mm × commanded travel ÷ measured travel`

Both distances must use the same units and positive magnitudes. Check direction separately. For example, 320 steps/mm with 10 mm commanded and 9.95 mm measured gives a candidate of approximately 321.608 steps/mm. Use the bounded jog and cumulative distance permitted by the current test stage.

Calculate candidate writes nothing. If a correction is needed:

1. End the measurement stage and restore any temporary homing profile. Click Disarm, disconnect and reconnect. Applying a scale requires full unhomed status so an old coordinate reference cannot survive the scale change.
2. Open Apply a measured correction, enter the operator and instrument, and confirm the physical machine identity.
3. Click Read settings and review correction. The service reads the full profile, holds an exact proposal for five minutes, and shows the old/new setting.
4. Confirm that exact proposal, then click Apply and verify scale. Only the selected `$100`, `$101` or `$102` scale is writable through this control. Corrections are limited to 5% of both the current and original scale.
5. The service saves a durable original-settings backup before writing, checks every setting afterward, and stores the accepted scale in the machine's local profile. Re-home, remeasure and renew configuration-bound checks before qualification.

An interrupted write blocks operation until Restore and verify original scale succeeds. This restoration is explicit; starting the application never writes to the controller. On later connections a board without a verified unique unit ID requires confirmation that it is the same physical machine. Its COM-port number alone is not an identity.

## 3. Review the first cut

Load and preview the exact spindle-off air-run program, then use its reviewed commissioning stage. After its result is recorded, proceed to a controlled cutting trial with the checked tool, work zero, workholding and clearances.

The simple toolpath view is an XY projection. Inspect Z moves and the full program as part of the review. The preview cannot verify the physical stock or clamps. Use the existing Machine Control buttons for the explicit start, hold, resume and stop.

## Optional local AI

Ask local AI can use an already installed local Ollama model on this PC. It runs only for an explicit question while disarmed. Model downloads and paid cloud providers are not part of this screen. The helper provides explanations; it cannot send machine commands, change settings or accept commissioning evidence. The controller works without it, and machine operation consumes no AI credits.

The Advanced workspace link retains access to the existing detailed controls and records.
