using Headroom.Host.Input;

/// <summary>Drags in apps that keep the pointer in place (knobs), and in those that leave it alone. The same cases as
/// host-macos' HeldPointerTests.</summary>
internal static class HeldPointerTests
{
    private static readonly (int X, int Y) Start = (500, 400);

    // The button goes down at Start, then the viewer's pointer goes to each of `path`. The app sees each event 2 ms after it's sent.
    private static (List<(int X, int Y)> Seen, bool Captured) Drag(IEnumerable<(double X, double Y)> path, double everyMs, Func<(int X, int Y), (int X, int Y)?>? app = null)
    {
        var held = new HeldPointer(Start, Start, 0);
        var changes = new List<(double Ms, (int X, int Y) To)> { (-1000, Start) };
        var seen = new List<(int X, int Y)>();
        double now = 40, due = now;
        void Settle(bool up, out (int X, int Y) at)
        {
            while (true)
            {
                at = changes.Where(c => c.Ms <= now).MaxBy(c => c.Ms).To;
                double ms = held.Wait(at, now, up);
                if (ms <= 0) return;
                now += held.Captured ? ms : Math.Min(ms, 1);
            }
        }
        foreach (var to in path)
        {
            now = Math.Max(now, due);
            due += everyMs;
            Settle(false, out var pointer);
            if (held.Move(to, ((int)Math.Floor(to.X), (int)Math.Floor(to.Y)), pointer) is not { } next) continue;
            seen.Add(next);
            changes.Add((now + 0.5, next));
            if (app?.Invoke(next) is { } moved) changes.Add((now + 2, moved));
            held.Sent(next, now);
        }
        Settle(true, out _);
        return (seen, held.Captured);
    }

    private static IEnumerable<(double X, double Y)> Path(params (int N, double Dx, double Dy)[] legs)
    {
        (double X, double Y) p = Start;
        foreach (var (n, dx, dy) in legs)
            for (int i = 0; i < n; i++) yield return p = (p.X + dx, p.Y + dy);
    }

    private static void Expect(bool ok, string what) { if (!ok) throw new Exception("Held pointer: " + what); }

    public static void Run()
    {
        static (int X, int Y)? Knob((int X, int Y) _) => Start;
        int Turned(List<(int X, int Y)> seen) => seen.Sum(p => Start.Y - p.Y);
        foreach (double every in new[] { 4, 8.3, 16.7, 33 })
        {
            var knob = Drag(Path((30, 0, -2)), every, Knob);
            Expect(knob.Captured && Turned(knob.Seen) == 60, $"a knob dragged 60 up turned {Turned(knob.Seen)} (a move every {every} ms)");
            var way = Path((40, 2, 1), (10, -3, 0)).ToList();
            var drag = Drag(way, every);
            Expect(!drag.Captured && drag.Seen.SequenceEqual(way.Select(p => ((int)p.X, (int)p.Y))), $"an ordinary drag went elsewhere (a move every {every} ms)");
        }
        var back = Drag(Path((20, 0, -3), (20, 0, 3)), 16.7, Knob);
        Expect(Turned(back.Seen) == 0 && back.Seen.TakeLast(18).All(p => p.Y >= Start.Y), $"dragged there and back it ended at {Turned(back.Seen)}");
        var slow = Drag(Path((100, 0, -0.3)), 16.7, Knob);
        Expect(Math.Abs(Turned(slow.Seen) - 30) <= 2, $"a slow drag of 30 turned {Turned(slow.Seen)}");
        var flick = Drag([(500, 390)], 8, Knob);
        Expect(flick.Captured && Turned(flick.Seen) == 10, "a quick flick");
        Expect(!Drag([], 8).Captured, "a click");
        // Pressed and let go before the pointer has got there.
        var click = new HeldPointer(Start, Start, 0);
        Expect(click.Wait((100, 100), 0.1, up: true) == 0 && click.Wait((100, 100), 100, up: true) == 0 && !click.Captured, "a click right after a move");
        Console.WriteLine("Windows drags in apps that keep the pointer in place passed");
    }
}
