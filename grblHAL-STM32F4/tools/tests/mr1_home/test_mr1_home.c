#include "driver.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

struct test_hal hal;
struct test_grbl grbl;
static char output[160];
static unsigned home_raw, alarm_raw, reads[16];
static unsigned prior_report_calls, prior_option_calls, home_plugin_calls, alarm_plugin_calls;
static const sys_command_t *registered[2];
static unsigned registrations;

#if MR1_HOME_DIAGNOSTICS_ENABLE
void mr1_home_diagnostics_init(void);
#endif
#if MR1_ALARM_DIAGNOSTICS_ENABLE
void mr1_alarm_diagnostics_init(void);
#endif

unsigned test_gpio_read(unsigned port, unsigned pin)
{
    assert(port == GPIOG);
    assert(pin == 6 || (pin >= 9 && pin <= 15));
    reads[pin]++;
    /* Physical pad identities are the independent expectation. Non-normalized
     * HIGH values exercise the implementation's boolean normalization. */
    if(pin == 6)
        return home_raw & 1U ? 1U << pin : 0;
    if(pin <= 11)
        return home_raw & (1U << (pin - 8)) ? 1U << pin : 0;
    return alarm_raw & (1U << (pin - 12)) ? 1U << pin : 0;
}

static void capture(const char *text)
{
    assert(strlen(output) + strlen(text) < sizeof(output));
    strcat(output, text);
}

void report_plugin(const char *name, const char *version)
{
    assert(strcmp(version, "1.0") == 0);
    if(strcmp(name, "MR1 raw home diagnostics") == 0)
        home_plugin_calls++;
    else {
        assert(strcmp(name, "MR1 raw alarm diagnostics") == 0);
        alarm_plugin_calls++;
    }
}

void system_register_commands(sys_commands_t *commands)
{
    assert(commands->n_commands == 1 && registrations < 2);
    const sys_command_t *command = &commands->commands[0];
    assert(command->flags.allow_blocking && command->flags.noargs);
    assert(strstr(command->help.str, "diagnostic only"));
    for(unsigned i = 0; i < registrations; i++)
        assert(strcmp(registered[i]->command, command->command) != 0);
    registered[registrations++] = command;
}

static const sys_command_t *find_command(const char *name)
{
    for(unsigned i = 0; i < registrations; i++)
        if(strcmp(registered[i]->command, name) == 0)
            return registered[i];
    return NULL;
}

static void prior_report(stream_write_ptr stream_write, report_tracking_flags_t flags)
{
    assert(flags == 123);
    prior_report_calls++;
    stream_write("|Other:kept");
}

static void prior_options(bool newopt)
{
    (void)newopt;
    prior_option_calls++;
}

static void reset_capture(void)
{
    output[0] = '\0';
    memset(reads, 0, sizeof(reads));
}

static void assert_reads(bool home, bool alarm)
{
    for(unsigned pin = 0; pin < 16; pin++) {
        unsigned expected = pin == 6 || (pin >= 9 && pin <= 11) ? home :
                            pin >= 12 ? alarm : 0;
        assert(reads[pin] == expected);
    }
}

static void init_home(void)
{
#if MR1_HOME_DIAGNOSTICS_ENABLE
    mr1_home_diagnostics_init();
#endif
}

static void init_alarm(void)
{
#if MR1_ALARM_DIAGNOSTICS_ENABLE
    mr1_alarm_diagnostics_init();
#endif
}

int main(int argc, char **argv)
{
    assert(argc == 2);
    bool standalone = strcmp(argv[1], "standalone") == 0;
    bool chain = !standalone;
    bool both = strcmp(argv[1], "alarm-first") == 0 || strcmp(argv[1], "home-first") == 0;
    bool alarm_first = strcmp(argv[1], "alarm-first") == 0;
    assert(standalone || both || strcmp(argv[1], "chain") == 0);
    bool home_enabled = MR1_HOME_DIAGNOSTICS_ENABLE != 0;
    bool alarm_enabled = both && MR1_ALARM_DIAGNOSTICS_ENABLE != 0;
    hal.stream.write = capture;
    if(chain) {
        grbl.on_realtime_report = prior_report;
        grbl.on_report_options = prior_options;
    }
    if(both && alarm_first)
        init_alarm();
    init_home();
    if(both && !alarm_first)
        init_alarm();

    assert_reads(false, false); /* Registration never samples a pad. */
    assert(!home_plugin_calls && !alarm_plugin_calls);
    assert(registrations == (unsigned)home_enabled + (unsigned)alarm_enabled);
    const sys_command_t *home = find_command("MR1H"), *alarm = find_command("MR1F");
    assert((home != NULL) == home_enabled && (alarm != NULL) == alarm_enabled);

    unsigned reports = 0;
    for(unsigned h = 0; h < 16; h++) {
        for(unsigned f = 0; f < (both ? 16U : 1U); f++) {
            char expected[160], home_field[32] = "", alarm_field[32] = "";
            home_raw = h;
            alarm_raw = f;
            reset_capture();
            if(grbl.on_realtime_report)
                grbl.on_realtime_report(capture, 123);
            if(home_enabled)
                snprintf(home_field, sizeof(home_field), "|MR1H:1,%u", h);
            if(alarm_enabled)
                snprintf(alarm_field, sizeof(alarm_field), "|MR1F:1,%u", f);
            snprintf(expected, sizeof(expected), "%s%s%s",
                     alarm_first ? home_field : alarm_field,
                     alarm_first ? alarm_field : home_field,
                     chain ? "|Other:kept" : "");
            assert(strcmp(output, expected) == 0);
            assert_reads(home_enabled, alarm_enabled);
            reports++;

            if(home) {
                /* Change only home inputs after status: $MR1H must read fresh
                 * levels, ignore logical inversion/state, and not read alarms. */
                home_raw = h ^ 15U;
                reset_capture();
                assert(home->execute(0xFFFF, NULL) == Status_OK);
                snprintf(expected, sizeof(expected), "[MR1H:1,%u]\r\n", home_raw);
                assert(strcmp(output, expected) == 0);
                assert_reads(true, false);
            }
            if(alarm) {
                alarm_raw = f ^ 15U;
                reset_capture();
                assert(alarm->execute(0xFFFF, NULL) == Status_OK);
                snprintf(expected, sizeof(expected), "[MR1F:1,%u]\r\n", alarm_raw);
                assert(strcmp(output, expected) == 0);
                assert_reads(false, true);
            }
        }
    }
    assert(prior_report_calls == (chain ? reports : 0U));
    if(grbl.on_report_options)
        grbl.on_report_options(true);
    assert(!home_plugin_calls && !alarm_plugin_calls);
    if(grbl.on_report_options)
        grbl.on_report_options(false);
    assert(home_plugin_calls == (unsigned)home_enabled);
    assert(alarm_plugin_calls == (unsigned)alarm_enabled);
    assert(prior_option_calls == (chain ? 2U : 0U));
    if(!home_enabled && !alarm_enabled) {
        assert(grbl.on_realtime_report == (chain ? prior_report : NULL));
        assert(grbl.on_report_options == (chain ? prior_options : NULL));
    }
    printf("PASS: %s, %u raw-state combinations, fresh isolated queries, callback chain preserved\n",
           argv[1], reports);
    return 0;
}
