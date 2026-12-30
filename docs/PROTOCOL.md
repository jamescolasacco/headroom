# Headroom wire protocol (v1)

This is the contract between a **host** (Windows: `host-windows/`, macOS: `host-macos/`) and the **web
client**. Any host that speaks it works with the same client; `tools/protocol-check.mjs` exercises a host
end to end without a browser.

Transport: one WebSocket at `wss://<host>:7443/ws` (`ws://` only on loopback). Text frames carry
JSON control messages, and binary frames carry media and input. Binary layouts are little-endian.

## 1. Handshake

1. The client opens the socket and sends `hello` within 10 s:
   ```json
   { "t": "hello", "token": "<device bearer token>", "client": { "name": "iPhone", "platform": "ios", "ua": "…" } }
   ```
2. The host answers with either `error` followed by a close, or `welcome`:
   ```json
   { "t": "welcome", "session": "id", "host": { "id", "name", "machine", "os", "osVersion", "version" },
     "monitors": [ { "id": "\\\\.\\DISPLAY1", "name": "DELL U2720Q", "x": 0, "y": 0, "width": 3840, "height": 2160,
                     "primary": true, "refreshHz": 60, "scale": 1.5, "rotation": 0 } ],
     "device": { "id", "name" },
     "permissions": { "input": true, "clipboard": true, "files": true, "audio": true },
     "limits": { "maxFps": 60, "maxBitrateKbps": 40000 }, "elevated": false, "hostTimeUs": 123, "watch": 1 }
   ```
   Error codes are `unauthorized`, `rate-limited` (with `retryAfter` in seconds) and `bad-request`.
   `watch` (1) says the host can send a session that can't control the watch stream (section 7); older hosts leave
   it out.

   Guest codes ([RELAY.md](RELAY.md)): through the relay's code path (`/c/<slot>/ws`) only, `hello` carries
   `"support": {"code", "name"}` instead of `token`. The host sends `{"t":"pending","message"}` (repeated every 20 s)
   while it asks the person at the computer, then `welcome` (with `"resumeToken"`, used as `token` to reconnect,
   `"support": true` and `"relayPath": "/r/<id>"`, where the session continues: the code is used up) or an error:
   `bad-code` or `declined`. While connected, the host may send `{"t":"permissions","permissions":{…}}` when what
   the session may do changes (same fields as in `welcome`). A guest signed in to Headroom appears as the relay
   vouched for them (the tunnel's `open` message, [RELAY.md](RELAY.md)); the `name` they send is then ignored.
   A typed name loses `@` and brackets, and is shown as "Name (Guest)".

   `host.os` is `windows` or `macos`; the client adapts keyboard profiles, the shortcuts menu and the extra-keys
   bar to it. Monitor fields per host:
   - Windows: `id` is the GDI device name (`\\.\DISPLAY1`); `x`/`y`/`width`/`height` are virtual-desktop pixels.
   - macOS: `id` is the CGDirectDisplayID as a string (`"1"`); `x`/`y` are the display's global position in
     *points* (macOS has no pixel space spanning displays of different densities); `width`/`height` are the
     pixels captured (a scaled Retina mode's backing size); `scale` is pixels per point. `elevated` is always false.
3. The client starts or changes the stream with `start`. It can send `start` again at any time to switch
   monitor, fps or resolution:
   ```json
   { "t": "start", "monitor": "\\\\.\\DISPLAY1", "maxFps": 15, "maxBitrateKbps": 20000,
     "maxWidth": 0, "maxHeight": 0, "audio": false, "audioMode": "opus", "audioPriority": false }
   ```
   Headroom's own viewers start every session muted: `audio` stays false until the person unmutes (then
   `{"t":"audio","enabled":true}`, and true in later `start`s), so the host sends no sound before that.
   `audioMode` (`"opus"` or `"pcm24"`) and `audioPriority` choose the sound (see Audio in section 5); without them
   a host sends Opus without priority.

Tokens come from an account ([ACCOUNTS.md](ACCOUNTS.md)) or an accepted guest's resume key, and are never placed
in URLs. Through the relay, the same protocol runs under `https://<relay>/r/<relay id>/`.

## 2. Video

Before the first frame of each *epoch*, the host sends `video-config`:
```json
{ "t": "video-config", "epoch": 3, "codec": "avc1.64002a", "description": "<base64 avcC>",
  "width": 1920, "height": 1080, "sourceWidth": 3840, "sourceHeight": 2160,
  "monitor": "\\\\.\\DISPLAY1", "encoder": "NVIDIA H.264 Encoder MFT", "hardware": true, "fullRange": false }
```
- The client configures a WebCodecs `VideoDecoder` with `codec` and `description`. Chunks are AVCC:
  4-byte length-prefixed NAL units with no SPS, PPS, AUD or SEI.
- A new epoch starts after a monitor switch, a resolution change or an encoder rebuild. The first frame
  of an epoch is always an IDR.
- The host's SPS declares `bitstream_restriction` with `max_num_reorder_frames = 0`, and no B-frames are
  used. Without that, browser decoders buffer frames: Chrome about 4, Safari about 16.

**`0x01` video fragment** (host → client). Frames are cut into fragments of up to 64 KiB so that other
messages can interleave.

| offset | size | field |
|---|---|---|
| 0 | 1 | type = 0x01 |
| 1 | 1 | flags: 1 key, 2 first fragment, 4 last fragment, 8 sharpening (the still screen encoded again, sharper) |
| 2 | 2 | epoch (u16) |
| 4 | 4 | frameId (u32, increasing) |
| 8 | 4 | total frame length |
| 12 | 4 | offset of this fragment |
| 16 | 8 | capture time, host clock µs (i64; also used as the decoder timestamp) |
| 24 | 2 | encode time, 0.1 ms units |
| 26 | 2 | reserved |
| 28 | … | payload |

**`0x15` frame ack** (client → host): `[0x15][u32 frameId]`. The client sends it **as soon as the last
fragment arrives**. The host uses acks for flow control, which works as follows:
- It never queues frames. It encodes only while unacknowledged bytes are below about 1.5× the
  bandwidth-delay product.
- It derives delivery rate and queueing delay from the acks.
- An AIMD controller adjusts the encoder bitrate between the min and max limits.

`{"t":"keyframe"}` (client → host) asks for an IDR, for example after a decoder error or on returning
from the background. Not after a `video-config`: the IDR that starts the epoch follows it anyway, and asking
again costs a second whole picture.

## 3. Cursor

The host sends the cursor separately so the client can draw it locally with no latency.

- **`0x05` cursor shape**: `[0x05][u8 flags][u16 rsv][u32 id][u16 w][u16 h][u16 hotX][u16 hotY][RGBA w·h·4]`.
  When `w == 0`, the client should reuse the cached shape with that `id`. The id is a content hash.
- **`0x02` cursor position**: `[0x02][u8 flags: 1=visible][u16 rsv][i32 x][i32 y]`, in source-monitor
  pixels relative to the monitor's top-left corner.
  A pointer that the picture already shows (Windows draws some into it), or that an app hides, isn't visible; one on
  another monitor isn't either, with a position outside this one.
- **`0x06` timed cursor** (the watch stream only, in place of `0x02`):
  `[0x06][u8 flags: 1=visible][u16 rsv][u32 shape id][i32 x][i32 y][i64 host µs]`, whenever the position, the
  visibility or the shape changes, and once when the watch stream starts. The time is on the same host clock as the
  video's capture times; the client applies all three together when the picture of that moment is on screen. `0x05`
  shapes still come as above (on a watch stream the client keeps them by id and shows them when a `0x06` names one).

## 4. Input (client → host)

| type | layout | meaning |
|---|---|---|
| `0x10` | `[f32 nx][f32 ny]` | absolute pointer move, normalized 0..1 across the streamed monitor. During a drag it may go past the edges: the host keeps the pointer on the monitor, but see "Held pointers" |
| `0x11` | `[i16 dx][i16 dy]` | relative move (pointer lock) |
| `0x12` | `[u8 button][u8 down]` | buttons: 0 left, 1 middle, 2 right, 3 back, 4 forward |
| `0x13` | `[i16 dx][i16 dy]` with optional `[u8 stepped]` | 120 units per notch. Positive dy scrolls up and positive dx scrolls right. For discrete wheels the viewer sends one notch per axis per packet and appends 1. macOS posts these as line events and otherwise posts continuous pixel events (units ÷ 1.2). Older hosts read the first five bytes. |
| `0x14` | `[u8 flags: 1=down][u8 len][ASCII code]` | a key, as a W3C `KeyboardEvent.code` (positional; the host's layout applies). Windows maps codes to set-1 scancodes, macOS to virtual key codes (PC-only keys as Apple maps a PC keyboard: Insert → Help, PrintScreen/ScrollLock/Pause → F13/F14/F15; `MetaLeft` is ⌘) |
| `0x16` | `[u8 phase][f32 nx][f32 ny][f32 scale]` | Windows two-contact pinch. Only send after a welcome with `touchPinch: true` and with input permission. Phases 0/1/2/3 begin, update, end and cancel. The anchor is relative to the selected display and scale is relative to the start. A host may send `{"t":"pinchUnavailable"}` to switch the viewer back to wheel zoom. |

**Held pointers.** Some apps keep the pointer in place during a drag (knobs in music apps, value fields in 3D apps):
they read how far each event moved it, then put it back. Absolute moves would count the whole way from the knob again
each time. So while a button is held, the host compares the pointer with where its last event left it. Once something
else has moved it, the rest of the drag is posted the way a mouse's would be: from where the pointer is, by as far as
the viewer's position moved (in whole points or pixels, at most 125 times a second). The host tells the viewer whose
drag it is with `{"t":"pointer-held","held":true}`, and `false` once the button is up. While it's held, a viewer that
draws its own pointer (trackpad mode) leaves it where the host reports it, doesn't stop at the picture's edges, and
goes on from the host's position after the drag. Older viewers ignore the message; older hosts keep every move absolute.

JSON input messages:
- `{"t":"text","s":"…"}` types text layout-independently (Unicode injection). It is used for soft
  keyboards, dictation, IME (also a desktop's own input method: the keys it composes with aren't sent as keys)
  and "type clipboard".
- `{"t":"locks","caps":bool,"num":bool}` syncs Caps Lock and Num Lock state (a Mac host has no Num Lock: caps only).
  A viewer without Num Lock (a Mac or an iPad, whose keypad always types digits) sends `num: true`.
- `{"t":"release"}` releases everything this viewer holds. The client sends it on blur or hide; the host
  also does it on disconnect.
- `{"t":"special","action":"cad"|"lock"|"taskmgr"}` sends Ctrl+Alt+Del (SAS, service mode only), locks
  the workstation, or opens Task Manager. On macOS: `cad` opens Force Quit Applications (⌥⌘Esc), `lock` locks
  the screen, `taskmgr` opens Activity Monitor.

Keyboard *translation* happens client-side. The Mac profile maps Cmd+C to Ctrl+C, Cmd alone to Win, and
so on (Mac viewer, Windows host); for a macOS host keys pass through, or Ctrl and Win swap for a PC viewer.
The host only ever sees plain key codes.

## 5. Other messages

- **Clipboard**: `{"t":"clip","text":"…"}` goes in both directions. `{"t":"clip-get"}` asks the host for
  its current clipboard.
- **Audio**: `{"t":"audio","enabled":bool,"mode":"opus"|"pcm24","priority":bool}` turns audio on or off and,
  when `mode`/`priority` are present, changes them (absent: they stay as they were). The host sends **`0x03`
  audio** as `[0x03][u8 codec][u16 rsv][u32 seq][i64 host µs][payload]`, one packet per 10 ms of 48 kHz stereo,
  `seq` +1 per packet, the time being the capture time of the packet's first sample:
  - codec 0: an Opus packet (CELT, 10 ms). Older hosts send only this, with byte 1 = 0.
  - codec 1 (`pcm24`): 480 frames of signed 24-bit little-endian interleaved PCM (2880 bytes), lossless.
  - codec 2: silence, payload = u16 frame count (480); only with priority on, for every frame of digital silence.
  Without priority, a host may send nothing while it's silent (the Mac after 200 ms of digital silence, Windows while
  the device delivers nothing), so the client re-buffers on sequence gaps. With **priority**:
  - The timeline has no holes: every all-zero frame is a silence packet, played as exactly 480 zeros. In an Opus
    session the first all-zero frame after sound is still an Opus packet (it carries the end of the sound held in the
    encoder's look-ahead); the client keeps one Opus decoder running and never feeds or resets it on silence packets.
    Decoded Opus trails the timestamps by the encoder's look-ahead (2.5 ms for the restricted low-delay CELT used).
  - The host never drops audio, keeps video from queueing ahead of it (video fragments of 4–16 KiB, paced to what the
    path carries; small socket buffers) and makes video give up bandwidth first. It sends a WebSocket ping every
    100 ms with its 8-byte send time to measure the queue and the path's rate end to end; viewers answer as
    WebSocket requires (browsers do it themselves). A stall (no answers, then a burst of them) is never read as
    missing bandwidth.
  - If the sound can't be carried (its queue keeps growing, or the measured rate is below what it needs), the host
    steps down at once to the highest rung that fits the measured rate and drains the backlog: lossless → Opus 510
    → 256 → 128 → 64 kbps, at least 1.5 s apart. Once the path has had room for twice the next rung for 15 s, it
    steps back up one Opus rung at a time (`"reason":"recovered"`), but never back to lossless by itself: an
    `audio` message with `mode` asks again, and turning priority on starts over.
  - `stats` also carries `audioQueueMs` (p95 over the last second), `audioQueueMaxMs`, `audioBacklogMs` and
    `audioDropped`.
  - The client keeps a steady reserve that absorbs network jitter and clock drift, changing it only in silence.
  The host says what it sends with `{"t":"audio-mode","mode":"opus"|"pcm24","priority":bool,"kbps":n}` whenever
  that changes (`kbps` is 2304 for pcm24); `"reason":"bandwidth"` marks a step down, `"recovered"` a step back up,
  `"unsupported"` an unknown mode
  (it sends Opus). Older hosts never send it: assume Opus without priority.
- **Files**: `{"t":"file-token","path":"…","id":"…"}` makes the host reply with `file-token` and a
  2-minute single-use `token` for `GET /api/files/download?t=`.
- **Host → client**:
  - `status`, with `capture`: `ok` | `secure-desktop` | `unavailable` | `starting`, and an optional `detail`
    (e.g. a macOS host without the Screen Recording permission reports `unavailable` with instructions)
  - `stats`, with `fps`, `kbps`, `targetKbps`, `encodeMs`, `frameRttMs` and `minRttMs`
  - `notice`, a message for the user
  - `monitors`, the monitor list
  - `people`, who is connected to the computer now, after `welcome` and whenever someone joins or leaves:
    `{"t":"people","you":"<this session's id>","people":[{"id","name","email","avatar","verified","guest","browser","label"}]}`.
    `label` is how to show them ("robin (robin@example.com)", "Alex (Guest)"); `browser` is set for the computer's
    own account ("Safari on iPhone"). The client remembers the first list after `welcome` and says each change after
    it ("… joined from Chrome on Windows", "… left"), never its own session. Older hosts never send it.
- **Liveness**: the client sends `{"t":"ping","id":n,"ts":clientMs}` every second and the host replies
  `{"t":"pong","id":n,"ts":…,"host":µs}`. Either side closes after 20 s of silence.

## 6. HTTP API (same origin as the WebSocket)

| method | path | auth | purpose |
|---|---|---|---|
| GET | `/api/info` | none | `{host: {id, name, machine, os, osVersion, version}}` |
| GET | `/api/me` | Bearer | token health check |
| GET | `/api/files/list?path=` | Bearer | directory listing; empty path lists roots |
| POST | `/api/files/upload?dir=&name=` | Bearer | raw body; saved under a non-clashing name |
| GET | `/api/files/download?t=` | ephemeral token | file download |
| * | `/api/admin/*` | loopback only: loopback peer *and* loopback `Host`, no foreign `Origin`, `Sec-Fetch-Site` same-origin/none (so web pages can't use it); never CORS | the window's API: `status` (with `stopped`), `server/stop\|start` (stopped: nobody can connect — no relay, sessions, codes or direct connections — but this API and the window keep working), `settings`, `support/code` (POST/DELETE), `support/requests/<id>`, `sessions/<id>/disconnect\|rights`, `sessions/disconnect-all`, `account/join\|leave\|sync`; on macOS also `permissions/request` |

Only the paths above with `none`/Bearer/ephemeral auth (and `/ws`) answer on the network; the settings window and
`/api/admin` are loopback-only. Your account's sign-ins are checked against the hashes from the host's last
check-in ([ACCOUNTS.md](ACCOUNTS.md)) and appear as `account:<id>`; guests appear as `guest:<id>`.

The WebSocket upgrade is accepted on any request of a keep-alive connection, not only the first.

CORS on `/api/*` is `*` because auth uses bearer tokens, not cookies. The host also answers Chrome's
Private Network Access preflight. Failed authentication is rate-limited per IP: 5 free attempts, then
exponential backoff up to 15 minutes, plus a global cap.

## 7. Watch stream (view only)

A session that can't control (a guest accepted with View only, or a device set to view only) has nothing to answer
in a hurry, so it can trade a little delay for a stream that is in sync and complete, like a stream in a voice call.

- After `welcome` with `"watch": 1`, a client that can play it sends `{"t":"watch","on":true}` (`false` takes it
  back). The stream is a watch stream while the client asks for it **and** the session has no input permission, on
  both sides: giving control (`permissions` with `input: true`) turns it back into the normal stream at once, and
  taking control away turns it into a watch stream again. Nothing else in the protocol changes, so a watch stream
  needs no new `start`.
- **Host:** the cursor comes as `0x06` (timed). Frames are never skipped because the path is busy for a moment: they
  queue while the oldest frame queued or unacknowledged is under 250 ms old, and the bitrate comes down first (a
  watch stream backs off at 15 ms of queueing, and while a session in control on the same computer is congested, so
  control always comes first). Only at the lowest bitrate does the frame rate give way. Frames still waiting to be
  sent 500 ms after capture are dropped and the next frame is a keyframe: the client is jumping to live anyway.
- **Client:** asks for sound with `priority: true` (a watch stream's sound is never dropped), and plays picture,
  sound and cursor on one clock: each at its capture time plus one delay. Without sound the delay is sized from the
  video frames' arrivals (lateness over the fastest frame of the last 2 s; 120 ms at least, 500 ms at most); with
  sound on, the sound's playout is the clock and the picture follows it, and the picture's own need is the sound's
  floor. Lateness more than 300 ms past the delay is not waited for: the client jumps to live (frames decoded but
  not shown, sound skipped with a crossfade).
