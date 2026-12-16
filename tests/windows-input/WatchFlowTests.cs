using Headroom.Host.Session;

// A watch stream's flow control (WatchFlow; docs/PROTOCOL.md section 7): a session that can't control plays a little behind
// live, so its frames queue for a moment rather than being skipped, and it gives way before control does. The Mac host's
// tests of the same rules (host-macos/Tests/HeadroomKitTests/WatchFlowTests.swift), with its numbers.
internal static class WatchFlowTests
{
    internal static void Run()
    {
        FramesQueueWhileTheOldestOutstandingIsYoung();
        AcksAcrossTheWrap();
        DroppedFramesStopCounting();
        ItGivesWayBeforeControlDoes();
        TheTimedCursorMessage();
        Console.WriteLine("Windows watch stream: queueing, acks across the wrap, drops, giving way first and the timed cursor passed");
    }

    private static void Check(bool ok, string what)
    {
        if (!ok) throw new Exception("Watch stream: " + what);
    }

    private static void FramesQueueWhileTheOldestOutstandingIsYoung()
    {
        var f = new WatchFlow();
        Check(f.CanQueue(1_000_000) && f.LagUs(1_000_000) == 0, "nothing on its way: no lag, frames queue");
        // Frames at 60 fps, none acknowledged yet (a busy path): they queue for up to 250 ms.
        for (int i = 0; i < 15; i++) f.Sent((uint)i, 1_000_000 + i * 16_667L);
        Check(f.CanQueue(1_000_000 + 249_000), "under a quarter second behind: frames still queue");
        Check(!f.CanQueue(1_000_000 + 251_000), "a quarter second behind: the frame rate gives way now");
        // An ack is cumulative: everything up to it arrived.
        f.Acked(9);
        Check(f.Outstanding.Count == 5, $"an ack is cumulative ({f.Outstanding.Count} outstanding)");
        Check(f.LagUs(1_000_000 + 251_000) == 251_000 - 10 * 16_667, $"the lag is the oldest outstanding frame's ({f.LagUs(1_000_000 + 251_000)})");
        Check(f.CanQueue(1_000_000 + 251_000), "acknowledged: frames queue again");
    }

    private static void AcksAcrossTheWrap()
    {
        var f = new WatchFlow();
        f.Sent(uint.MaxValue - 1, 0);
        f.Sent(uint.MaxValue, 1);
        f.Sent(0, 2);
        f.Sent(1, 3);
        f.Acked(0);
        Check(f.Outstanding.Select(o => o.FrameId).SequenceEqual(new uint[] { 1 }), "an ack across the wrap");
        // An ack for a frame it never saw (dropped meanwhile) still clears everything before it.
        f.Sent(5, 4);
        f.Acked(3);
        Check(f.Outstanding.Select(o => o.FrameId).SequenceEqual(new uint[] { 5 }), "an ack for a frame it never saw");
    }

    private static void DroppedFramesStopCounting()
    {
        var f = new WatchFlow();
        for (int i = 0; i < 5; i++) f.Sent((uint)i, i * 10_000L);
        f.Dropped(new uint[] { 2, 3, 4 });
        Check(f.Outstanding.Select(o => o.FrameId).SequenceEqual(new uint[] { 0, 1 }), "dropped frames stop counting");
        f.Reset();
        Check(f.Outstanding.Count == 0, "reset");
    }

    private static void ItGivesWayBeforeControlDoes()
    {
        var f = new WatchFlow();
        // 20 ms of queueing on the path: control (25 ms with audio priority) waits; a watch stream backs off.
        Check(f.Congested(0, 20, false), "20 ms queued on the path: a watch stream backs off");
        Check(!f.Congested(0, 10, false), "10 ms queued on the path: not yet");
        // A session in control on this computer is congested: back off whatever the path says.
        Check(f.Congested(0, 0, true), "a session in control is congested: back off");
        // Its own frames waiting 150 ms: the bitrate comes down before the frame rate has to.
        f.Sent(1, 0);
        Check(!f.Congested(140_000, 0, false), "a frame 140 ms on its way: not yet");
        Check(f.Congested(160_000, 0, false), "a frame 160 ms on its way: the bitrate comes down");
        Check(WatchFlow.CongestionDelayMs < ClientSession.CongestionDelayMs(true), "a watch stream backs off before control with audio priority");
    }

    private static void TheTimedCursorMessage()
    {
        // Byte for byte as the Mac host's (and what web/js/protocol.js reads).
        var b = Wire.CursorTimed(-5, 1080, true, 0xDEADBEEF, 1_234_567_890_123);
        Check(b.SequenceEqual(new byte[]
        {
            0x06, 0x01, 0x00, 0x00, 0xEF, 0xBE, 0xAD, 0xDE, 0xFB, 0xFF, 0xFF, 0xFF, 0x38, 0x04, 0x00, 0x00,
            0xCB, 0x04, 0xFB, 0x71, 0x1F, 0x01, 0x00, 0x00,
        }), "timed cursor layout");
        Check(Wire.CursorTimed(0, 0, false, 0, 0)[1] == 0, "a hidden cursor's flags");
    }
}
