#include "math.h"

static int bound(int x, int lo) {
    return x < lo ? lo : x;
}

int add_one(int x) {
    return bound(x + 1, 0);
}

int clamp(int x, int lo, int hi) {
    int low = bound(x, lo);
    return low > hi ? hi : low;
}
