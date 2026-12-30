namespace Headroom.Host.Capture;

/// <summary>One monitor's pointer. Only the capture thread writes, but a session
/// attaching concurrently needs a consistent snapshot of the position and visibility.</summary>
internal sealed class DesktopCursor
{
    /// <summary>What Windows says of the pointer. <paramref name="Undrawn"/>: it has one but draws none, as nobody uses a
    /// mouse here (the last input was a touch, or no mouse is attached).</summary>
    public readonly record struct Sample(int X, int Y, bool Showing, bool Undrawn = false);

    private readonly object _gate = new();
    // Outside the monitor until the first valid sample. (0, 0) is a real trackpad start point.
    private (int X, int Y, bool Visible) _position = (-1, -1, false);
    public (int X, int Y, bool Visible) Position { get { lock (_gate) return _position; } }

    // Whether the pointer comes apart from the picture (DXGI). Null: not said yet. It isn't until the pointer moves, even
    // for one that has been on the screen all along, so a viewer that just joined would see none; apart is by far the rule.
    private bool? _separate;
    private Sample _sample = new(-1, -1, false);

    /// <summary>A new duplication: DXGI has yet to say.</summary>
    public void Reset() => _separate = null;

    /// <summary>What changed, null for what there's no word of. True when the pointer as viewers see it changed.</summary>
    public bool Update(bool? separate, Sample? sample, int width, int height)
    {
        _separate = separate ?? _separate;
        if (sample is { } s)
            _sample = (uint)s.X < (uint)width && (uint)s.Y < (uint)height ? s : new(-1, -1, false); // Don't relay positions from another monitor.
        // One already drawn into the picture isn't shown a second time. One Windows doesn't draw is in no picture: the
        // person controlling the computer still needs to see it.
        var next = (_sample.X, _sample.Y, _sample.Undrawn || (_sample.Showing && _separate != false));
        if (next == _position) return false;
        lock (_gate) _position = next;
        return true;
    }
}
