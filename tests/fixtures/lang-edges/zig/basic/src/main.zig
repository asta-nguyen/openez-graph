const std = @import("std");
const math = @import("math.zig");

pub const Point = struct {
    x: i32,

    pub fn init(x: i32) Point {
        return Point{ .x = helper(x) };
    }

    pub fn scale(self: Point, k: i32) i32 {
        return self.x * k;
    }

    pub fn doubled(self: Point) i32 {
        return self.scale(2);
    }
};

pub const Timer = struct {
    pub fn reset(self: *Timer) void {
        _ = self;
    }
};

fn helper(v: i32) i32 {
    return math.addOne(v);
}

pub fn main() void {
    const p = Point.init(3);
    _ = p.doubled();
    var c = math.Counter{ .n = 1 };
    c.reset();
    std.debug.print("{d}\n", .{p.x});
}

test "helper adds one" {
    _ = helper(1);
}
