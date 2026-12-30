namespace Headroom.Host.Input;

/// <summary>
/// The pointer while a button is held, for apps that keep it in place during a drag.
///
/// Music apps do that with their knobs (Ableton Live, many plug-ins) and 3D apps with their value fields: they read how
/// far each event moved the pointer, then put it back where it was. That works with a mouse, which only says how far it
/// moved. A viewer says where its pointer <i>is</i>: 40 pixels from the knob, every further event counted those 40
/// pixels again, so a small drag ran away, and dragging back kept turning the knob the first way until the viewer's
/// pointer was over it again.
///
/// So while a button is held, the pointer is compared with where our last event left it. Once something else has moved
/// it, the rest of the drag goes the way a mouse's would: from where the pointer is, by as far as the viewer's moved.
/// Pure state (tests/windows-input); InputInjector reads the pointer and sends the events.
/// The same as host-macos' HeldPointer.swift, in whole pixels.
/// </summary>
internal sealed class HeldPointer((int X, int Y) press, (double X, double Y) viewer, double nowMs)
{
    /// <summary>The pointer can trail the event we just sent: where it is counts only once it has had this long. A pointer
    /// that's where we put it is never waited for.</summary>
    public const double SettleMs = 32;
    /// <summary>Between two moves of a pointer the app keeps in place, at a common mouse's rate (125 a second): the app
    /// gets to put it back in between. Moves that arrive meanwhile are taken together.</summary>
    public const double PaceMs = 8;
    private const double Slack = 1.5;

    /// <summary>The app keeps the pointer in place: for the rest of this drag only the viewer's motion counts.</summary>
    public bool Captured { get; private set; }

    private readonly (int X, int Y) _press = press;
    private (int X, int Y) _last = press;
    private double _lastMs = nowMs;
    // Where the viewer has its pointer: may be outside the screen (only the motion counts then).
    private (double X, double Y) _viewer = viewer;
    // Motion not sent yet: a slow finger moves a fraction of a pixel at a time.
    private double _restX, _restY;

    /// <summary>How long to wait before the pointer's position can be used (0: now). It's read again after that.
    /// <paramref name="up"/>: for the button going up, which can follow the last move at once: the app gets the same
    /// moment to put the pointer back.</summary>
    public double Wait((int X, int Y) pointer, double nowMs, bool up = false)
    {
        // A click: nothing moved, so there's nothing for the app to put back.
        if (up && !Captured && _last == _press) return 0;
        double pace = _lastMs + PaceMs - nowMs;
        if ((Captured || up) && pace > 0) return pace;
        if (Captured) return 0;
        // Back where the button went down: that tells even a move of a pixel from no move.
        bool back = pointer == _press && _last != _press;
        if (Distance(pointer, _last) <= Slack && !back) return 0;
        double left = _lastMs + SettleMs - nowMs;
        if (left > 0) return left;
        Captured = true;
        return 0;
    }

    /// <summary>Where to move the pointer for the viewer's next position, once <see cref="Wait"/> says 0 for
    /// <paramref name="pointer"/>. <paramref name="inside"/>: the same position, kept on the screen. Null when there's
    /// nothing to send.</summary>
    public (int X, int Y)? Move((double X, double Y) viewer, (int X, int Y) inside, (int X, int Y) pointer)
    {
        var from = _viewer;
        _viewer = viewer;
        if (!Captured) return inside == _last ? null : inside;
        _restX += viewer.X - from.X;
        _restY += viewer.Y - from.Y;
        int dx = (int)_restX, dy = (int)_restY;
        if (dx == 0 && dy == 0) return null;
        _restX -= dx;
        _restY -= dy;
        return (pointer.X + dx, pointer.Y + dy);
    }

    /// <summary>An event went out that leaves the pointer at <paramref name="p"/>.</summary>
    public void Sent((int X, int Y) p, double nowMs) => (_last, _lastMs) = (p, nowMs);

    private static double Distance((int X, int Y) a, (int X, int Y) b) => Math.Sqrt(Math.Pow(a.X - b.X, 2) + Math.Pow(a.Y - b.Y, 2));
}
