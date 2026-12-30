using System.Runtime.InteropServices;
using Headroom.Host.Platform;
using Headroom.Host.Util;
using SharpGen.Runtime;
using Vortice.Direct3D;
using Vortice.Direct3D11;
using Vortice.DXGI;

namespace Headroom.Host.Capture;

public sealed class CursorShape
{
    public required uint Id { get; init; }          // content hash, lets clients cache shapes
    public required int Width { get; init; }
    public required int Height { get; init; }
    public required int HotX { get; init; }
    public required int HotY { get; init; }
    public required byte[] Rgba { get; init; }
}

public enum CaptureStatus { Starting, Ok, SecureDesktop, Unavailable }

/// <summary>
/// DXGI Desktop Duplication of a single monitor. One instance per monitor, shared by every viewer
/// (ref-counted through <see cref="CaptureHub"/>).
///
/// Threading/devices: AcquireNextFrame holds its D3D11 device's lock while it waits for the next desktop
/// update, which stalls any encoder sharing that device (measured 40+ ms per frame on NVIDIA). So duplication
/// runs on a private capture device; every new image is copied into a keyed-mutex shared texture that the
/// shared "work" device (<see cref="Gpu"/>: conversion + hardware encode) opens. Consumers read it via
/// <see cref="WithLatest"/>, which takes the keyed mutex so GPU work on the two devices is ordered.
/// </summary>
public sealed class CaptureSource : IDisposable
{
    private const int DXGI_ERROR_WAIT_TIMEOUT = unchecked((int)0x887A0027);
    private const int DXGI_ERROR_ACCESS_LOST = unchecked((int)0x887A0026);
    private const int DXGI_ERROR_INVALID_CALL = unchecked((int)0x887A0001);
    private const int DXGI_ERROR_UNSUPPORTED = unchecked((int)0x887A0004);
    private const int DXGI_ERROR_SESSION_DISCONNECTED = unchecked((int)0x887A0028);
    private const int DXGI_ERROR_NOT_CURRENTLY_AVAILABLE = unchecked((int)0x887A0022);
    private const int DXGI_ERROR_DEVICE_REMOVED = unchecked((int)0x887A0005);
    private const int DXGI_ERROR_DEVICE_RESET = unchecked((int)0x887A0007);
    private const int E_ACCESSDENIED = unchecked((int)0x80070005);
    private const int WAIT_TIMEOUT = 0x102;

    /// <summary>
    /// How long a new duplication may go without a picture before the stream starts on a black one. Windows draws
    /// nothing while the display is off (power saving), so no frame comes until it's back on; a working display
    /// delivers its first frame at once.
    /// </summary>
    private const int FirstImageTimeoutMs = 2000;

    private readonly Thread _thread;
    private volatile bool _stop;
    private readonly object _subGate = new();
    private readonly List<AutoResetEvent> _frameSignals = new();
    private readonly object _latestGate = new();

    // capture-side (private device, only touched by the capture thread)
    private ID3D11Device? _capDevice;
    private ID3D11DeviceContext? _capContext;
    private long _capLuid;
    private IDXGIOutputDuplication? _dup;
    private ID3D11Texture2D? _capShared;
    private IDXGIKeyedMutex? _capMutex;
    private long _duplicatingSince;
    private uint _modeWidth, _modeHeight;

    // work-side (shared GpuDevice)
    private ID3D11Texture2D? _workShared;
    private IDXGIKeyedMutex? _workMutex;
    private int _texWidth, _texHeight;

    public MonitorInfo Monitor { get; private set; }
    /// <summary>The shared work device (conversion + encoding) on the monitor's adapter.</summary>
    public GpuDevice? Gpu { get; private set; }
    public long FrameVersion => Interlocked.Read(ref _frameVersion);
    private long _frameVersion;
    /// <summary>
    /// When the screen first looked like the latest picture: DXGI's present time, a QueryPerformanceCounter value, as
    /// Stopwatch timestamps are (the sound's capture times are on the same counter). Read it with <see cref="FrameVersion"/>
    /// inside <see cref="WithLatest"/>, so the two belong to the picture converted.
    /// </summary>
    public long FrameCapturedTicks => Interlocked.Read(ref _frameCapturedTicks);
    private long _frameCapturedTicks;
    /// <summary>Bumped whenever the shared texture is recreated (size/format/device change).</summary>
    public long Generation => Interlocked.Read(ref _generation);
    private long _generation;
    public int TextureWidth => _texWidth;
    public int TextureHeight => _texHeight;
    public int Rotation { get; private set; }
    public CaptureStatus Status { get; private set; } = CaptureStatus.Starting;
    /// <summary>Why the capture is unavailable, in words for the viewer (null when there's nothing to add).</summary>
    public string? StatusDetail { get; private set; }
    public bool HasImage => _workShared != null && FrameVersion > 0;

    // Cursor state (desktop coordinates relative to the monitor's top-left).
    private readonly DesktopCursor _cursor = new();
    internal (int X, int Y, bool Visible) Cursor => _cursor.Position;
    public int CursorX => Cursor.X;
    public int CursorY => Cursor.Y;
    public bool CursorVisible => Cursor.Visible;
    private volatile CursorShape? _shape;
    public CursorShape? Shape => _shape;
    public event Action<CaptureSource>? CursorMoved;
    public event Action<CaptureSource, CursorShape>? CursorShapeChanged;
    public event Action<CaptureSource, CaptureStatus>? StatusChanged;

    public CaptureSource(MonitorInfo monitor)
    {
        Monitor = monitor;
        _thread = new Thread(Run) { IsBackground = true, Name = $"capture {monitor.Id}", Priority = ThreadPriority.AboveNormal };
        _thread.Start();
    }

    public AutoResetEvent Subscribe()
    {
        var ev = new AutoResetEvent(true);
        lock (_subGate) _frameSignals.Add(ev);
        return ev;
    }

    public void Unsubscribe(AutoResetEvent ev)
    {
        lock (_subGate) _frameSignals.Remove(ev);
        ev.Dispose();
    }

    private void SignalFrame()
    {
        lock (_subGate)
            foreach (var ev in _frameSignals) ev.Set();
    }

    /// <summary>
    /// Runs <paramref name="action"/> with the newest desktop texture (on <see cref="Gpu"/>) while holding the
    /// keyed mutex. Returns false if no image is available or the texture is busy longer than the timeout.
    /// </summary>
    public bool WithLatest(Action<ID3D11Texture2D> action, int timeoutMs = 50)
    {
        lock (_latestGate)
        {
            if (_workShared == null || _workMutex == null) return false;
            int r = KeyedMutex.Acquire(_workMutex, 0, (uint)timeoutMs);
            if (r != 0) return false;
            try { action(_workShared); }
            finally { _workMutex.ReleaseSync(0); }
            return true;
        }
    }

    private void SetStatus(CaptureStatus s, string? detail = null)
    {
        if (Status == s && StatusDetail == detail) return;
        StatusDetail = detail;
        Status = s;
        Log.Info("capture", $"{Monitor.Id}: {s}{(detail != null ? $" ({detail})" : "")}");
        StatusChanged?.Invoke(this, s);
        SignalFrame();
    }

    private void Run()
    {
        uint taskIndex = 0;
        var mmcss = Native.AvSetMmThreadCharacteristicsW("Capture", ref taskIndex);
        var desktop = new InputDesktopFollower();
        desktop.Sync();
        long lastDesktopCheck = 0;
        int failures = 0;

        while (!_stop)
        {
            try
            {
                if (_dup == null)
                {
                    desktop.Sync();
                    if (!TryCreateDuplication(out int hr, out string? missing))
                    {
                        // E_ACCESSDENIED while the secure desktop (UAC / lock screen) is up and we're not SYSTEM.
                        // A display that isn't there at all says so, whichever desktop is showing.
                        bool secure = missing == null && (hr == E_ACCESSDENIED || desktop.Blocked ||
                                      (InputDesktopFollower.QueryInputDesktopName() is { } n && !n.Equals("Default", StringComparison.OrdinalIgnoreCase)));
                        SetStatus(secure ? CaptureStatus.SecureDesktop : CaptureStatus.Unavailable, secure ? null : missing);
                        failures++;
                        Thread.Sleep(Math.Min(1000, 100 * failures));
                        continue;
                    }
                    failures = 0;
                    _duplicatingSince = Environment.TickCount64;
                    SetStatus(CaptureStatus.Ok);
                }

                // Desktop switches (UAC, lock screen) normally surface as ACCESS_LOST, but check explicitly too.
                if (Environment.TickCount64 - lastDesktopCheck > 500)
                {
                    lastDesktopCheck = Environment.TickCount64;
                    if (desktop.Sync()) { ResetDuplication(); continue; }
                }

                var result = _dup!.AcquireNextFrame(100, out var info, out var resource);
                if (result.Code == DXGI_ERROR_WAIT_TIMEOUT)
                {
                    UpdateCursorPosition(null);
                    BlankIfNoImageYet();
                    continue;
                }
                if (result.Code == DXGI_ERROR_ACCESS_LOST || result.Code == DXGI_ERROR_INVALID_CALL)
                {
                    ResetDuplication();
                    continue;
                }
                if (result.Code == DXGI_ERROR_DEVICE_REMOVED || result.Code == DXGI_ERROR_DEVICE_RESET)
                    throw new SharpGenException(result);
                if (result.Failure)
                {
                    Log.Warn("capture", $"{Monitor.Id}: AcquireNextFrame failed 0x{result.Code:X8}");
                    ResetDuplication();
                    Thread.Sleep(50);
                    continue;
                }

                bool newImage = false, missed = false;
                try
                {
                    // Publish cursor changes before the texture copy can wait on the encoder.
                    // PointerPosition is valid only on a mouse update. Sample Windows even
                    // for composited cursors so the trackpad gets a real starting position.
                    UpdateCursorPosition(info.LastMouseUpdateTime != 0 ? info.PointerPosition.Visible : null);
                    if (info.PointerShapeBufferSize > 0) ReadPointerShape(info.PointerShapeBufferSize);
                    if (info.LastPresentTime != 0 && resource != null)
                    {
                        using var tex = resource.QueryInterface<ID3D11Texture2D>();
                        newImage = CopyToShared(tex, (long)info.LastPresentTime);
                        missed = !newImage;
                    }
                }
                finally
                {
                    resource?.Dispose();
                    _dup.ReleaseFrame();
                }
                // DXGI hands over a change once: this one would show only with the next, which on a still screen may be
                // minutes away. A new duplication starts with the whole screen as it is now.
                if (missed)
                {
                    Log.Debug("capture", $"{Monitor.Id}: a picture couldn't be handed over in time; taking the screen again");
                    ResetDuplication();
                    continue;
                }
                if (newImage) SignalFrame(); // (CopyToShared bumped the version)
                else BlankIfNoImageYet(); // e.g. only the pointer moved
            }
            catch (SharpGenException ex) when (ex.ResultCode.Code == DXGI_ERROR_DEVICE_REMOVED || ex.ResultCode.Code == DXGI_ERROR_DEVICE_RESET)
            {
                Log.Error("capture", $"{Monitor.Id}: GPU device lost (driver update/TDR); recreating");
                ResetDuplication();
                DestroyDevices();
                if (Gpu != null) GpuDevice.Invalidate(Gpu);
                Gpu = null;
                Thread.Sleep(500);
            }
            catch (Exception ex)
            {
                Log.Error("capture", $"{Monitor.Id}: capture loop error", ex);
                ResetDuplication();
                Thread.Sleep(250);
            }
        }

        ResetDuplication();
        DestroyDevices();
        if (mmcss != 0) Native.AvRevertMmThreadCharacteristics(mmcss);
    }

    /// <summary><paramref name="missing"/> says why when the display isn't in Windows' list at all.</summary>
    private bool TryCreateDuplication(out int hr, out string? missing)
    {
        hr = 0;
        missing = null;
        // Re-resolve the monitor every time: resolution, rotation or adapter may have changed.
        var displays = Displays.Enumerate();
        var current = displays.FirstOrDefault(m => m.Id.Equals(Monitor.Id, StringComparison.OrdinalIgnoreCase));
        if (current == null)
        {
            // Turned off or unplugged. A monitor switched off at its button often leaves the list (over DisplayPort
            // it's as good as unplugged); keep trying, as it normally comes back under the same name.
            hr = DXGI_ERROR_UNSUPPORTED;
            missing = displays.Count == 0 ? Displays.NoneConnected : Displays.Disconnected;
            return false;
        }
        Monitor = current;

        using var factory = DXGI.CreateDXGIFactory1<IDXGIFactory1>();
        if (factory.EnumAdapters1((uint)current.AdapterIndex, out var adapter).Failure) return false;
        IDXGIOutput? output = null;
        try
        {
            if (adapter.EnumOutputs((uint)current.OutputIndex, out output).Failure) return false;
            if (!output.Description.DeviceName.Equals(current.Id, StringComparison.OrdinalIgnoreCase)) return false;
            long luid = adapter.Description1.Luid;

            if (_capDevice == null || _capLuid != luid)
            {
                DestroyDevices();
                var levels = new[] { FeatureLevel.Level_11_1, FeatureLevel.Level_11_0, FeatureLevel.Level_10_1 };
                D3D11.D3D11CreateDevice(adapter, DriverType.Unknown, DeviceCreationFlags.BgraSupport, levels,
                    out ID3D11Device? dev, out ID3D11DeviceContext? ctx).CheckError();
                _capDevice = dev;
                _capContext = ctx;
                _capLuid = luid;
            }
            if (Gpu == null || Gpu.Luid != luid || Gpu.IsRemoved)
            {
                // GpuDevice.Get takes ownership of the adapter reference it's given.
                factory.EnumAdapters1((uint)current.AdapterIndex, out var adapterForWork).CheckError();
                Gpu = GpuDevice.Get(adapterForWork);
                ReleaseShared();
            }

            try
            {
                // DuplicateOutput1 lets DWM hand us BGRA even for HDR/advanced-color desktops.
                using var output5 = output.QueryInterfaceOrNull<IDXGIOutput5>();
                if (output5 != null)
                    _dup = output5.DuplicateOutput1(_capDevice, new[] { Format.B8G8R8A8_UNorm });
                else
                {
                    using var output1 = output.QueryInterface<IDXGIOutput1>();
                    _dup = output1.DuplicateOutput(_capDevice);
                }
            }
            catch (SharpGenException ex)
            {
                hr = ex.ResultCode.Code;
                // A reset or removed GPU (driver update, TDR) fails every duplication made on the old device. The capture
                // loop's handler recreates the devices; returning false here would retry on the dead one forever.
                if (hr == DXGI_ERROR_DEVICE_REMOVED || hr == DXGI_ERROR_DEVICE_RESET) throw;
                if (hr == DXGI_ERROR_UNSUPPORTED)
                {
                    using var output1 = output.QueryInterface<IDXGIOutput1>();
                    _dup = output1.DuplicateOutput(_capDevice);
                }
                else
                {
                    if (hr != E_ACCESSDENIED && hr != DXGI_ERROR_NOT_CURRENTLY_AVAILABLE && hr != DXGI_ERROR_SESSION_DISCONNECTED)
                        Log.Warn("capture", $"{Monitor.Id}: DuplicateOutput failed 0x{hr:X8}");
                    return false;
                }
            }

            var desc = _dup.Description;
            // Desktop images come in the mode's (scan-out) size: the size of a black stand-in, if one is needed.
            _modeWidth = (uint)desc.ModeDescription.Width;
            _modeHeight = (uint)desc.ModeDescription.Height;
            Rotation = desc.Rotation switch
            {
                ModeRotation.Rotate90 => 90,
                ModeRotation.Rotate180 => 180,
                ModeRotation.Rotate270 => 270,
                _ => 0,
            };
            Log.Info("capture", $"{Monitor.Id} ({Monitor.Name}) duplicating {desc.ModeDescription.Width}x{desc.ModeDescription.Height} " +
                                $"{desc.ModeDescription.Format} rot={Rotation} on '{Gpu!.AdapterName}'");
            return true;
        }
        finally
        {
            output?.Dispose();
            adapter.Dispose();
        }
    }

    private void ResetDuplication()
    {
        try { _dup?.Dispose(); } catch { }
        _dup = null;
        _cursor.Reset();
    }

    private void ReleaseShared()
    {
        lock (_latestGate)
        {
            _workMutex?.Dispose(); _workMutex = null;
            _workShared?.Dispose(); _workShared = null;
        }
        _capMutex?.Dispose(); _capMutex = null;
        _capShared?.Dispose(); _capShared = null;
        _texWidth = _texHeight = 0;
    }

    private void DestroyDevices()
    {
        ReleaseShared();
        _capContext?.Dispose(); _capContext = null;
        _capDevice?.Dispose(); _capDevice = null;
        _capLuid = 0;
    }

    /// <summary>(Re)creates the shared texture for images of this size, bumping <see cref="Generation"/> when it does.</summary>
    private void EnsureShared(uint width, uint height)
    {
        if (_capShared != null && _texWidth == (int)width && _texHeight == (int)height) return;
        ReleaseShared();
        _capShared = _capDevice!.CreateTexture2D(new Texture2DDescription
        {
            Width = width,
            Height = height,
            MipLevels = 1,
            ArraySize = 1,
            Format = Format.B8G8R8A8_UNorm,
            SampleDescription = new SampleDescription(1, 0),
            Usage = ResourceUsage.Default,
            BindFlags = BindFlags.ShaderResource | BindFlags.RenderTarget,
            CPUAccessFlags = CpuAccessFlags.None,
            MiscFlags = ResourceOptionFlags.SharedKeyedMutex,
        });
        _capMutex = _capShared.QueryInterface<IDXGIKeyedMutex>();
        using (var res = _capShared.QueryInterface<IDXGIResource>())
        {
            var handle = res.SharedHandle;
            var gpu = Gpu!;
            gpu.Lock();
            try
            {
                var opened = gpu.Device.OpenSharedResource<ID3D11Texture2D>(handle);
                lock (_latestGate)
                {
                    _workShared = opened;
                    _workMutex = opened.QueryInterface<IDXGIKeyedMutex>();
                }
            }
            finally { gpu.Unlock(); }
        }
        _texWidth = (int)width;
        _texHeight = (int)height;
        Interlocked.Increment(ref _generation);
    }

    private bool CopyToShared(ID3D11Texture2D src, long presentTicks)
    {
        var d = src.Description;
        EnsureShared(d.Width, d.Height);
        if (KeyedMutex.Acquire(_capMutex!, 0, 100) != 0) return false; // a consumer is stuck; drop this frame
        try
        {
            _capContext!.CopyResource(_capShared, src);
            // In the same hold as the picture, so a consumer (WithLatest) reads the version (and time) of what it converts.
            Interlocked.Exchange(ref _frameCapturedTicks, presentTicks != 0 ? presentTicks : System.Diagnostics.Stopwatch.GetTimestamp());
            Interlocked.Increment(ref _frameVersion);
        }
        finally { _capMutex!.ReleaseSync(0); }
        return true;
    }

    /// <summary>
    /// Starts the stream on a black picture when the display has shown nothing since duplication began (see
    /// <see cref="FirstImageTimeoutMs"/>). Without an image there's no keyframe or decoder config, so the viewer would
    /// wait on "Starting stream…" for as long as the display sleeps. With one the stream starts, the first input the
    /// viewer sends wakes the display, and real frames replace the black as soon as there are any.
    /// </summary>
    private void BlankIfNoImageYet()
    {
        if (HasImage || _modeWidth == 0 || _modeHeight == 0) return;
        if (Environment.TickCount64 - _duplicatingSince < FirstImageTimeoutMs) return;
        EnsureShared(_modeWidth, _modeHeight);
        if (KeyedMutex.Acquire(_capMutex!, 0, 100) != 0) return; // try again on the next pass
        try
        {
            using var view = _capDevice!.CreateRenderTargetView(_capShared!);
            _capContext!.ClearRenderTargetView(view, new Vortice.Mathematics.Color4(0f, 0f, 0f, 1f));
            Interlocked.Exchange(ref _frameCapturedTicks, System.Diagnostics.Stopwatch.GetTimestamp());
            Interlocked.Increment(ref _frameVersion);
        }
        finally { _capMutex!.ReleaseSync(0); }
        Log.Info("capture", $"{Monitor.Id}: no picture from the display in {FirstImageTimeoutMs} ms (off or asleep?); starting on a black one");
        SignalFrame();
    }

    private string? _cursorKind;

    private void UpdateCursorPosition(bool? separate)
    {
        var ci = new Native.CURSORINFO { cbSize = Marshal.SizeOf<Native.CURSORINFO>() };
        DesktopCursor.Sample? sample = null;
        if (Native.GetCursorInfo(ref ci))
        {
            bool undrawn = (ci.flags & Native.CURSOR_SUPPRESSED) != 0 || Native.GetSystemMetrics(Native.SM_MOUSEPRESENT) == 0;
            sample = new(ci.ptScreenPos.X - Monitor.X, ci.ptScreenPos.Y - Monitor.Y, (ci.flags & Native.CURSOR_SHOWING) != 0, undrawn);
            // Why a viewer sees no pointer, or two: the first thing to know when that's reported.
            var kind = undrawn ? "not drawn by Windows (touch used last, or no mouse): viewers draw it"
                : (ci.flags & Native.CURSOR_SHOWING) == 0 ? "hidden by the app in front"
                : separate == false ? "drawn into the picture" : separate == true ? "apart from the picture" : null;
            if (kind != null && kind != _cursorKind)
            {
                _cursorKind = kind;
                Log.Debug("capture", $"{Monitor.Id}: pointer {kind}");
            }
        }
        if (_cursor.Update(separate, sample, Monitor.Width, Monitor.Height)) CursorMoved?.Invoke(this);
    }

    private byte[] _shapeBuffer = new byte[64 * 64 * 4];

    private unsafe void ReadPointerShape(uint size)
    {
        if (_shapeBuffer.Length < size) _shapeBuffer = new byte[size];
        OutduplPointerShapeInfo shapeInfo;
        fixed (byte* p = _shapeBuffer)
        {
            var r = _dup!.GetFramePointerShape((uint)_shapeBuffer.Length, (nint)p, out _, out shapeInfo);
            if (r.Failure) return;
        }
        var shape = PointerShapes.ToRgba(_shapeBuffer, shapeInfo);
        if (shape == null) return;
        if (Shape?.Id == shape.Id) return;
        _shape = shape;
        CursorShapeChanged?.Invoke(this, shape);
    }

    public void Dispose()
    {
        _stop = true;
        _thread.Join(2000);
    }
}

/// <summary>
/// IDXGIKeyedMutex::AcquireSync returns WAIT_TIMEOUT (0x102) — a *success* HRESULT — which Vortice's void
/// wrapper swallows. Call the vtable (slot 8: IUnknown 3 + IDXGIObject 4 + IDXGIDeviceSubObject 1) directly.
/// </summary>
internal static unsafe class KeyedMutex
{
    public static int Acquire(IDXGIKeyedMutex mutex, ulong key, uint timeoutMs)
    {
        var fn = (delegate* unmanaged[Stdcall]<nint, ulong, uint, int>)(*(nint**)mutex.NativePointer)[8];
        return fn(mutex.NativePointer, key, timeoutMs);
    }
}

/// <summary>Converts the three DXGI pointer formats into straight RGBA usable as a CSS cursor.</summary>
public static class PointerShapes
{
    private const uint Monochrome = 1, Color = 2, MaskedColor = 4;

    public static CursorShape? ToRgba(byte[] src, OutduplPointerShapeInfo info)
    {
        int w = (int)info.Width;
        int h = info.Type == Monochrome ? (int)info.Height / 2 : (int)info.Height;
        int pitch = (int)info.Pitch;
        if (w <= 0 || h <= 0 || w > 512 || h > 512) return null;
        var rgba = new byte[w * h * 4];
        // Pixels that should invert the screen can't be expressed in CSS; draw them black and
        // add a white halo afterwards so the I-beam stays visible on dark backgrounds.
        var invert = new bool[w * h];

        switch (info.Type)
        {
            case Monochrome:
                for (int y = 0; y < h; y++)
                for (int x = 0; x < w; x++)
                {
                    int bit = 0x80 >> (x & 7);
                    bool and = (src[y * pitch + (x >> 3)] & bit) != 0;
                    bool xor = (src[(y + h) * pitch + (x >> 3)] & bit) != 0;
                    int o = (y * w + x) * 4;
                    if (!and && !xor) Set(rgba, o, 0, 0, 0, 255);
                    else if (!and && xor) Set(rgba, o, 255, 255, 255, 255);
                    else if (and && xor) { Set(rgba, o, 0, 0, 0, 255); invert[y * w + x] = true; }
                    // and && !xor: transparent
                }
                break;
            case Color:
                for (int y = 0; y < h; y++)
                for (int x = 0; x < w; x++)
                {
                    int s = y * pitch + x * 4, o = (y * w + x) * 4;
                    Set(rgba, o, src[s + 2], src[s + 1], src[s], src[s + 3]);
                }
                break;
            case MaskedColor:
                for (int y = 0; y < h; y++)
                for (int x = 0; x < w; x++)
                {
                    int s = y * pitch + x * 4, o = (y * w + x) * 4;
                    byte b = src[s], g = src[s + 1], r = src[s + 2], mask = src[s + 3];
                    if (mask == 0) Set(rgba, o, r, g, b, 255);
                    else if (r != 0 || g != 0 || b != 0) { Set(rgba, o, 0, 0, 0, 255); invert[y * w + x] = true; }
                }
                break;
            default:
                return null;
        }

        bool anyInvert = false;
        foreach (var v in invert) if (v) { anyInvert = true; break; }
        if (anyInvert)
        {
            for (int y = 0; y < h; y++)
            for (int x = 0; x < w; x++)
            {
                int o = (y * w + x) * 4;
                if (rgba[o + 3] != 0) continue;
                bool near = false;
                for (int dy = -1; dy <= 1 && !near; dy++)
                for (int dx = -1; dx <= 1 && !near; dx++)
                {
                    int nx = x + dx, ny = y + dy;
                    if (nx >= 0 && ny >= 0 && nx < w && ny < h && invert[ny * w + nx]) near = true;
                }
                if (near) Set(rgba, o, 255, 255, 255, 200);
            }
        }

        uint hash = 2166136261;
        foreach (var bt in rgba) hash = (hash ^ bt) * 16777619;
        hash = (hash ^ (uint)w) * 16777619;
        hash = (hash ^ (uint)info.HotSpot.X) * 16777619;
        hash = (hash ^ (uint)info.HotSpot.Y) * 16777619;

        return new CursorShape { Id = hash, Width = w, Height = h, HotX = info.HotSpot.X, HotY = info.HotSpot.Y, Rgba = rgba };
    }

    private static void Set(byte[] a, int o, byte r, byte g, byte b, byte alpha)
    {
        a[o] = r; a[o + 1] = g; a[o + 2] = b; a[o + 3] = alpha;
    }
}
