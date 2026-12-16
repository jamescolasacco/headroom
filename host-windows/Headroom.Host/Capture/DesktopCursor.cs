namespace Headroom.Host.Capture;

/// <summary>One monitor's DXGI cursor. Only the capture thread writes, but a session
/// attaching concurrently needs a consistent snapshot of the position and visibility.</summary>
internal sealed class DesktopCursor
{
    private readonly object _gate = new();
    // Outside the monitor until the first valid sample. (0, 0) is a real trackpad start point.
    private (int X, int Y, bool Visible) _position = (-1, -1, false);
    public (int X, int Y, bool Visible) Position { get { lock (_gate) return _position; } }
    private bool _separate;

    // A missing DXGI update keeps the previous decision. A Windows sample alone can
    // never turn on an overlay if the cursor is already composited into the video.
    public bool Update(bool? separate, (int X, int Y, bool Showing)? sample, int width, int height)
    {
        _separate = separate ?? _separate;
        var next = _position;
        if (sample is { } s)
        {
            if ((uint)s.X < (uint)width && (uint)s.Y < (uint)height)
                next = (s.X, s.Y, s.Showing);
            else
                next = (-1, -1, false); // Don't relay positions from another monitor.
        }
        next.Visible &= _separate;
        if (next == _position) return false;
        lock (_gate) _position = next;
        return true;
    }
}
