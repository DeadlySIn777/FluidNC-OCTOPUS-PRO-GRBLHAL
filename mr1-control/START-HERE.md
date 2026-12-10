# MR-1: wire, set up, cut

This is the simple starting screen for the existing Langmuir MR-1 retrofit: Octopus Pro V1.1 / F429, grblHAL, four CL57T V4.1 drives and X / Y-left / Z / Y-right motors. The physical installation still needs commissioning. Software checks do not establish that the machine has passed its wiring or motion tests.

## Open the simple screen

- Source checkout: run `START-MR1-SOURCE.cmd` from this folder.
- Extracted native package: run `START-MR1-NATIVE.cmd`.
- Local address: http://127.0.0.1:5174/start.html?native=1.

Open `START-HERE.html` for a printable bench guide. Extract the whole portable ZIP to a new folder on the Windows machine PC, then double-click `START-MR1-NATIVE.cmd`. The portable package includes its own Windows Node runtime and serial driver binding; a separate Node/npm installation is unnecessary. Keep the folder together rather than running the launcher from inside the ZIP.

The launcher checks the installation, starts the local controller service in the background and opens the screen. Choose the controller port explicitly; it does not connect or move on startup. To stop the service, disconnect the controller, then use Close local service under **Set up / tune → Test controls, recovery & saved records** (previously Commissioning & recovery). Closing the browser page does not shut down the background service.

If you are updating, first export any saved evidence in the old app, disarm, disconnect and close the old service. Keep the same Windows account, browser profile and local address. Machine calibrations and recovery records are in `%LOCALAPPDATA%\MR1-Control\journal\native` outside the extracted folder. Never clear those files to dismiss a pending restoration. If launch fails, run `DIAGNOSE-MR1.cmd` to open a local report; it checks this installation without starting the service or opening a COM port.

The December 10 MR1H candidate (222,320 bytes, SHA-256 `A5023168D1C17CDF537881E4D298785568E99BAE61574EE6F7AE9E7FE40F2AF9`) was built twice from the same firmware source with identical raw images. It is a private, uncommissioned machine build. The Windows runtime and serial binding were checked as real x64 Windows binaries. Actual Windows startup and physical board operation still need verification on the machine PC; a software test result is not physical commissioning.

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

### Check what actually changed

With motion and spindle power isolated, Z supported and the controller powered per the board guide, choose **Refresh ports → select the Octopus → Connect read-only**. The Wire tab shows X, Y-left, Z and Y-right separately. With older firmware or stale data, the levels stay UNKNOWN.

1. Release all switches. Wait for the live readings to settle. Choose **All home switches released → Capture these levels**.
2. Hold only the X switch, wait for an updated reading, select **X home switch held** and capture. Release it and repeat individually for Y-left, Z and Y-right.
3. Read the comparison. A single wrong connector suggests a swap; multiple changing channels suggest a shared circuit or cross-connection. No change requires tracing the switch, signal and return. HIGH/LOW are electrical levels, independent of limit inversion. After a reconnection or an inconsistent result, start with a new released capture.
4. **Download input log** to retain the actual file. **Attach log to setup check** opens the matching harness check and calculates the file hash. Neither button marks the check passed.

## 2. Set up and measure

Connect the controller and review the identity/settings result. The Next step card reads the native service’s current state and evidence. Selecting a tab or ticking a preparation box does not pass a check.

Choose a task at left: Power & identity, Motor response, Home & square, Travel & calibration, Probe & setter, Spindle & coolant, or Work zero & air run. The task list separates the checks needed before a controlled trial from the remaining production checks. Open the test requirements to see the live stage criteria. Opening controls does not start a test.

To record an actual check:

1. Choose the check and read its criterion.
2. Explicitly choose the actual PASS or FAIL result and evidence source.
3. Enter the operator, instrument details when required, measurement and notes.
4. Select the original photo, measurement log or document. Its SHA-256 is calculated locally; keep the original file.
5. Use Save and load evidence while the checked controller is stopped and disarmed. Save check locally also works when the controller is unavailable or a test session is still open.

Use Find next unsaved check to move on without reopening the list. A locally saved result remains separate from native acceptance. Existing advanced-workspace bundles can be imported. Export your saved bundle for backup; it contains records and artifact hashes, not the original photo/log contents. Loading evidence asks the native service to evaluate it. It does not begin a stage or start motion.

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

In Cut, check the spindle-off air-run option **before** loading the air-run file. For the later cutting trial, clear that option and load the correct cutting source. Changing the mode cancels the earlier review. Prepare a new file while disarmed. Inspect XY, XZ, YZ and isometric views, XYZ ranges, Z travel, and source lines. Machine-coordinate moves and skipped repositions are listed separately; the drawing cannot verify stock or clamp clearance. Review the exact source, work zero, tool and fixtures. If a work offset, tool, file or connection changes, review again.

Use **Set up / tune → Test controls, recovery & saved records** to review the matching stage. In Cut, expand **Move, home & set work zero** for the permitted controls. Hold, Disarm and STOP / RESET stay on the bottom bar; the physical emergency stop remains independent of software.

## Optional local AI

Ask local AI can use an already installed local Ollama model on this PC. It runs only for an explicit question while disarmed. Model downloads and paid cloud providers are not part of this screen. The helper provides explanations; it cannot send machine commands, change settings or accept commissioning evidence. The controller works without it, and machine operation consumes no AI credits.

The Advanced workspace link retains access to the existing detailed controls and records.
