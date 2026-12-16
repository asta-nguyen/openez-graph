class Money {
  static int sum(List<int> values) => values.fold(0, (a, b) => a + b);
}

int roundTotal(int value) => value - value % 5;

extension type Cents(int value) {
  static Cents zero() => Cents(0);

  int twice() => value * 2;
}
