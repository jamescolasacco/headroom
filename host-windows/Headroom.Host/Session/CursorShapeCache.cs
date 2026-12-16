using Headroom.Host.Capture;

namespace Headroom.Host.Session;

/// <summary>Mirror the viewer's 64 full shapes in wire order. An ID-only reference never refreshes its place.</summary>
internal sealed class CursorShapeCache
{
    private const int Capacity = 64;
    private readonly Queue<uint> _ids = new(Capacity);

    public byte[] Message(CursorShape shape)
    {
        if (_ids.Contains(shape.Id)) return Wire.CursorShapeMessage(shape.Id, 0, 0, 0, 0, null);
        if (_ids.Count == Capacity) _ids.Dequeue();
        _ids.Enqueue(shape.Id);
        return Wire.CursorShapeMessage(shape.Id, shape.Width, shape.Height, shape.HotX, shape.HotY, shape.Rgba);
    }
}
