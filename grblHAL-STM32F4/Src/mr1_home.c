/*
  mr1_home.c - read-only MR-1 independent home-input diagnostics

  Part of grblHAL, licensed under GPL-3.0-or-later.

  Protocol v1: |MR1H:1,<mask> in each real-time report, or
  [MR1H:1,<mask>] from $MR1H. The decimal mask contains raw HIGH levels:
  bit 0 = X/STOP0/PG6, bit 1 = Y-left/STOP1/PG9,
  bit 2 = Z/STOP2/PG10, bit 3 = Y-right/STOP3/PG11.

  These are instantaneous electrical levels before software inversion. They
  do not identify an installed switch, determine its active/healthy polarity,
  debounce or latch an event, or establish homing/commissioning evidence.
  The existing limit, homing, IRQ and motion paths remain authoritative and
  unchanged. No status report is forced when the core suppresses reports.
*/

#include "driver.h"

#if defined(BOARD_BTT_OCTOPUS_PRO_MR1) && MR1_HOME_DIAGNOSTICS_ENABLE

static on_realtime_report_ptr on_realtime_report;
static on_report_options_ptr on_report_options;

static uint8_t mr1_home_raw_mask (void)
{
    uint8_t mask = !!DIGITAL_IN(X_LIMIT_PORT, X_LIMIT_PIN);
    mask |= !!DIGITAL_IN(Y_LIMIT_PORT, Y_LIMIT_PIN) << 1;
    mask |= !!DIGITAL_IN(Z_LIMIT_PORT, Z_LIMIT_PIN) << 2;
#if defined(MR1_SERVO_AXIS_LAB)
    mask |= !!DIGITAL_IN(M4_LIMIT_PORT, M4_LIMIT_PIN) << 3;
#else
    mask |= !!DIGITAL_IN(M3_LIMIT_PORT, M3_LIMIT_PIN) << 3;
#endif
    return mask;
}

static void mr1_home_write_mask (stream_write_ptr stream_write)
{
    uint8_t mask = mr1_home_raw_mask();
    char value[3];
    uint8_t pos = 0;

    if(mask >= 10)
        value[pos++] = '1';
    value[pos++] = '0' + mask % 10;
    value[pos] = '\0';
    stream_write(value);
}

static void mr1_home_realtime_report (stream_write_ptr stream_write, report_tracking_flags_t report)
{
    stream_write("|MR1H:1,");
    mr1_home_write_mask(stream_write);

    if(on_realtime_report)
        on_realtime_report(stream_write, report);
}

static status_code_t mr1_home_query (sys_state_t state, char *args)
{
    (void)state;
    (void)args;

    hal.stream.write("[MR1H:1,");
    mr1_home_write_mask(hal.stream.write);
    hal.stream.write("]" ASCII_EOL);
    return Status_OK;
}

static void mr1_home_report_options (bool newopt)
{
    if(on_report_options)
        on_report_options(newopt);
    if(!newopt)
        report_plugin("MR1 raw home diagnostics", "1.0");
}

void mr1_home_diagnostics_init (void)
{
    static const sys_command_t command_list[] = {
        {"MR1H", mr1_home_query, { .allow_blocking = On, .noargs = On },
            { .str = "read raw X,Y-left,Z,Y-right home-input mask (diagnostic only)" } }
    };
    static sys_commands_t commands = {
        .n_commands = sizeof(command_list) / sizeof(sys_command_t),
        .commands = command_list
    };

    on_realtime_report = grbl.on_realtime_report;
    grbl.on_realtime_report = mr1_home_realtime_report;
    on_report_options = grbl.on_report_options;
    grbl.on_report_options = mr1_home_report_options;
    system_register_commands(&commands);
}

#endif
