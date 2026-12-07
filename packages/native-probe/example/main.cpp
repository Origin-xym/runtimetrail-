#include "../xunji_probe.h"

#include <cstdio>

namespace {

struct OrderService {
    int list(const char *platform) {
        XUNJI_TRACE();
        return platform[0] == 'B' ? 60 : 63;
    }
};

int summarize(const char *platform) {
    XUNJI_TRACE();
    OrderService svc;
    return svc.list(platform);
}

}  // namespace

int main() {
    xunji_probe_init();
    int total = summarize("BUFF");
    std::printf("%d\n", total);
    xunji_probe_shutdown();
    return 0;
}
