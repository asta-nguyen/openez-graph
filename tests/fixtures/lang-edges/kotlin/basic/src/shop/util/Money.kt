package shop.util

object Money {
    fun sum(values: List<Int>): Int = values.fold(0) { acc, v -> acc + v }
}

fun roundTotal(value: Int): Int = value - value % 5
