import 'package:shop/util/money.dart';
import 'util/strings.dart';
import 'util/util.dart' as u;
import 'dart:math';

class Point {
  final int x;
  Point(this.x);

  Point.origin() : x = 0;

  factory Point.clamped(int x) {
    return Point(max(0, x));
  }

  int scale(int k) => x * k;

  int doubled() {
    return scale(2);
  }
}

mixin Logger {
  void log(String message) {
    print(message);
  }
}

class Cart with Logger {
  final items = <int>[];

  void add(int item) {
    items.add(item);
    this.log('added');
    total();
  }

  int total() => roundTotal(Money.sum(items));
}

class Timer {
  void reset() {}
}

class Counter {
  void reset() {}
}

void checkout(Timer timer, dynamic done) {
  final cart = Cart();
  cart.add(1);
  Point.clamped(3).doubled();
  timer.reset();
  print('Check Out'.slug());
  u.tax(10);
  Cents.zero().twice();
  done.complete();
  Uri.parse('https://example.com');
  Uri();
}
