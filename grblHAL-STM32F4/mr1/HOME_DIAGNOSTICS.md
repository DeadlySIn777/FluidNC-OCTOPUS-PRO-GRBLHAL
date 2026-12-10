# Independent MR1 home-input diagnostics

`MR1H` version 1 reports the four physical home inputs independently. The normal
Grbl status pin list can combine the two Y inputs into one logical Y indication;
this extension exposes the separate raw levels for wiring checks.

| Mask bit | Physical input | MCU pad | Production macro | Servo-axis lab macro |
| --- | --- | --- | --- | --- |
| 0 | X / STOP0 | PG6 | `X_LIMIT` | `X_LIMIT` |
| 1 | Y-left / STOP1 | PG9 | `Y_LIMIT` | `Y_LIMIT` |
| 2 | Z / STOP2 | PG10 | `Z_LIMIT` | `Z_LIMIT` |
| 3 | Y-right / STOP3 | PG11 | `M3_LIMIT` | `M4_LIMIT` |

The MCU pads come from `boards/btt_octopus_pro_mr1_map.h`. The module reads the
existing inputs using `DIGITAL_IN`; it does not configure GPIOs, change pull-ups,
IRQ settings or inversion, call a homing/limit callback, or command motion.

## Wire protocol

Every real-time status report emitted by the core includes one field:

```text
|MR1H:1,<mask>
```

The read-only, argument-free system command `$MR1H` returns:

```text
[MR1H:1,<mask>]
ok
```

`<mask>` is a decimal integer from 0 through 15, with no leading zeroes. A bit
set to 1 means that pad is electrically HIGH at sampling time. For example,
`MR1H:1,8` reports only Y-right HIGH. Bits are sampled before software inversion;
HIGH/LOW does not by itself mean triggered, released, healthy, connected, or
commissioned. The query is registered with `allow_blocking` and `noargs`, matching
the existing read-only MR1F query. It changes no controller state.

The extension has no timestamp, debounce, edge latch, event history or guarantee
that a short pulse will be observed. Consumers must use their receive timestamp
and display missing, stale, duplicate, malformed or unsupported-version reports
as unknown. Do not carry a previous mask forward when a fresh status frame omits
MR1H. A query response is a fresh input sample, not a complete fresh machine
status or permission to move.

Existing suppression of real-time reports during some core operations, including
the configured homing path, is unchanged. MR1H does not make homing progress
reporting available where the core does not emit a report. It also does not
change the standard combined Y limit indication.

MR1F and MR1H are independent fields. Consumers must not rely on their relative
field order. Their callbacks preserve previously registered status/options
callbacks, and each query reads only its own four inputs.

## Build and tests

The canonical MR1 configuration defines `MR1_HOME_DIAGNOSTICS_ENABLE=1` by default.
Define it as 0 to omit MR1H. `MR1_ALARM_DIAGNOSTICS_ENABLE` independently controls
MR1F. Neither compile-time switch changes the existing protective input paths.

Run the established host test entry point from `grblHAL-STM32F4`:

```text
python tools/test_mr1_alarm.py --cc gcc
```

It also invokes `tools/test_mr1_home.py`, which compiles the actual MR1H and MR1F
modules against a HAL-only fixture using the real board map. Coverage includes
all 16 home masks, all 256 independent home/alarm combinations, changed levels
between status and query, both callback registration orders, preservation of
previous callbacks, production and servo-axis-lab pin mappings, and independent
home/alarm/both-disabled builds. Registration and disabled modules must perform
no GPIO reads. No physical hardware is used by these tests.

The profile validator requires MR1H to be enabled in the canonical profile and,
after building, checks for both MR1H and MR1F status/query markers in the image.
This source change requires its own newly built candidate and hash. Existing
firmware acceptance records and physical commissioning evidence are not updated
by the source change or these host tests.
