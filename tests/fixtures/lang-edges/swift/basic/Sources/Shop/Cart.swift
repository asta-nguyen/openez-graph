import Foundation

struct Point {
    var x: Int

    init(x: Int) {
        self.x = clamp(x)
    }

    func scale(_ k: Int) -> Int {
        return x * k
    }

    static func origin() -> Point {
        return Point(x: 0)
    }
}

extension Point {
    func doubled() -> Int {
        return scale(2)
    }
}

func clamp(_ value: Int) -> Int {
    return max(0, value)
}

protocol Store {
    func save(_ cart: Cart)
}

final class Cart {
    private var items: [Int] = []

    func add(_ item: Int) {
        items.append(item)
        self.log("added")
        total()
    }

    func total() -> Int {
        return roundTotal(Money.sum(items))
    }

    private func log(_ message: String) {
        print(message)
    }
}

class Timer {
    func reset() {}
}

class Counter {
    func reset() {}
}

func checkout(timer: Timer) {
    let cart = Cart()
    cart.add(1)
    Point.origin().doubled()
    timer.reset()
}
