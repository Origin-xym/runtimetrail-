package com.xunji.agent;

import java.util.concurrent.ThreadLocalRandom;

public final class Ids {

    private Ids() {
    }

    public static String span() {
        return "s-" + Long.toHexString(ThreadLocalRandom.current().nextLong());
    }
}
