#include "../xunji_probe.h"

#include <stdio.h>

static int load(const char *platform) {
    XUNJI_BEGIN();
    int total = platform[0] == 'B' ? 60 : 63;
    XUNJI_END();
    return total;
}

static int summarize(const char *platform) {
    XUNJI_BEGIN();
    int total = load(platform);
    XUNJI_END();
    return total;
}

int main(void) {
    xunji_probe_init();
    printf("%d\n", summarize("BUFF"));
    xunji_probe_shutdown();
    return 0;
}
