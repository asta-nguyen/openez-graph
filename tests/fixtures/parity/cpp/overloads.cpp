#include "overloads.h"

int area(void);
int area(int side);
int area(int w, int h = 1);
void log(const char* fmt, ...);
template <typename... Ts> void emit(int level, Ts... args) {}

struct Shape {
  Shape(int w, int h = 2);
  int scale(int by) const;
  int scale(int by, double factor) const;
};

int Shape::scale(int by) const { return by; }

void run(Shape& s) {
  area();
  area(2);
  area(2, 3);
  log("x", 1, 2);
  emit(1, {2, 3}, 4);
  s.scale(/* by */ 2);
}
