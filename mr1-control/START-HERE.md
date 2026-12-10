# MR-1: wire, set up, cut

This is the simple starting screen for the existing Langmuir MR-1 retrofit: Octopus Pro V1.1 / F429, grblHAL, four CL57T V4.1 drives and X / Y-left / Z / Y-right motors. The physical installation still needs commissioning. Software checks do not establish that the machine has passed its wiring or motion tests.

## Open the simple screen

- Source checkout: run `START-MR1-SOURCE.cmd` from this folder.
- Extracted native package: run `START-MR1-NATIVE.cmd`.
- Local address: http://127.0.0.1:5174/start.html?native=1.

The launcher starts the local controller service in the background and opens the screen. Choose the controller port explicitly; it does not connect or move on startup. To stop the service, disconnect the controller, then use Close local service under Commissioning & recovery. Closing the browser page does not shut down the background service.

For a fresh source checkout, use Node.js 24 and install/build from `mr1-control`:

```powershell
npm ci
npm run build
```

The native service also needs the exact pinned firmware file. The public source checkout does not include that binary. Follow [local assets](https://github.com/DeadlySIn777/FluidNC-OCTOPUS-PRO-GRBLHAL/blob/main/docs/LOCAL-ASSETS.md) to import an already obtained matching image, then rebuild. The service verifies the bundled file; that check does not verify what is flashed on the physical board.

To inspect the screen without a controller or firmware image, use `npm run dev` and open `http://127.0.0.1:5173/start.html`. This is an offline preview.

## 1. Wire

Use the Wire tab and its existing wire-by-wire guide. The map comes from the canonical machine I/O manifest, so there is one source for pin assignments. Detailed instructions remain in [the wiring card](https://github.com/DeadlySIn777/FluidNC-OCTOPUS-PRO-GRBLHAL/blob/main/docs/wiring/mr1/WIRING_SIMPLE.md) and [CL57T wiring](https://github.com/DeadlySIn777/FluidNC-OCTOPUS-PRO-GRBLHAL/blob/main/docs/wiring/mr1/CL57T_QUICK_WIRING.md).

The unfinished home switches are the next practical item. A verified bare NC contact can use signal and controller ground; the current plan also supports conditioned stock signals. Identify the installed circuit before connecting it. The original shared Y2/Z circuit must become independent Z and Y-right inputs. A logical Y indicator alone does not prove the two Y switches are independent.

Follow the existing guide for the power domains, driver interface and physical stop. The screen shows unknown states until the controller actually reports them.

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

Enter the current controller scale, commanded travel and independently measured travel. The calculator uses:

`candidate steps/mm = current steps/mm × commanded travel ÷ measured travel`

Both distances must use the same units and positive magnitudes. Check direction separately. For example, 320 steps/mm with 100 mm commanded and 99.5 mm measured gives a candidate of approximately 321.608 steps/mm.

The calculator does not write settings. Review any correction, update the authoritative profile through the existing configuration process, then read back and remeasure. A changed configuration can invalidate previous evidence and the exact-profile check.

## 3. Review the first cut

Load and preview the exact spindle-off air-run program, then use its reviewed commissioning stage. After its result is recorded, proceed to a controlled cutting trial with the checked tool, work zero, workholding and clearances.

The simple toolpath view is an XY projection. Inspect Z moves and the full program as part of the review. The preview cannot verify the physical stock or clamps. Use the existing Machine Control buttons for the explicit start, hold, resume and stop.

## Optional local AI

Ask local AI can use an already installed local Ollama model. Model downloads and paid cloud providers are not part of this screen. The helper provides explanations; it cannot send machine commands, change settings or accept commissioning evidence. The controller works without it.

The Advanced workspace link retains access to the existing detailed controls and records.
