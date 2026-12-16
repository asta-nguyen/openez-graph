pub fn addOne(v: i32) i32 {
    return v + 1;
}

pub fn twice(v: i32) i32 {
    return addOne(addOne(v));
}

pub const Counter = struct {
    n: i32,
    pub fn reset(self: *Counter) void {
        self.n = 0;
    }
};
