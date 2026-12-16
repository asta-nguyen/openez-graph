package shop

import shop.util.Money
import shop.util.roundTotal
import kotlin.math.max

data class Point(val x: Int) {
    fun scale(k: Int): Int = x * k
    fun doubled(): Int {
        return scale(2)
    }

    companion object {
        fun origin(): Point = Point(0)
    }
}

class Cart {
    private val items = mutableListOf<Int>()

    fun add(item: Int) {
        items.add(item)
        this.log("added")
        total()
    }

    fun total(): Int = roundTotal(Money.sum(items))

    private fun log(message: String) {
        println(message)
    }
}

class Timer {
    fun reset() {}
}

class Counter {
    fun reset() {}
}

fun Cart.describe(): String = "total ${total()}"

fun Timer.check(ok: Boolean) {}

fun checkout(timer: Timer) {
    val cart = Cart()
    cart.add(max(1, 2))
    Point.origin().doubled()
    timer.reset()
    check(cart.describe().isNotEmpty())
}
