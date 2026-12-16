#include <stdio.h>
#include "util/math.h"

struct point {
    int x;
};

typedef struct {
    int (*step)(int);
} stepper_t;

static int bound(int x, int lo) {
    return x > lo ? x : lo;
}

static int helper(int x) {
    return add_one(bound(x, 0));
}

int point_scale(struct point *p, int k) {
    return clamp(p->x * k, 0, 100);
}

int main(void) {
    struct point p = {1};
    stepper_t s = {helper};
    printf("%d\n", point_scale(&p, helper(2)));
    return s.step(3);
}
