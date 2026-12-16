int tax(int value) => value ~/ 10;

int withTax(int value) {
  int complete(int x) => x ~/ 2;
  return value + complete(tax(value));
}
