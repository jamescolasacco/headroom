namespace Headroom.Host.Session;

/// <summary>
/// A watch stream's flow control (docs/PROTOCOL.md section 7): a session that can't control plays a little behind live, so
/// its frames queue for a moment instead of being skipped. The same rules as the Mac host's WatchFlow.
/// - Frames queue while the oldest one outstanding (handed to the transport, not yet acknowledged) is under 250 ms old: the
///   viewer's delay rides that out, and the bitrate comes down first (<see cref="Congested"/>) rather than the frame rate.
/// - Frames still unsent 500 ms after capture are dropped and the next frame is a keyframe: the viewer is jumping back to
///   live anyway, and sending them would only hold up what's live.
/// - It gives way before the person in control does: congestion counts from 15 ms of queueing on the path (control waits
///   for 25 ms with audio priority, 60 without), from 150 ms of frames outstanding, and whenever a session in control on
///   this computer is congested. It climbs back only after 4 s of calm (control: 2 s).
/// </summary>
public sealed class WatchFlow
{
    public const long QueueLagUs = 250_000;
    public const long DropAfterUs = 500_000;
    public const long CongestedLagUs = 150_000;
    public const double CongestionDelayMs = 15;
    public const long CalmBeforeUpUs = 4_000_000;
    public const int MaxOutstanding = 90;

    private readonly List<(uint FrameId, long CaptureUs)> _outstanding = new();

    /// <summary>Frames handed to the transport and not acknowledged yet, oldest first.</summary>
    public IReadOnlyList<(uint FrameId, long CaptureUs)> Outstanding => _outstanding;

    public void Reset() => _outstanding.Clear();

    public void Sent(uint frameId, long captureUs)
    {
        _outstanding.Add((frameId, captureUs));
        if (_outstanding.Count > MaxOutstanding * 2) _outstanding.RemoveRange(0, _outstanding.Count - MaxOutstanding * 2);
    }

    /// <summary>Acks are cumulative: this frame and everything sent before it arrived.</summary>
    public void Acked(uint frameId)
    {
        int i = _outstanding.FindIndex(f => f.FrameId == frameId);
        if (i < 0)
        {
            _outstanding.RemoveAll(f => (int)(f.FrameId - frameId) <= 0);
            return;
        }
        _outstanding.RemoveRange(0, i + 1);
    }

    public void Dropped(IReadOnlyCollection<uint> ids)
    {
        if (ids.Count == 0) return;
        var gone = new HashSet<uint>(ids);
        _outstanding.RemoveAll(f => gone.Contains(f.FrameId));
    }

    /// <summary>How long the oldest outstanding frame has been on its way (µs; none: 0).</summary>
    public long LagUs(long nowUs) => _outstanding.Count > 0 ? Math.Max(0, nowUs - _outstanding[0].CaptureUs) : 0;

    /// <summary>Another frame may queue behind the ones on their way.</summary>
    public bool CanQueue(long nowUs) => LagUs(nowUs) < QueueLagUs && _outstanding.Count < MaxOutstanding;

    /// <summary>The bitrate should come down (with what the path's queue says, and whether control on this computer is congested).</summary>
    public bool Congested(long nowUs, double queueDelayMs, bool controlCongested) =>
        controlCongested || queueDelayMs > CongestionDelayMs || LagUs(nowUs) > CongestedLagUs;
}
