enum Money {
    static func sum(_ values: [Int]) -> Int {
        return values.reduce(0, +)
    }
}

func roundTotal(_ value: Int) -> Int {
    return value - value % 5
}
