package shop;

public class Overloads {
  public Overloads() {}
  public Overloads(int size, String... tags) {}
  void save(Object value) {}
  void save(Object value, Appendable out) {}
  void log(String fmt, Object... args) {}
  void own(Overloads this, int a) {}
  void run() {
    save(1);
    save(1, /* to */ null);
    log("x");
    log("x", 1, 2);
    this.own(3);
    helper(save2(), new int[] {1, 2});
  }
}
