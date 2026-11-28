using System.Diagnostics;
using System.Reflection;
using Headroom.Update;
using Microsoft.Win32;

namespace Headroom.Server;

/// <summary>
/// Notification-area icon for the Headroom host, like VNC Server's: shows whether anyone is connected, pops a
/// notification when someone connects or leaves, asks before a guest gets in, shows the Stop bar while anyone is
/// connected, and gives quick actions.
/// </summary>
public sealed class TrayApp : ApplicationContext
{
    private const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private const string RunValue = "Headroom Server";

    private readonly NotifyIcon _tray;
    private readonly Icon _idleIcon, _activeIcon;
    private readonly AdminClient _admin = new();
    private readonly EngineManager _engine = new();
    private readonly System.Windows.Forms.Timer _poll = new() { Interval = 2000 };
    private readonly SynchronizationContext _ui;
    private SettingsWindow? _window;
    private readonly StopBar _stopBar;
    private ServerStatus? _status;
    private Dictionary<string, ViewerInfo> _knownViewers = new();
    private readonly bool _launchedInTray;
    private bool _firstPoll = true;
    private bool _startingEngine;
    private int _offlinePolls;
    private readonly Updater _updater = new(Updater.App.Server);
    private string? _announcedUpdate;

    public TrayApp(bool showWindow)
    {
        _ui = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();
        _launchedInTray = !showWindow;
        _stopBar = new StopBar();
        _idleIcon = LoadIcon("headroom.ico");
        _activeIcon = LoadIcon("headroom-active.ico");
        _tray = new NotifyIcon
        {
            Icon = _idleIcon,
            Text = "Headroom Server",
            Visible = true,
            ContextMenuStrip = new ContextMenuStrip(),
        };
        _tray.ContextMenuStrip.Opening += (_, _) => BuildMenu();
        _tray.MouseClick += (_, e) => { if (e.Button == MouseButtons.Left) ShowWindow("home"); };
        _tray.BalloonTipClicked += (_, _) => ShowWindow("home");
        _poll.Tick += async (_, _) => await PollAsync();
        _poll.Start();
        _ = PollAsync();
        _updater.Changed += s => _ui.Post(_ => UpdateChanged(s), null);
        _updater.Start();
        if (showWindow) ShowWindow("home");
    }

    private static Icon LoadIcon(string name)
    {
        using var s = Assembly.GetExecutingAssembly().GetManifestResourceStream(name)!;
        return new Icon(s, SystemInformation.SmallIconSize);
    }

    // ------------------------------------------------------------------ status

    private async Task PollAsync()
    {
        var st = await _admin.GetStatusAsync();
        if (st == null)
        {
            _status = null;
            _offlinePolls++;
            // User mode: nobody else runs the engine, so we do (unless the service is installed).
            if (!EngineManager.ServiceInstalled && !_startingEngine && !_engine.OwnsEngine && EngineManager.EngineExists)
            {
                _startingEngine = true;
                _engine.StartUserMode();
                _ = Task.Delay(4000).ContinueWith(_ => _startingEngine = false);
            }
            _stopBar.SetViewers(Array.Empty<ViewerInfo>(), "", () => { }, () => { });
            _tray.Icon = _idleIcon;
            _tray.Text = EngineManager.ServiceInstalled ? "Headroom Server — service not running" : "Headroom Server — starting…";
            if (_offlinePolls == 3 && _window is { Visible: true }) _window.ShowOffline();
            return;
        }
        bool wasOffline = _status == null && !_firstPoll;
        _offlinePolls = 0;
        _status = st;

        var ids = st.Viewers.GroupBy(v => v.Id).ToDictionary(g => g.Key, g => g.First());
        if (!_firstPoll && st.NotifyOnConnect)
        {
            foreach (var v in st.Viewers.Where(v => !_knownViewers.ContainsKey(v.Id)))
            {
                var from = string.Join(" · ", new[] { v.Browser, v.Address }.Where(x => !string.IsNullOrEmpty(x)));
                Notify(Title(v.Label, " joined"), $"{(from.Length > 0 ? $"From {from}. " : "")}Click Stop in the bar at the top of the screen to end it.");
            }
            foreach (var (_, v) in _knownViewers.Where(kv => !ids.ContainsKey(kv.Key)))
                Notify(Title(v.Label, " left"), "The remote session ended.");
        }
        else if (_firstPoll && !st.SignedIn && _launchedInTray)
        {
            Notify("Headroom is running", "Click here to sign in, or to let someone connect with a code.");
        }
        _knownViewers = ids;
        _firstPoll = false;
        ShowSupportPrompts(st.SupportRequests);
        _stopBar.SetViewers(st.Viewers, st.HostName, StopFromBar, () => ShowWindow("home"));

        int n = st.Viewers.Count;
        _tray.Icon = n > 0 ? _activeIcon : _idleIcon;
        var text = st.Stopped ? "Headroom Server — stopped" : n switch
        {
            0 => st.Online ? $"Headroom Server — ready ({st.HostName})" : "Headroom Server — connecting to Headroom…",
            1 => $"Headroom — {st.Viewers[0].Label} connected",
            _ => $"Headroom — {n} people connected",
        };
        _tray.Text = text.Length > 127 ? text[..127] : text;
        if (wasOffline && _window is { Visible: true }) _window.Navigate("home", reload: true);
    }

    /// <summary>The Stop bar's button: one session ends; with several, everyone's.</summary>
    private async void StopFromBar()
    {
        if (_status?.Viewers is { Count: 1 } only) await _admin.StopAsync(only[0].Id);
        else await _admin.DisconnectAllAsync();
        await PollAsync();
    }

    private void Notify(string title, string text) => _tray.ShowBalloonTip(5000, title, text, ToolTipIcon.None);

    /// <summary>
    /// A notification's title holds 63 characters: a long name ("username (email)") is shortened, so the end of it
    /// ("joined", "left") still shows.
    /// </summary>
    private static string Title(string label, string end)
    {
        const int max = 63;
        if (label.Length + end.Length <= max) return label + end;
        int cut = max - end.Length - 1;
        if (char.IsHighSurrogate(label[cut - 1])) cut--; // never half an emoji
        return label[..cut] + "…" + end;
    }

    // ------------------------------------------------------------------ updates

    private void UpdateChanged(Updater.State s)
    {
        if (_window is { IsDisposed: false }) _window.SendUpdate(s);
        if (s.Phase != "ready" || s.Version == null || _announcedUpdate == s.Version) return;
        _announcedUpdate = s.Version;
        Notify($"Headroom {s.Version} is ready", "Restart Headroom Server to update: from this icon's menu, or in its window. It takes a few seconds.");
    }

    /// <summary>
    /// Installs the downloaded update: its installer (one Windows prompt: it replaces Program Files and restarts the
    /// service) stops this app, replaces everything and starts it again. If someone is connected, ask first.
    /// </summary>
    public void RestartToUpdate()
    {
        var up = _updater.Now;
        if (up.Phase != "ready" || up.Version == null) return;
        if (!_updater.CanInstallHere)
        {
            // Not installed with install.ps1 (a folder you run it from): get the release by hand.
            Process.Start(new ProcessStartInfo(_updater.ReleasesPage) { UseShellExecute = true });
            return;
        }
        if (_status is { Viewers.Count: > 0 } st)
        {
            var r = MessageBox.Show($"Updating restarts Headroom Server, which ends the session with {string.Join(", ", st.Viewers.Select(v => v.Label))}. They can connect again once it's back, in a few seconds.\n\nRestart and update to {up.Version}?",
                "Headroom Server", MessageBoxButtons.YesNo, MessageBoxIcon.Warning);
            if (r != DialogResult.Yes) return;
        }
        if (!_updater.Install(out var error))
        {
            // No error: "No" at the Windows prompt, so nothing changed.
            if (error != null)
                MessageBox.Show($"Couldn't install the update: {error}\n\nYou can install it by hand from {_updater.ReleasesPage}.", "Headroom Server", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        ExitNow();
    }

    // ------------------------------------------------------------------ guests

    private readonly Dictionary<string, SupportPrompt> _prompts = new();

    /// <summary>
    /// Someone entered your guest code: Accept, View only or Decline, and what else they may do (files and clipboard
    /// start unticked). A prompt closes by itself when its request is answered in the settings window or times out.
    /// </summary>
    private void ShowSupportPrompts(IReadOnlyList<SupportRequest> requests)
    {
        foreach (var (id, prompt) in _prompts.ToArray())
        {
            if (requests.Any(r => r.Id == id)) continue;
            _prompts.Remove(id);
            if (!prompt.IsDisposed) prompt.Dismiss();
        }
        foreach (var r in requests.Where(r => !_prompts.ContainsKey(r.Id)))
        {
            var prompt = new SupportPrompt(r, async (accept, viewOnly, files, clipboard) =>
            {
                await _admin.AnswerSupportAsync(r.Id, accept, viewOnly, files, clipboard);
                await PollAsync();
            });
            _prompts[r.Id] = prompt;
            prompt.Show();
            prompt.Activate();
            System.Media.SystemSounds.Asterisk.Play();
        }
    }

    // ------------------------------------------------------------------ menu

    private void BuildMenu()
    {
        var m = _tray.ContextMenuStrip!;
        m.Items.Clear();
        var st = _status;
        string header = st == null
            ? (EngineManager.ServiceInstalled ? "Service not running" : "Server not running")
            : st.Stopped ? "Stopped — nobody can connect"
            : st.Viewers.Count > 0 ? string.Join(", ", st.Viewers.Select(v => v.Label)) + " connected"
            : st.Online ? "Ready — nobody connected" : "Connecting to Headroom…";
        if (header.Length > 80) header = header[..80] + "…";
        m.Items.Add(new ToolStripMenuItem(header) { Enabled = false });
        var up = _updater.Now;
        if (up.Phase == "ready" && up.Version != null)
            m.Items.Add(new ToolStripMenuItem($"Restart to update to {up.Version}", null, (_, _) => RestartToUpdate()));
        m.Items.Add(new ToolStripSeparator());
        m.Items.Add(new ToolStripMenuItem("Open Headroom Server…", null, (_, _) => ShowWindow("home")) { Font = new Font(m.Font, FontStyle.Bold) });
        m.Items.Add(new ToolStripMenuItem("Let Someone Connect…", null, (_, _) => ShowWindow("connect")) { Enabled = st != null });
        if (st is { Viewers.Count: > 0 })
            m.Items.Add(new ToolStripMenuItem("Stop everyone's session", null, async (_, _) => { await _admin.DisconnectAllAsync(); await PollAsync(); }));

        m.Items.Add(new ToolStripSeparator());
        if (st != null)
        {
            // Stop server / Start server: the engine keeps running (the window still works); stopped, nobody can connect.
            // No administrator permission needed, service or not.
            m.Items.Add(new ToolStripMenuItem(st.Stopped ? "Start server" : "Stop server", null, async (_, _) =>
            {
                await _admin.SetServerAsync(running: _status?.Stopped == true);
                await PollAsync();
            }));
        }
        else if (EngineManager.ServiceInstalled)
        {
            m.Items.Add(new ToolStripMenuItem("Start service", null, async (_, _) =>
            {
                await Task.Run(() => EngineManager.ControlService(true));
                await PollAsync();
            }));
        }
        else
        {
            m.Items.Add(new ToolStripMenuItem("Start server", null, async (_, _) =>
            {
                _engine.StartUserMode();
                await Task.Delay(1500);
                await PollAsync();
            }) { Enabled = EngineManager.EngineExists });
        }
        m.Items.Add(new ToolStripMenuItem("Start with Windows", null, (_, _) => SetAutostart(!AutostartEnabled)) { Checked = AutostartEnabled });
        if (up.Phase != "ready")
        {
            var label = up.Phase switch
            {
                "checking" => "Checking for updates…",
                "downloading" => $"Downloading update… {(int)(up.Progress * 100)}%",
                _ => "Check for updates",
            };
            m.Items.Add(new ToolStripMenuItem(label, null, (_, _) => _updater.Check(userInitiated: true)) { Enabled = up.Phase is not ("checking" or "downloading") });
        }
        m.Items.Add(new ToolStripSeparator());
        m.Items.Add(new ToolStripMenuItem("Exit", null, (_, _) => Exit()));
    }

    public void ShowWindow(string section)
    {
        _ui.Post(_ =>
        {
            if (_window == null || _window.IsDisposed)
                _window = new SettingsWindow(LoadIconLarge(), StartServerFromWindowAsync, _updater, RestartToUpdate);
            _window.Navigate(section);
            if (!_window.Visible) _window.Show();
            if (_window.WindowState == FormWindowState.Minimized) _window.WindowState = FormWindowState.Normal;
            _window.Activate();
        }, null);
    }

    private static Icon LoadIconLarge()
    {
        using var s = Assembly.GetExecutingAssembly().GetManifestResourceStream("headroom.ico")!;
        return new Icon(s, 32, 32);
    }

    private async Task<bool> StartServerFromWindowAsync()
    {
        if (EngineManager.ServiceInstalled) await Task.Run(() => EngineManager.ControlService(true));
        else _engine.StartUserMode();
        for (int i = 0; i < 20; i++)
        {
            await Task.Delay(500);
            if (await _admin.GetStatusAsync() != null) { await PollAsync(); return true; }
        }
        return false;
    }

    // ------------------------------------------------------------------ autostart

    /// <summary>Start with Windows (in the notification area): the per-user Run key.</summary>
    public static bool AutostartEnabled
    {
        get
        {
            using var key = Registry.CurrentUser.OpenSubKey(RunKey);
            return key?.GetValue(RunValue) != null;
        }
    }

    public static void SetAutostart(bool on)
    {
        using var key = Registry.CurrentUser.CreateSubKey(RunKey);
        if (on) key.SetValue(RunValue, $"\"{Environment.ProcessPath}\" --tray");
        else key.DeleteValue(RunValue, throwOnMissingValue: false);
    }

    // ------------------------------------------------------------------ exit

    private void Exit()
    {
        if (_engine.OwnsEngine && _status is { Viewers.Count: > 0 })
        {
            var r = MessageBox.Show("Someone is connected. Exiting stops the server and ends their session. Exit anyway?",
                "Headroom Server", MessageBoxButtons.YesNo, MessageBoxIcon.Warning);
            if (r != DialogResult.Yes) return;
        }
        ExitNow();
    }

    private void ExitNow()
    {
        _poll.Stop();
        _updater.Dispose();
        _tray.Visible = false;
        _engine.Dispose(); // stops a user-mode engine; the service (if any) keeps running
        _window?.CloseForExit();
        _stopBar.Dispose();
        ExitThread();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _tray.Dispose();
            _poll.Dispose();
            _engine.Dispose();
            _stopBar.Dispose();
        }
        base.Dispose(disposing);
    }
}
