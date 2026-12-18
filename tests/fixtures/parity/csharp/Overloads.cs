namespace Shop;

public static class Ext
{
    public static int Twice(this int value, int by = 2) => value * by;
}

public class Overloads
{
    public Overloads() { }
    public Overloads(int size, string name = "x") { }
    public void Save(object value) { }
    public void Save(object value, System.IO.TextWriter writer) { }
    public void Log(string fmt, params object[] args) { }
    public void Run()
    {
        Save(1);
        Save(1, null);
        Log("x");
        Log("x", 1, 2);
        int n = 3.Twice();
        Ext.Twice(3, by: 4);
    }
}
