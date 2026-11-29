using System.Reflection;
using Headroom.Host.Config;
using Headroom.Host.Platform;
using Headroom.Host.Session;
using Headroom.Host.Util;

namespace Headroom.Host.Services;

/// <summary>Tracks connected viewers: keeps the machine awake while anyone is connected, locks on last disconnect if configured.</summary>
public static class SessionManager
{
    private static readonly object Gate = new();
    private static readonly List<ClientSession> Sessions = new();
    /// <summary>One "people" list at a time, so no session gets an older list after a newer one (someone joining as another leaves).</summary>
    private static readonly object PeopleGate = new();
    private static Thread? _powerThread;
    private static readonly AutoResetEvent PowerSignal = new(false);

    public static IReadOnlyList<ClientSession> Active
    {
        get { lock (Gate) return Sessions.ToArray(); }
    }

    /// <summary>
    /// Until when a session in control was congested lately (Environment.TickCount64: each session's own clock starts with
    /// it, so they can't share one): watch streams give way meanwhile (WatchFlow).
    /// </summary>
    private static long _controlCongestedUntilMs;

    /// <summary>A session in control is congested (its bitrate is coming down): watch streams on this computer back off too.</summary>
    public static void NoteControlCongestion()
    {
        lock (Gate) _controlCongestedUntilMs = Environment.TickCount64 + 2000;
    }

    public static bool ControlCongested()
    {
        lock (Gate) return Environment.TickCount64 < _controlCongestedUntilMs;
    }

    public static event Action? Changed;

    public static void Register(ClientSession s)
    {
        if (s.Device?.Id is { } id && id.StartsWith("guest:", StringComparison.Ordinal)) SupportService.Shared.SessionStarted(id);
        ClientSession[] stale;
        lock (Gate)
        {
            // The same viewer again, on a new connection, while its old one still waits out its silence (it dropped
            // without closing: a phone that changed networks mid-drag). What the old one holds is let go, or this
            // one's first moves would drag with it and its first click would only end that drag.
            stale = Sessions.Where(o => o != s && o.Device?.Id is { } d && d == s.Device?.Id).ToArray();
            Sessions.Add(s);
            EnsurePowerThread();
        }
        foreach (var old in stale) old.ReleaseHeldInput();
        PowerSignal.Set();
        // Wake the display if it was asleep (like moving the mouse): the power thread only keeps it on. Asleep, it
        // shows Windows nothing to capture, and the viewer would have no picture to start the stream with.
        Input.InputInjector.Instance.WakeDisplay();
        Changed?.Invoke();
        PeopleChanged();
    }

    public static void Unregister(ClientSession s)
    {
        if (s.Device?.Id is { } id && id.StartsWith("guest:", StringComparison.Ordinal)) SupportService.Shared.SessionEnded(id);
        bool last;
        lock (Gate)
        {
            Sessions.Remove(s);
            last = Sessions.Count == 0;
        }
        PowerSignal.Set();
        Changed?.Invoke();
        PeopleChanged();
        if (last && ConfigStore.Current.LockOnDisconnect)
        {
            Log.Info("session", "last viewer left; locking workstation");
            Input.InputInjector.Instance.LockWorkstation();
        }
    }

    /// <summary>Tells every session who is connected now (the "people" message: each viewer shows who joined and who left).</summary>
    public static void PeopleChanged()
    {
        lock (PeopleGate)
        {
            var all = new List<(ClientSession Session, Person Who)>();
            foreach (var s in Active)
                if (!s.Leaving && s.Person is { } p) all.Add((s, p));
            var people = all.Select(x =>
            {
                var j = x.Who.Json;
                j["id"] = x.Session.Id;
                return j;
            }).ToList();
            foreach (var (s, _) in all) s.SendPeople(people);
        }
    }

    public static void DisconnectDevice(string deviceId)
    {
        foreach (var s in Active.Where(s => s.Device?.Id == deviceId)) s.Disconnect("device revoked");
    }

    /// <summary>What a session may do changed (a guest's rights, or this PC's settings): tell the running sessions.</summary>
    public static void RightsChanged(string? deviceId = null)
    {
        foreach (var s in Active.Where(s => deviceId == null || s.Device?.Id == deviceId)) s.ApplyRights();
        Changed?.Invoke();
    }

    /// <summary>
    /// SetThreadExecutionState is per-thread and lasts until that thread changes it or exits, so a
    /// dedicated long-lived thread owns the "keep awake" request.
    /// </summary>
    private static void EnsurePowerThread()
    {
        if (_powerThread != null) return;
        _powerThread = new Thread(() =>
        {
            bool awake = false;
            while (true)
            {
                PowerSignal.WaitOne(30_000);
                bool want;
                lock (Gate) want = Sessions.Count > 0;
                if (want)
                {
                    // Re-assert periodically. This keeps the display on, but doesn't turn one back on that's already
                    // off (Register wakes it with input).
                    Native.SetThreadExecutionState(Native.ES_CONTINUOUS | Native.ES_SYSTEM_REQUIRED | Native.ES_DISPLAY_REQUIRED);
                    if (!awake) Log.Debug("power", "keeping system and display awake while viewers are connected");
                    awake = true;
                }
                else if (awake)
                {
                    Native.SetThreadExecutionState(Native.ES_CONTINUOUS);
                    awake = false;
                }
            }
        }) { IsBackground = true, Name = "power" };
        _powerThread.Start();
    }
}

public static class HostInfo
{
    public static string Version { get; } = typeof(HostInfo).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion?.Split('+')[0] ?? "0.0.0";

    public static string HostId
    {
        get
        {
            var id = ConfigStore.Current.HostId;
            if (id != null) return id;
            id = Security.AuthService.Base64Url(System.Security.Cryptography.RandomNumberGenerator.GetBytes(12));
            ConfigStore.Update(c => c.HostId ??= id);
            return ConfigStore.Current.HostId!;
        }
    }

    public static string Name => string.IsNullOrWhiteSpace(ConfigStore.Current.DisplayName) ? Environment.MachineName : ConfigStore.Current.DisplayName!;

    public static object Describe() => new
    {
        id = HostId,
        name = Name,
        machine = Environment.MachineName,
        os = "windows",
        osVersion = Environment.OSVersion.Version.ToString(),
        version = Version,
    };
}

/// <summary>
/// Requests privileged actions (Ctrl+Alt+Del) from the Headroom service when the agent itself can't
/// perform them. Implemented over a named pipe in <see cref="Service.HeadroomService"/>.
/// </summary>
public static class ServiceBridge
{
    public const string PipeName = "headroom-service";

    public static bool Available => File.Exists(@"\\.\pipe\" + PipeName);

    public static bool RequestSas()
    {
        try
        {
            using var pipe = new System.IO.Pipes.NamedPipeClientStream(".", PipeName, System.IO.Pipes.PipeDirection.InOut);
            pipe.Connect(500);
            pipe.WriteByte(1); // SAS
            return pipe.ReadByte() == 1;
        }
        catch
        {
            return false;
        }
    }
}
