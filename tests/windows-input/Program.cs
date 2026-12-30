using Headroom.Host.Capture;
using Headroom.Host.Input;
using Headroom.Host.Session;

var shapes = new CursorShapeCache();
void ExpectShape(uint id, bool full)
{
    var shape = new CursorShape { Id = id, Width = 1, Height = 1, HotX = 0, HotY = 0, Rgba = [(byte)id, 2, 3, 255] };
    var message = shapes.Message(shape);
    var wanted = full ? Wire.CursorShapeMessage(id, 1, 1, 0, 0, shape.Rgba) : Wire.CursorShapeMessage(id, 0, 0, 0, 0, null);
    if (!message.SequenceEqual(wanted)) throw new Exception($"Cursor shape {id} expected full={full}");
}
for (uint id = 0; id < 64; id++) ExpectShape(id, true);
ExpectShape(0, false); // An ID-only reference must not promote the oldest shape.
ExpectShape(64, true);
ExpectShape(1, false);
ExpectShape(0, true); // The viewer evicted 0, and now evicts 1.
ExpectShape(1, true);
ExpectShape(0, false);
Console.WriteLine("Windows cursor shape cache passed");

var pointer = new DesktopCursor();
void ExpectCursor(bool? separate, DesktopCursor.Sample? sample, (int X, int Y, bool Visible) wanted)
{
    var before = pointer.Position;
    bool changed = pointer.Update(separate, sample, 800, 600);
    if (pointer.Position != wanted || changed != (before != wanted))
        throw new Exception($"Cursor went from {before} to {pointer.Position}, changed={changed}, expected {wanted}");
}
ExpectCursor(null, null, (-1, -1, false)); // Don't seed the trackpad at the top left.
ExpectCursor(null, new(5, 6, true), (5, 6, true)); // DXGI says nothing until the pointer moves: a viewer that just joined still sees it.
ExpectCursor(true, new(5, 6, true), (5, 6, true));
ExpectCursor(null, new(7, 8, true), (7, 8, true)); // Move on a frame with no DXGI mouse update.
ExpectCursor(null, null, (7, 8, true)); // A failed sample should not flicker.
ExpectCursor(null, new(7, 8, false), (7, 8, false));
ExpectCursor(null, new(7, 8, true), (7, 8, true));
ExpectCursor(null, new(-1, 10, true), (-1, -1, false));
ExpectCursor(null, new(800, 10, true), (-1, -1, false));
ExpectCursor(null, new(799, 599, true), (799, 599, true));
ExpectCursor(false, null, (799, 599, false)); // Drawn into the picture: not a second time.
ExpectCursor(null, new(8, 9, true), (8, 9, false));
ExpectCursor(true, null, (8, 9, true));
ExpectCursor(false, new(8, 9, false, Undrawn: true), (8, 9, true)); // Windows draws none: touch was used last, or no mouse.
ExpectCursor(null, new(900, 9, false, Undrawn: true), (-1, -1, false));
ExpectCursor(null, new(8, 9, true), (8, 9, false));
pointer.Reset(); // A new duplication has yet to say; the pointer comes back with the next sample.
ExpectCursor(null, new(8, 9, true), (8, 9, true));
Console.WriteLine("Windows cursor visibility and sampling passed");
HeldPointerTests.Run();
if (args.Contains("--cursor-only")) return;

var queue = new InputQueue(8);
var actual = new List<string>();
var expected = new List<string>();
void Put(string text, bool move = false) => queue.Post(() => actual.Add(text), move);
var drain = Task.Run(() =>
{
    for (var i = 0; i < 1000; i++)
    {
        while (actual.Count == 0 || actual[^1] != "end " + i) queue.Take()();
    }
});
for (int i = 0; i < 1000; i++)
{
    // Timing can determine how many intermediate moves survive. The final position
    // before every non-move event must be exact.
    foreach (var action in new[] { "down", "wheel", "relative", "up" })
    {
        for (int x = 0; x < 20; x++) Put($"move {i} {action} {x}", true);
        Put(action);
        expected.Add($"move {i} {action} 19");
        expected.Add(action);
    }
    Put("end " + i);
}
await drain.WaitAsync(TimeSpan.FromSeconds(30));
var pairs = new List<string>();
for (int i = 0; i < actual.Count; i++)
{
    if (actual[i] is "down" or "wheel" or "relative" or "up")
        pairs.AddRange([actual[i - 1], actual[i]]);
}
if (!pairs.SequenceEqual(expected)) throw new Exception("Input ordering or delivery failed");
var burst = new InputQueue(2);
for (int i = 0; i < 10000; i++) { int x = i; burst.Post(() => actual.Add(x.ToString()), true); }
burst.Post(() => actual.Add("button up"));
burst.Take()();
burst.Take()();
if (actual[^2] != "9999" || actual[^1] != "button up") throw new Exception("Move burst lost its endpoint");
Console.WriteLine("Windows input queue: 80,000 moves interleaved with 4,000 actions passed");

foreach (var nx in new[] { 0d, 0.5, 1 })
foreach (var scale in new[] { 0.05, 1, 12 })
{
    var (a, b, y) = TouchPinch.Positions(-2560, -50, 2560, 1440, nx, 1, 1.5, scale);
    if (a < -2560 || b >= 0 || a >= b || y != 1389) throw new Exception("Off-monitor touch");
}
await AudioPriorityTests.Run();
WatchFlowTests.Run();
EncoderTeardownTest.Run();
await DesktopInputTest.Run();
