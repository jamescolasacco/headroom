# Discord Go Live and WebRTC playout: what to copy for a near-live watch pipeline

**What Headroom took from it** (the watch stream, [PROTOCOL.md](../PROTOCOL.md) section 7): one clock for picture,
sound and cursor, at capture time plus one delay; the delay sized from arrivals (lateness over the fastest of the
last seconds, 120-500 ms), grown at once by a late frame and eased back after a calm minute, in silence for the sound;
the sound as the clock the picture follows when it plays; a stall jumped over rather than waited for (and the burst
after it not learned); the screen kept sharp first and smooth second; the cursor timestamped. Not taken: one shared
encode for everyone (each watcher keeps its own stream, sized to its connection), UDP and its loss handling (a TCP
WebSocket loses nothing in transit), and NetEq's time-stretching (music changes only in silence).

Researched 28 November 2026.

- **Code versions.** libwebrtc `main` (commit b2b37fe0) and Chromium `main` (commit 4687a614), both read on that date. libwebrtc M120 (`branch-heads/6099`) is used wherever old and new code differ.
- **Labels.**
  - **[P]** primary source.
  - **[S]** secondary source.
  - **[D]** derived by arithmetic from primary constants.
  - **[I]** my inference.
  - **"via search"** means support.discord.com text seen only in search-engine extracts; that site refused direct fetches (HTTP 403).
- **Who checked what.**
  - The video receive-side source (section 3) was read in a helper pass. I re-checked `timing.cc` and `jitter_estimator.cc` myself.
  - The NetEq, sync and screen-share code (sections 2, 4 and 5) I read directly.
  - Discord facts marked "via helper" come from the helper's reading of pages I did not re-open. I re-read Discord's posts P1–P4 myself.

## Contents

1. Discord Go Live
2. Audio playout: NetEq
3. Video playout
4. Audio/video sync
5. Screen-share settings
6. Default values
7. Carrying this over to a TCP/WebSocket watch pipeline
8. Gaps and disagreements
9. Sources

---

## 1. Discord Go Live

### 1.1 Transport and architecture

- **WebRTC, with Discord's own signalling** ([P1], 2018).
  - Browser clients use the browser's WebRTC.
  - The desktop, iOS and Android clients share one C++ media engine built on the WebRTC native library. It drives the low-level `webrtc::Call` API with its own transport.
  - Native clients use no SDP and no ICE, and always connect through a Discord media relay.
- **An SFU** ([P1]). Discord's in-house C++ SFU:
  - forwards audio and video;
  - translates transport and encryption between browser and native clients;
  - reads RTCP receiver reports and tells senders how much bandwidth is available for video.
- **Relayed only to watchers** ([P2], 2024). The streamer sends to Discord's backend, which relays to viewers. Nothing is sent while nobody is watching.
- **A separate session.**
  - Go Live audio and video use a separate connection to a different voice server, opened with Create Stream / Watch Stream on the gateway [S3].
  - The DAVE end-to-end-encryption whitepaper gives each stream its own media session and MLS group ([P7], via helper).
- **One encode for all viewers.**
  - Discord says the streamer "will not transmit more data than what the slowest connection can support" [P2].
  - It picks a codec every viewer can decode, and renegotiates it whenever someone joins or leaves [P2].
  - Discord never says "single encode" outright, but both statements describe one.
  - [I] DAVE became mandatory on 1 March 2026 ([P5], [P8], via helper). Since then the SFU only sees encrypted frames, so it cannot transcode.
- **Simulcast and SVC are not documented for Go Live.**
  - The 2018 post mentions SVC only as a possible future fix [P1].
  - The voice docs define Media Sink Wants: per-SSRC quality values 0–100 that a client uses to request lower-quality video ([P8], via helper).
  - Unofficial docs describe `rid` layers and say simulcast needs gateway v5 or later [S3].
  - A community Go Live library sends a single layer [S4].
  - [I] As of the 2024 post, Go Live behaved as one encode bound by the slowest viewer. Nothing published says whether that has changed.
- **Loss repair and playout hints** (secondary sources).
  - Unofficial docs list an `rtx_ssrc` in the video payload. They also say Discord expects WebRTC's playout-delay RTP header extension on every video packet, but give no values [S3].
  - A community library sends min 0 / max 10 for video, i.e. 0–100 ms [S4].
  - [I] An RTX SSRC means NACK-based retransmission.
  - [I] If Discord's own client sends a max of 500 ms or less, Chrome viewers end up on libwebrtc's low-latency rendering path (section 3.4).

### 1.2 Codecs, quality tiers and bitrates

- **Codecs.**
  - VP8 and H.264 on every platform; HEVC and AV1 encoders on specific platforms [P2].
  - DAVE defines frame handling for Opus, VP8, VP9, H.264, H.265 and AV1 ([P7], via helper).
  - Unofficial docs mark AV1 and H.265 as preferred and H.264 as the default; the server falls back to H.264 [S3].
- **AV1.**
  - Announced in February 2023 for RTX 40 GPUs, advertised as 4K at 8 Mbps ([P6], via helper).
  - NVIDIA wrote that Discord transcodes for viewers who can't decode AV1 [S1]. That conflicts with Discord's own description of codec renegotiation [P2], and with end-to-end encryption. Treat the transcoding claim as unreliable.
- **Hardware.**
  - GPU encoders are preferred over software, and hardware decoders on viewers [P2].
  - A 2024 post covers AMD encoder tuning [P3].
  - A support article calls the Windows OS H.264 encoder important for camera and Go Live ([P13], via search).
  - No Discord source names NVENC, AMF, QuickSync or VideoToolbox.
- **Tiers** (support text via search unless noted):
  - Free: 720p at 30 fps [P10].
  - Nitro: up to 4K at 60 fps, and up to 1080p 60 on iOS [P10]. The December 2024 blog says Nitro adds higher resolutions and up to 60 fps [P4].
  - Nitro Basic: free-tier quality. The Nitro page lists HD streaming as an extra of full Nitro ([P9], via helper).
  - Server boosts: level 1 gives 720p 60, level 2 gives 1080p 60 [P11].
  - Some localized support pages still carry the 2019-era Nitro Classic 1080p 60 text.
- **Viewers.**
  - 10 at launch in 2019 [S2].
  - Now 50 plus the streamer [P10]. The date of the change is not published.
- **Bitrates.**
  - No per-tier bitrates are published. The only figures are 8 Mbps for 4K AV1 [P6] and an 8,000 kb/s target in an AMD test chart [P3].
  - Stream-audio bitrate: not found. The voice docs specify Opus at 48 kHz stereo for voice ([P8], via helper).
- **Stream audio** ([P2], [P4]).
  - Captured from the shared process and its child processes.
  - Supported on Windows, macOS Ventura or later, Chrome and mobile.
  - Not supported in other browsers or on Linux, as of December 2024.

### 1.3 End-to-end latency

- **Discord has not published a glass-to-glass figure.**
  - [P2] says Go Live can't buffer several seconds the way streaming services do, aims for low latency, and calls a five-second gap unacceptable.
  - [P3] says WebRTC keeps retuning bitrate and frame rate to keep latency low.
- **Third-party figures are not usable.** Two web pages give 110–160 ms and 420–680 ms with no method [S7]. I found no credible measurement.

### 1.4 When one viewer's connection is poor

- **Everyone gets what the slowest viewer can take** [P2].
  - The encoder's frame rate, resolution and image quality follow the estimated bandwidth.
  - Under congestion the encoder drops frames.
  - Underestimating bandwidth wastes quality; overestimating it causes freezes and slowdowns for viewers.
  - Discord uses different WebRTC bandwidth estimators for different use cases.
- The SFU feeds bandwidth information back to senders [P1].
- **No viewer-side quality picker is documented.**
  - Desktop streamers can change resolution and frame rate mid-stream; browser streamers can't ([P10], via search).
  - Users have long asked for per-viewer quality and complain that streams sink to the worst connection [S6].
- **Error notices** ([P12], via search). Codes 2002–2007 are stream-quality problems; 2006 is a poor streaming connection. The advice is to lower the stream settings.

### 1.5 What Discord has published about playout and trade-offs

- **Latency versus dropped frames** [P2]. A little added latency is accepted to avoid dropped frames; once latency gets too high, frames are dropped instead.
- **Quality metrics** [P2].
  - Frame rate, consistent frame delivery, latency, VMAF image quality, network use, CPU and memory.
  - A good/neutral/bad survey at the end of a stream catches problems the metrics miss.
- **Sync** [P2].
  - Audio and video travel as separate RTP streams, and the viewer synchronizes them before playback.
  - The stream is deliberately **not** synced with voice chat. Latency is kept low enough that the gap goes unnoticed.
- **Key frames** [P3].
  - Sent when a viewer joins or loses the picture; otherwise the target is one per minute.
  - A key frame is about 6–10 times the size of a delta frame.
  - A bug that forced a key frame on every frame-rate change (up to once a second) ate the bandwidth budget. Discord now schedules key frames itself.
  - Unofficial docs show the server sending a `keyframe_interval` in milliseconds [S3].
- **Frame dropping** [P3].
  - WebRTC's frame dropper drops frames when the encoder overshoots its bitrate. On AMD this fed back until half the frames were dropped, taking 60 fps down to 30.
  - Leaving bitrate headroom fixed it: sessions below 50 fps fell from 39% to 18% between July 2023 and January 2024.
- **Content choice before going live** (desktop, [P4]).
  - "Smoother Video" lowers resolution to keep the frame rate as high as possible.
  - "Better Text Readability" keeps the app's native resolution and lowers the frame rate.
  - These map onto WebRTC's maintain-framerate and maintain-resolution (section 5).
- **Not published:** jitter-buffer design, playout-delay targets, catch-up behaviour.
  - [I] The native engine is built on `webrtc::Call` [P1]. Viewers therefore most likely get libwebrtc's NetEq, VCM timing and stream synchronization (sections 2–4), subject to Discord's own patches and field trials.

---

## 2. Audio playout: NetEq

NetEq hands out 10 ms of audio per `GetAudio` call. It measures how late each packet arrived, keeps a target delay, and time-stretches or conceals audio to hold the buffer near that target ([design doc][neteq-doc]).

### 2.1 How the target delay is chosen

1. **Relative arrival delay per packet** ([packet_arrival_history.cc][neteq-pah], [decision_logic.cc][neteq-dl]).
   - NetEq keeps arrivals for the last 2000 ms of RTP time (`kPacketHistorySizeMs = 2000`).
   - A packet's delay is `max(0, (arrival − arrival_min) − (rtp − rtp_min))`. The reference is the packet in that window that arrived earliest relative to its timestamp.
   - Duplicates are rejected. Reordered packets are stored but don't move the min/max.
   - [I] This removes clock offset and fixed path delay: only the excess over the best recent path counts.
2. **One sample per 500 ms** ([underrun_optimizer.cc][neteq-uo], [delay_manager.h][neteq-dm-h]). The largest delay in each 500 ms interval (`resample_interval_ms = 500`) goes into a histogram.
3. **Histogram and quantile.**
   - 100 buckets of 20 ms cover 0–2 s, and larger delays are dropped (`kDelayBuckets = 100`, `kBucketSizeMs = 20`).
   - The underrun target is the upper edge of the bucket at the 0.95 quantile (`quantile = 0.95`), i.e. `(bucket + 1) × 20 ms`.
   - [D] The smallest possible target is therefore 20 ms.
4. **Forgetting** ([histogram.cc][neteq-hist]).
   - Every new sample scales all buckets by f and adds 1 − f to its own bucket. f = 0.983 (`forget_factor`).
   - At start-up f(n) = 1 − 2/(n + 1) (`start_forget_weight = 2`) until it reaches 0.983, so the first samples carry a lot of weight.
   - A reset starts from a distribution of roughly 0.5^(i+1) per bucket.
5. **Reordering** ([delay_manager.cc][neteq-dm]).
   - A second histogram tracks reordered packets' delays (`use_reorder_optimizer = true`, `reorder_forget_factor = 0.9993`, `ms_per_loss_percent = 20`).
   - It picks the delay that minimises delay + 20 ms for each percent of packets that would arrive too late. This cost function is as explained by [webrtcHacks][wh-neteq] [S].
   - The target is the larger of the two histograms' results.
6. **Before any estimate exists:** 80 ms (`kStartDelayMs = 80`).
7. **Clamps** ([delay_constraints.cc][neteq-dc]).
   - Raised to the effective minimum, `max(minimum_delay, clamp(base_minimum_delay, 0, upper bound))`.
   - Lowered to `maximum_delay` if one is set; 0 means none.
   - Lowered to 75% of the buffer's capacity, `3/4 × max_packets_in_buffer × packet length`.
   - The base minimum delay must be 0–10,000 ms (`kMaxBaseMinimumDelayMs = 10000`).
   - [D] With the default 200 packets, the cap is 3 s for 20 ms packets and 1.5 s for 10 ms packets.

### 2.2 How fast the target grows and shrinks [D]

- **Memory.** One sample per 500 ms with f = 0.983 gives a memory of about 59 samples (≈ 29 s) and a half-life of about 40 samples (≈ 20 s).
- **Growth.**
  - The 95th percentile moves up once 5% of the histogram's weight sits above it.
  - In steady state that takes three 500 ms intervals with a high delay (1 − 0.983³ = 0.050), so about 1.5 s of sustained jitter.
  - Early in a call it is faster.
- **Shrinking.**
  - After a long jittery period, almost all the weight sits high. It decays by 0.983 per sample and drops below 5% after about 175 samples, ≈ 87 s.
  - A brief spike that never reached 5% of the weight doesn't move the target at all.
- **Sources disagree.**
  - webrtcHacks computes 3.5 s for the same 140 → 20 ms drop [S], assuming one sample per 20 ms packet.
  - The current default config resamples every 500 ms [P], which makes the decay about 25 times slower.
- **Latency is not the target.**
  - A stall raises latency at once, because concealment stretches the timeline (2.5).
  - Latency then comes down only through accelerate, which waits for the stable-mode deadband (2.3).
  - Preemptive expand slowly raises latency toward a higher target.

### 2.3 Time-stretch decisions ("stable delay mode")

- **History.**
  - The current logic is the stable delay mode. It was rewritten on 31 March 2023 ([commit adfc160][neteq-commit-stable]) and enabled by default on 9–10 November 2023 ([commit 7d62fe5][neteq-commit-default], webrtc:13322).
  - The commits say it stretches less in response to jitter, and after an underrun waits until the jitter seems to have passed. It does this by widening the normal-playout deadband with the largest delay in recent arrival history.
  - The default-on commit reports a large drop in time stretching and fewer underruns.
- **The rule** when the expected packet is in the buffer ([decision_logic.cc][neteq-dl]):
  - `playout_delay` = the arrival-history delay of the sample now playing.
  - `low_limit` = target.
  - `high_limit` = target + largest delay in the 2 s history + 20 ms (`kDelayAdjustmentGranularityMs`).
  - `playout_delay ≥ 4 × high_limit` → fast accelerate. This runs only if `enable_fast_accelerate` is on. It is off by default in both `NetEq::Config` and `RTCConfiguration`, so otherwise a normal accelerate runs ([neteq_impl.cc][neteq-impl], [peer_connection_interface.h][pc-iface]).
  - `playout_delay ≥ high_limit` → accelerate.
  - `playout_delay < low_limit` → preemptive expand.
  - Otherwise → normal playout.
  - There is no stretching right after a concealment, and none while DTMF tones play.
- **Rate limit** ([decision_logic.h][neteq-dl-h]).
  - After any stretch, the next one needs at least 5 ticks of 10 ms (`kMinTimescaleInterval = 5`).
  - The header comment puts the maximum stretch rate at roughly 100 ms per second, about 10%.
- **What happens after a stall** [D/I]:
  1. The burst's packets enter the 2 s history with large delays. `high_limit` becomes huge, so nothing is accelerated until those packets age out, about 2 s.
  2. After that, accelerate removes at most about 100 ms per second, and only from segments that pass the stretch test (2.4).
  3. So 500 ms of extra latency takes at least 2 s + 5 s to clear, and longer on music.
- **Resuming after a long gap.**
  - After comfort noise, or after a concealment that has faded below half volume, NetEq keeps concealing until the buffer holds at least 50% of the target (`kPostponeDecodingLevel = 50`) [P].

### 2.4 How it stretches, and what that means for music

- **Accelerate** ([time_stretch.cc][neteq-ts], [time_stretch.h][neteq-ts-h], [accelerate.cc][neteq-acc]):
  - Needs about 30 ms of input.
  - Downsamples to 4 kHz and searches lags of 10–60 samples (2.5–15 ms), using a 50-sample (12.5 ms) correlation window.
  - Removes exactly one pitch period, crossfaded, in either case:
    - the normalised correlation at that lag is above 0.9 (`kCorrelationThreshold = 14746`, in Q14);
    - the segment is quiet: its energy is below 8 times the background-noise estimate.
  - Otherwise it removes nothing (`kNoStretch`).
  - Fast mode lowers the threshold to 0.5 and removes as many whole periods as fit in 15 ms.
- **Preemptive expand** inserts one period the same way. It has no fast mode.
- **Music** [I]. I found no primary source that evaluates NetEq on music. From the mechanism:
  - Dense or noisy audio (polyphonic music, game effects, transients) often fails the 0.9 test. NetEq then simply doesn't shrink, and the extra latency stays until the buffer overflows.
  - When it does cut, it removes one 2.5–15 ms period with a crossfade. That is tuned for voiced speech; on rhythmic music a cut can be heard as a small hiccup.
  - At up to about 10% speed this is usually unobtrusive on speech and more noticeable on music.

### 2.5 Late and lost packets

- **The expected packet is missing and nothing newer has arrived: expand (concealment)** ([expand.cc][neteq-exp], [expand.h][neteq-exp-h], [neteq.h][neteq-h]).
  - NetEq repeats pitch periods from recent audio, mixed with LPC-shaped noise.
  - The voiced part fades, and the fade steepens at the 3rd and 7th consecutive concealment. The code comments give 0.95 and then 0.90 of full volume within 6.25 ms.
  - After 200 consecutive concealments (`kMaxConsecutiveExpands = 200`, i.e. 2 s), only background noise is generated.
  - An optional muted state exists (`enable_muted_state`, default false).
  - Where a decoder provides its own concealment, NetEq can use it instead (`kCodecPlc`).
- **The timeline stops during concealment** ([neteq_impl.cc][neteq-impl]).
  - The sync buffer's end timestamp advances only when packets are decoded. Meanwhile the reported playout timestamp is dead-reckoned.
  - [D] A packet that was delayed rather than lost is therefore still played when it arrives, and so is everything after it. Latency grows by the length of the stall.
  - NetEq's statistics call this a delayed-packet outage ([neteq.h][neteq-h]).
- **The expected packet is missing but a newer one is present, i.e. a loss** ([decision_logic.cc][neteq-dl]).
  - NetEq keeps concealing while the gap is longer than what it has concealed so far.
  - If the buffer is already above target + 50 ms, it merges straight onto the newer packet and skips the rest of the gap. In other words, a loss in a deep buffer is used to shed latency.
- **Too-late packets are discarded** ([packet_buffer.cc][neteq-pb], [design doc][neteq-doc]).
  - Packets older than the playout point are dropped on every decision (`DiscardOldPackets`, with a 5 s horizon).
  - If the next packet is more than 5 s behind, NetEq treats it as a new stream and resets.
  - The design doc gives reordered packets as the example of packets that arrive too late to play.

### 2.6 Flushing when too far behind

- **By default, only when the buffer is full** ([packet_buffer.cc][neteq-pb], [design doc][neteq-doc], [neteq.h][neteq-h]).
  - The packet buffer holds `max_packets_in_buffer = 200` packets, also set by `RTCConfiguration::audio_jitter_buffer_max_packets`.
  - When it is full, every packet is discarded. The design doc calls this rare.
  - [D] 200 packets is 4 s of audio at 20 ms per packet, 2 s at 10 ms.
- **Smart flushing is a field trial only** (`WebRTC-Audio-NetEqSmartFlushing`, off unless enabled; [packet_buffer.h][neteq-pb-h]).
  - It triggers when the buffered span reaches `target_level_multiplier` (1.0) × max(`target_level_threshold_ms` = 600, target).
  - Packets are then dropped from the front until the span is back to max(target, 600 ms) and the buffer holds at most half its capacity in packets.
  - [D] In effect it caps queued audio at about 600 ms.
  - Chrome's Finch field-trial settings aren't visible, so whether Chrome enables it is unknown.
- **Fast accelerate**, when enabled, is the other catch-up path (2.3).

### 2.7 Controls

- **`NetEq::Config` defaults** ([neteq.h][neteq-h]): `max_packets_in_buffer = 200`, `max_delay_ms = 0`, `min_delay_ms = 0`, `enable_fast_accelerate = false`, `enable_muted_state = false`.
- **`RTCConfiguration` defaults** ([peer_connection_interface.h][pc-iface]): `audio_jitter_buffer_max_packets = 200`, `audio_jitter_buffer_fast_accelerate = false`, `audio_jitter_buffer_min_delay_ms = 0`.
- **`RTCRtpReceiver.jitterBufferTarget`** (0–4000 ms in the spec) sets the base minimum delay in Chrome. Safari Technology Preview 242 added it (section 3.4).
- **A/V sync** raises the minimum delay (section 4).

---

## 3. Video playout

### 3.1 Frame buffer and target delay

- **Target** ([timing.cc][vid-timing], re-checked):
  - `target = max(min_playout_delay, jitter_delay + decode_time + render_delay)`.
  - The maximum playout delay does not clamp the target. It only clamps the delay used for render time.
- **Decode time** is the 95th percentile over 10 s, ignoring the first 5 samples ([decode_time_percentile_filter.cc][vid-dtpf]).
- **Render delay** is 10 ms (`kDefaultRenderDelay`; `render_delay_ms = 10` in [call/video_receive_stream.h][vid-rs-h]).
- **The frame buffer** holds up to 800 frames (`kMaxFramesBuffered`, [video_stream_buffer_controller.cc][vid-vsbc]).
  - It feeds the jitter estimator from each released frame's size and its last packet's arrival time.
  - Retransmitted frames are left out of the estimate; they only count toward the NACK rule in 3.2.

### 3.2 Jitter estimator

Sources: [jitter_estimator.cc][vid-je] (re-checked), [frame_delay_variation_kalman_filter.cc][vid-kf].

- **Input.** For each frame: (difference in arrival time) − (difference in RTP time ÷ 90 kHz), clamped to ±3.5 σ.
- **Kalman filter.**
  - Its state is [1/bandwidth, queuing delay].
  - Outliers sit at 15 σ, unless the frame is also unusually large.
  - Frames much smaller than the maximum count as congestion and skip the filter update.
- **Estimate.** `θ₀ · (max_frame_size − avg_frame_size) + max(1, 2.33·σ − 30 ms)`, clamped to [1 ms, 10 s].
  - The average frame size uses φ = 0.97.
  - The maximum frame size decays by 0.9999 per frame. [D] That is a memory of about 10,000 frames, so a single large key frame keeps the size term high for minutes.
  - The noise average spans up to 400 frames.
- **`GetEstimate()`** turns that into the jitter delay:
  1. Add 10 ms of "OS jitter".
  2. Use the post-processed estimate instead, if it is larger.
  3. If 3 or more frames were NACKed in the last 60 s, add min(0.9 × RTT, 200 ms).
  4. Scale by frame rate: **below 5 fps the jitter delay is 0**; between 5 and 10 fps it scales linearly.
- [I] Sparse screen updates therefore get no video jitter buffering at all.

### 3.3 Render time and current delay

- **Render time** ([timing.cc][vid-timing]):
  ```
  render_time = local_time(rtp) + clamp(current_delay, min_playout_delay, max_playout_delay)
  ```
- **`local_time`** comes from a timestamp extrapolator ([timestamp_extrapolator.h][vid-te-h]). It is a recursive least-squares fit of RTP time against the arrival of each complete frame's last packet.
  - Outliers beyond 2 σ are rejected once 300 frames have been seen.
  - It soft-resets after 150 consecutive outliers, or when a CUSUM change detector fires.
  - It fully resets after 10 s without updates.
- **How `current_delay` moves** (re-checked):
  - On each frame decoded late, it rises by the lateness, capped at the target.
  - It falls straight to the target the first time a frame is on time or late after the target has dropped.
  - Frames released early leave it unchanged.
  - [P] There is no rate limit on `main`. M120 still had an overload limited to 100 ms per second (`kDelayMaxChangeMsPerS = 100`), but the buffer controller didn't call it ([M120 timing.h][vid-timing-m120]).
- **Hard reset** (`kMaxVideoDelay`, [frame_helpers.cc][vid-fh]). If the render time is more than 10 s from now, or the target exceeds 10 s, the extrapolator, estimator and delays are all reset.
- **Chrome decode scheduling** ([timer_based_tick_provider.h][cr-tick], [frame_decode_timing.cc][vid-fdt]).
  - Decodes are released on a 64 Hz metronome.
  - A frame due before the next tick minus 5 ms is released at once.

### 3.4 Playout-delay header extension and jitterBufferTarget

- **The extension** ([README][pd-readme], [rtp_header_extensions.h][rtp-hdrext]).
  - URI: `http://www.webrtc.org/experiments/rtp-hdrext/playout-delay`.
  - Two 12-bit fields, MIN and MAX, in 10 ms units, so 0–40.95 s.
  - min = max = 0 means "render as soon as possible". The README names remote desktop and cloud gaming as use cases.
  - The sender attaches it until a key frame, or a frame likely to be retransmitted, has gone out ([rtp_sender_video.cc][rtp-sv]).
- **Receiver** ([video_receive_stream2.cc][vid-rs2]).
  - `min = max(extension min, API base minimum, A/V-sync minimum)`.
  - If the extension's max is lower than that, max wins. A sender's max therefore also caps the delay that sync can add.
  - The values persist after the sender stops attaching the extension.
- **Three regimes:**
  - **min = 0, max = 0.** Render time is 0. Every frame except the last decodable one is skipped, and Chrome renders each frame immediately without smoothing.
  - **min = 0, 0 < max ≤ 500 ms: the low-latency path** ([low_latency_video_renderer_algorithm.cc][cr-llvra]).
    - Decodes are paced at least 8 ms apart, and not paced at all when more than 8 frames are waiting.
    - Chrome's `LowLatencyVideoRendererAlgorithm` shows frames in order at an assumed 60 fps.
    - It drains at double rate, dropping every second frame, when the queue exceeds the composition delay (default 6 frames).
    - Above 7 queued frames it keeps only the newest.
  - **max > 500 ms: the normal path**, with the delay clamped to [min, max].
- **Chrome screen share.** Nothing in libwebrtc or Chrome sets the extension by default, for screen share or anything else.
  - It is negotiated, but a value is written only if the encoded image carries one, or under the `WebRTC-ForceSendPlayoutDelay` field trial.
  - This comes from the helper pass; Finch configs were not visible.
- **`jitterBufferTarget`** ([webrtc-pc Editor's Draft][webrtc-pc]).
  - In milliseconds. Negative values, or values over 4000, throw. The spec says the target should be reached gradually.
  - Chrome maps it to the receiver's base minimum playout delay (0–10 s), for audio and video alike ([rtc_rtp_receiver.cc][cr-rtp-receiver], [jitter_buffer_delay.cc][pc-jbd]).
  - WebKit implements it, and Safari Technology Preview 242 added it ([STP 242 notes][stp242]). Which stable Safari version ships it is not confirmed.

### 3.5 A burst of frames after a freeze

- **libwebrtc** ([frame_buffer.cc][api-fb], [frame_decode_timing.h][vid-fdt-h]).
  - A frame is decodable only when everything it references has been decoded. In a single-layer IPPP H.264 chain that means only the next P frame, plus any later key frame.
  - Frames more than 5 ms late (`kMaxAllowedFrameDelay`) are skipped only if a later decodable unit exists.
  - **Without a buffered key frame nothing is skipped.** Every late frame is decoded immediately, one after another.
  - **With a buffered key frame**, the P frames before it are dropped and decoding jumps to the key frame.
- **Chrome display, normal path** ([media_stream_remote_video_source.cc][cr-mrvs], [web_media_player_ms_compositor.cc][cr-compositor], [video_renderer_algorithm.cc][cr-vra]).
  - The render time becomes the frame's reference time.
  - At each vsync, `media::VideoRendererAlgorithm` shows the best frame for that interval, preferring the newest on ties.
  - Earlier frames that were never shown are dropped, as are frames at or before the last rendered time.
  - [I] A burst is therefore decoded in full but shown as a fast-forward of about one frame per vsync: most of it is decoded and never rendered.
- **Chrome display, low-latency path:** the drain rules in 3.4 apply.
- **Net effect** [I].
  - WebRTC video does not build up latency after a stall. Late frames have render times in the past, so they are decoded and shown as soon as possible. The video jitter delay only rises by the lateness, up to the target.
  - Audio does build up latency (2.5), and A/V sync then delays video to match (section 4).

### 3.6 Key-frame requests (PLI/FIR)

- **PLI by default** ([call/video_receive_stream.h][vid-rs-h]).
  - `keyframe_method = kPliRtcp`. FIR is used only if that is changed, and nothing in the PeerConnection path changes it.
  - PLI is defined in [RFC 4585 §6.3.1][rfc4585]; FIR in [RFC 5104 §4.3.1][rfc5104].
- **What triggers a request** ([video_receive_stream2.h][vid-rs2-h], [rtp_video_stream_receiver2.cc][vid-rvsr2]):
  - No decodable frame for 3 s (`kMaxWaitForFrame`), or for 200 ms while a key frame is needed (`kMaxWaitForKeyFrame`).
    - The request is sent only if media arrived in the last 5 s.
    - It repeats each period until a key frame arrives.
  - A decode error, or the decoder asking for a key frame.
  - The first frame is not a key frame, or SPS/PPS are missing.
  - The packet buffer is cleared (it grows from 512 to at most 2048 packets).
  - The NACK list would exceed 1000 entries, or the sequence numbers jump far.
- **NACK** ([nack_requester.cc][vid-nack]).
  - Sent as soon as a gap is seen, and repeated every RTT (100 ms by default).
  - It gives up after 100 retries (10 in M120) or 10,000 sequence numbers.
- **Sender throttles.**
  - The RTCP receiver ignores requests within 17 ms of the last one ([rtcp_receiver.cc][rtcp-recv]).
  - The encoder side ignores key-frame requests within 300 ms of the last (`kMinKeyframeSendIntervalMs = 300`, [encoder_rtcp_feedback.cc][enc-fb]).

### 3.7 Screen content on the receive side

- On the receive side, `VideoContentType::SCREENSHARE` is used only for statistics. Timing and buffering ignore it (helper pass).
- [I] Screen content still behaves differently through the general rules:
  - no jitter delay below 5 fps;
  - a large frame-size term that decays slowly;
  - the 3 s PLI after long static periods.
- libwebrtc's sender repeats the last frame every 1 s while the screen is idle, precisely to stay under that 3 s timeout (section 5.2).

---

## 4. Audio/video sync

### 4.1 How libwebrtc aligns the streams

Sources: [rtp_streams_synchronizer2.cc][sync2], [stream_synchronization.cc][sync], [rtp_to_ntp_estimator.cc][rtp2ntp], [rtcp_sender.cc][rtcp-sender].

- **Mapping to the sender's clock.** Each stream maps its RTP timestamps to the sender's NTP clock with a least-squares fit over up to 20 RTCP sender reports (`kNumRtcpReportsToUse = 20`). The fit needs at least 2 reports.
- **Sender-report timing** (defaults from the code comments in `rtcp_sender.cc`; [RFC 3550][rfc3550] defines sender reports):
  - Audio sends one about every 5 s, video about every 1 s.
  - Video above 72 kb/s uses min(360 s ÷ bitrate in kb/s, 1 s).
  - Each interval is randomized over 0.5–1.5×, and the first report goes out at half the interval.
- **Once a second** (`kSyncInterval = 1000 ms`), and only if both streams have received new packets:
  1. `relative_delay = (video_arrival − audio_arrival) − (video_capture − audio_capture)`, taken from each stream's latest packet. A positive value means video is behind. Values beyond 10 s are rejected.
  2. `current_diff = video_delay − audio_delay + relative_delay`.
  3. `avg = (3·avg + current_diff) / 4` (`kFilterLength = 4`).
  4. If `|avg| < 30 ms` (`kMinDeltaMs`), nothing changes.
  5. Otherwise the delay moves by `avg / 2`, clamped to ±80 ms (`kMaxChangeMs`). `avg` is then reset to 0 to avoid overshoot.
- **Applying it.**
  - The result goes to each receiver as a **minimum playout delay**: NetEq's minimum delay for audio, and VCMTiming's minimum playout delay for video.
  - If a receiver rejects the value, that stream's extra delay decays by 10% per step.

### 4.2 Which stream gets delayed

- **The stream that would otherwise play out first gets the extra delay.**
  - If video would play later, the synchronizer first takes back any extra delay video already has; if there is none, it adds delay to audio.
  - If audio would play later, the mirror image applies.
  - Only one stream's extra delay changes per step; the other returns to its base.
- **How each stream absorbs the change** [I, from 2.3 and 3.3]:
  - **Video** applies it at once through the render-time clamp. That shows as a brief freeze when the delay rises and a skip when it falls.
  - **Audio** gets there gradually through preemptive expand or accelerate, at up to about 100 ms per second.
- The sender's playout-delay max caps how far sync can delay video (3.4).

### 4.3 Precision and convergence [D]

- **Start-up.**
  - Nothing happens until both streams have 2 sender reports.
  - Audio's arrive at about 2.5 s and then 5–10 s, so sync usually starts 5–10 s into a call.
- **Precision.** Anything under 30 ms after filtering is left alone, so a residual of up to about 30 ms is normal, plus measurement noise from arrival jitter.
- **Convergence.** I simulated the filter exactly, with a constant offset that is applied instantly:

  | Initial offset | Time to final residual |
  |---|---|
  | 100 ms | 11 s (11 updates) |
  | 200 ms | 18 s |
  | 500 ms | 25 s |
  | 1 s | 39 s |

  - Each run ends with 18–30 ms left over.
  - Real convergence is slower, because audio only follows at its own stretch rate.
- **For reference: perceptual thresholds** ([ITU-R BT.1359-1][itu1359]; figures taken from secondary quotations).
  - An offset becomes detectable at about +45 ms (audio early) and −125 ms (audio late).
  - It becomes unacceptable at about +90 ms and −185 ms.

### 4.4 What happens after a stall

[I, combining 2.5, 3.5 and 4.1]

1. Audio plays the whole backlog late, so its latency grows by the length of the stall.
2. Video returns to near-live as soon as it has decoded the burst.
3. Within seconds, the synchronizer starts adding up to 80 ms per second of delay to video until the two match again.
4. Both then come down together as NetEq accelerates. It waits about 2 s first, then removes up to about 100 ms per second.

WebRTC therefore catches up gradually rather than jumping. Audio only jumps on a buffer overflow (2–4 s), or on smart flushing if it is enabled.

---

## 5. Screen-share settings

### 5.1 Specifications

- **Content hints** ([mst-content-hint][mst-hint], W3C Working Draft, 19 September 2025):
  - `motion` favours frame rate over detail.
  - `detail` favours per-frame detail, and avoids artifacts that make small text or lines unreadable.
  - `text` is like `detail` for sharp edges and flat colours, and may enable text coding tools (AV1).
  - Audio hints are `speech`, `speech-recognition` and `music`. `music` turns off speech-oriented processing.
  - The default is `""`, and the spec sets no default for screen capture.
- **Degradation preference derived from the hint**, when none is set [same spec]:
  - `motion` → `maintain-framerate`.
  - `detail` and `text` → `maintain-resolution`.
  - An explicitly set preference always wins.
- **Enum location.** libwebrtc's enum also has `MAINTAIN_FRAMERATE_AND_RESOLUTION` (formerly "disabled") and `BALANCED`. I did not pin down which W3C document currently defines the JavaScript enum.

### 5.2 What libwebrtc and Chrome do

- **Chrome treats screen capture as screencast.**
  - `getDisplayMedia` and other content-capture tracks are created with the screencast flag ([user_media_processor.cc][cr-ump]). [I] I identified the parameter by its position in the `CreateVideoTrack` call.
  - Chrome also asks screencast sources for refresh frames from time to time, so a static screen keeps producing frames ([media_stream_video_track.cc][cr-msvt]).
- **Default degradation preference** ([webrtc_video_engine.cc][wve]), first match wins:
  1. CPU-overuse detection off → `MAINTAIN_FRAMERATE_AND_RESOLUTION`.
  2. An explicit RTP parameter.
  3. Hint `motion` (kFluid) → `MAINTAIN_FRAMERATE`.
  4. **Screencast, or hint `detail`/`text` → `MAINTAIN_RESOLUTION`.**
  5. A field trial → `BALANCED`.
  6. Otherwise (camera) → `MAINTAIN_FRAMERATE`.
  - Separately, `BALANCED` is mapped to `MAINTAIN_RESOLUTION` when screenshare is on ([video_stream_encoder.cc][vse]).
- **What `MAINTAIN_RESOLUTION` disables** ([video_stream_encoder_resource_manager.cc][vserm]).
  - The QP-based and bandwidth-based resolution scalers only run under `MAINTAIN_FRAMERATE` or `BALANCED`.
  - Under `MAINTAIN_RESOLUTION`, only the frame rate adapts, driven by CPU and encode-time overuse.
  - The initial frame dropper is off as well.
- **Under congestion** (screen content, default settings):
  1. The bandwidth estimate lowers the encoder's target bitrate, so quantization rises and quality drops first.
  2. The frame dropper in `video_stream_encoder.cc` drops frames when the encoder overshoots, unless the encoder reports a trusted rate controller; it is forced off for multi-layer screenshare. So the effective frame rate falls next.
  3. Resolution is kept.
  - Screen content also gets a 1.2 Mb/s floor on its maximum bitrate (`kDefaultMinScreenSharebps`), no denoising and no automatic resize ([video_stream_encoder.cc][vse], [webrtc_video_engine.cc][wve]).
- **Zero-hertz mode for screen content** ([frame_cadence_adapter.cc][fca], [frame_cadence_adapter.h][fca-h], [video_stream_encoder.cc][vse]).
  - It is on for `kScreen` content, with no field trial on `main`.
  - When the screen stops changing, the encoder keeps re-encoding the last frame at the maximum frame rate until each layer's QP reaches its target. After that it repeats the frame once a second (`kZeroHertzIdleRepeatRatePeriod = 1000 ms`).
  - The 1 s idle rate is chosen to stay under the receiver's 3 s key-frame timeout.
  - A key-frame request while idle restarts the fast repeats.
  - If frames are being discarded, it asks the source for a refresh frame after 3 frame periods.

### 5.3 What Discord does

- The encoder output (frame rate, resolution and quality) tracks the estimated bandwidth of the slowest viewer, and frames are dropped under congestion [P2].
- The streamer picks the trade-off before going live [P4]:
  - "Smoother Video" lowers resolution and keeps the frame rate, like maintain-framerate.
  - "Better Text Readability" keeps native resolution and lowers the frame rate, like maintain-resolution.
- Discord tuned around the frame dropper and left bitrate headroom so the frame rate doesn't collapse [P3].
- Key frames are sent about once a minute, plus when a viewer joins or loses the picture [P3].

---

## 6. Default values

The columns are: what it is, the constant, its default, and the file. Links are listed in section 9.

### 6.1 NetEq (audio)

| What | Constant | Default | File |
|---|---|---|---|
| History window for relative delay | `kPacketHistorySizeMs` | 2000 ms | decision_logic.cc |
| One histogram sample per interval (the max) | `resample_interval_ms` | 500 ms | delay_manager.h |
| Histogram | `kDelayBuckets` × `kBucketSizeMs` | 100 × 20 ms (0–2 s) | underrun_optimizer.cc |
| Quantile | `quantile` | 0.95 | delay_manager.h |
| Forget factor | `forget_factor` | 0.983 per sample | delay_manager.h |
| Start-up forgetting | `start_forget_weight` | 2 | delay_manager.h |
| Reorder optimizer | `use_reorder_optimizer` / `reorder_forget_factor` / `ms_per_loss_percent` | true / 0.9993 / 20 | delay_manager.h |
| Initial target | `kStartDelayMs` | 80 ms | delay_manager.cc |
| Base minimum delay range | `kMin/kMaxBaseMinimumDelayMs` | 0–10000 ms | delay_constraints.cc |
| Target cap | 75% × max packets × packet length | 1.5 s at 10 ms, 3 s at 20 ms | delay_constraints.cc |
| Packet buffer size | `max_packets_in_buffer` | 200 | neteq.h, peer_connection_interface.h |
| Max / min delay | `max_delay_ms` / `min_delay_ms` | 0 (none) / 0 | neteq.h |
| Deadband step | `kDelayAdjustmentGranularityMs` | 20 ms | decision_logic.cc |
| Window when a future packet waits (target ± 50 ms) | `kTargetLevelWindowMs` | 100 ms | decision_logic.cc |
| Fast accelerate | `enable_fast_accelerate`; triggers at 4 × `high_limit` | off | neteq.h, peer_connection_interface.h |
| Gap between stretches | `kMinTimescaleInterval` | 5 ticks (50 ms), ≈ 100 ms/s maximum | decision_logic.h |
| Resume threshold after a gap | `kPostponeDecodingLevel` | 50% of target | decision_logic.cc |
| Stretch correlation threshold | `kCorrelationThreshold` | 0.9 (14746 in Q14); 0.5 in fast mode | time_stretch.h, accelerate.cc |
| Pitch lag range | `kMinLag` / `kMaxLag` at 4 kHz | 10–60 samples (2.5–15 ms) | time_stretch.h |
| Max consecutive concealments | `kMaxConsecutiveExpands` | 200 (2 s) | expand.h |
| Horizon for old packets | `five_seconds_samples` | 5 s | neteq_impl.cc |
| Smart flushing (field trial) | `target_level_threshold_ms` / `target_level_multiplier` | 600 ms / 1.0; off by default | packet_buffer.h |
| Comfort-noise timeout | `kCngTimeoutMs` | 1000 ms | decision_logic.cc |
| Muted state | `enable_muted_state` | false | neteq.h |

### 6.2 Video receive

| What | Constant | Default | File |
|---|---|---|---|
| Frames buffered | `kMaxFramesBuffered` | 800 | video_stream_buffer_controller.cc |
| Late-frame skip threshold | `kMaxAllowedFrameDelay` | 5 ms | frame_decode_timing.h |
| Zero-delay pacing / queue limit | `kZeroPlayoutDelayMinPacing` / `kZeroPlayoutDelayMaxDecodeQueueSize` | 8 ms / 8 frames | frame_decode_timing.h, video_stream_buffer_controller.cc |
| Render delay | `kDefaultRenderDelay` | 10 ms | timing.h |
| Default max playout delay | `max_playout_delay` | 10 s | timing.h |
| Low-latency threshold | `kLowLatencyStreamMaxPlayoutDelayThreshold` | 500 ms | timing.cc |
| Hard reset | `kMaxVideoDelay` | 10 s | frame_helpers.cc |
| Decode-time estimate | 95th percentile / window / samples ignored | 0.95 / 10 s / 5 | decode_time_percentile_filter.cc |
| OS jitter added | `OPERATING_SYSTEM_JITTER` | 10 ms | jitter_estimator.cc |
| Noise term | `kNoiseStdDevs` / `kNoiseStdDevOffset` | 2.33 / 30 ms | jitter_estimator.cc |
| Frame-size filters | `kPhi` / `kPsi` | 0.97 / 0.9999 | jitter_estimator.cc |
| Noise-average length | `kAlphaCountMax` | 400 frames | jitter_estimator.cc |
| Delay clamp / outlier | `kNumStdDevDelayClamp` / `kNumStdDevDelayOutlier` | 3.5 σ / 15 σ | jitter_estimator.cc |
| RTT add-on | `kNackLimit` / `kRttMult` / `kRttMultAddCap` / `kNackCountTimeout` | 3 / 0.9 / 200 ms / 60 s | jitter_estimator.cc |
| Frame-rate scaling | `kJitterScaleLowThreshold` / `High` | 5 Hz / 10 Hz | jitter_estimator.cc |
| Estimate bounds | `kMinJitterEstimate` / `kMaxJitterEstimate` | 1 ms / 10 s | jitter_estimator.cc |
| Extrapolator | hard reset / outlier start / max consecutive outliers / σ | 10 s / 300 / 150 / 2 | timestamp_extrapolator.h |
| Key-frame wait / frame wait / inactivity | `kMaxWaitForKeyFrame` / `kMaxWaitForFrame` / `kInactiveDuration` | 200 ms / 3 s / 5 s | video_receive_stream2.h/.cc |
| NACK | default RTT / max retries / max age / max list | 100 ms / 100 (10 in M120) / 10000 / 1000 | nack_requester.cc |
| RTCP feedback throttle | `kRtcpMinFrameLength` | 17 ms | rtcp_receiver.cc |
| Key-frame response throttle | `kMinKeyframeSendIntervalMs` | 300 ms | encoder_rtcp_feedback.cc |
| Playout-delay extension | granularity / max | 10 ms / 40950 ms | rtp_header_extensions.h |
| `jitterBufferTarget` | spec range; Chrome base minimum | 0–4000 ms; 0–10000 ms | webrtc-pc; jitter_buffer_delay.cc |
| Chrome decode metronome | `kDefaultPeriod` | 64 Hz | timer_based_tick_provider.h |
| Chrome low-latency renderer | max queue / default composition delay / steady threshold | 7 / 6 frames / 10 vsyncs | low_latency_video_renderer_algorithm.cc |

### 6.3 Sync and RTCP

| What | Constant | Default | File |
|---|---|---|---|
| Sync update period | `kSyncInterval` | 1000 ms | rtp_streams_synchronizer2.cc |
| Dead zone / max step / filter length / max delta | `kMinDeltaMs` / `kMaxChangeMs` / `kFilterLength` / `kMaxDeltaDelayMs` | 30 ms / 80 ms / 4 / 10000 ms | stream_synchronization.cc |
| Sender reports kept / needed | `kNumRtcpReportsToUse` | 20 / at least 2 | rtp_to_ntp_estimator.cc |
| RTCP report interval | audio / video, randomized ×0.5–1.5 | 5 s / 1 s | rtcp_sender.cc |

### 6.4 Screen share (sender)

| What | Constant | Default | File |
|---|---|---|---|
| Degradation preference for screencast | — | `MAINTAIN_RESOLUTION` | webrtc_video_engine.cc |
| Max-bitrate floor for screen content | `kDefaultMinScreenSharebps` | 1,200,000 | video_stream_encoder.cc |
| Idle repeat | `kZeroHertzIdleRepeatRatePeriod` | 1000 ms | frame_cadence_adapter.h |
| Refresh-frame request | `kOnDiscardedFrameRefreshFramePeriod` | 3 frame periods | frame_cadence_adapter.h |

---

## 7. Carrying this over to a TCP/WebSocket watch pipeline

All of section 7 is inference [I], built from the mechanisms above.

### 7.1 What takes the place of NACK, FEC and PLI

- **Loss repair is TCP's job.**
  - Over a WebSocket nothing is lost, so NACK/RTX, FEC/RED and loss concealment have nothing to repair.
  - A lost segment instead delays everything behind it. When TCP's fast retransmit catches the loss, that costs about one round trip. When it doesn't, it costs a retransmission timeout: [RFC 6298][rfc6298] recommends at least 1 s, and common stacks use about 200 ms.
  - A relayed path has two TCP legs, and either can stall.
- **The viewer therefore sees jitter and bursts, never gaps.**
  - NetEq's underrun estimator (2.1) fits this directly.
  - Its reorder estimator and its loss paths (merge, skip-on-loss) don't apply.
- **FEC's real job was to avoid waiting a round trip, and TCP has no equivalent.** The nearest substitute is to keep little data in flight:
  - Cap unacknowledged bytes (your per-frame acks do this).
  - Skip frames before encoding, so no reference breaks.
  - Send audio ahead of queued video.
  - Data already in the socket or the relay can't be withdrawn. The in-flight cap therefore bounds the biggest burst, and backlog, that a viewer can be hit with after a stall.
- **PLI becomes an app-level "key frame please" message.**
  - Send it when the viewer drops video to jump to live and decoding through the backlog would take too long, after a decode error, and on join.
  - Copy libwebrtc's timing (3.6): the viewer repeats the request every 200 ms until a key frame arrives, and the host honours at most one every 300 ms.
  - libwebrtc's 3 s "no frame" timeout doesn't suit frames-on-change. Use a host heartbeat instead; libwebrtc repeats an idle screen frame each second for exactly this reason (5.2).
- **Report lateness to the host.**
  - Discord's SFU feeds bandwidth back to senders [P1], and libwebrtc's sender uses delay-based congestion control ([GCC draft][gcc]).
  - Report the viewer's measured lateness and backlog to the host, so the AIMD controller can back off before a stall rather than only after acks slow down.
- **Per-viewer encoding avoids Discord's slowest-viewer problem.**
  - Discord sizes one encode to the weakest viewer [P2].
  - Encoding per viewer gives each viewer its own rate, like an SFU choosing simulcast layers, at the cost of encoder sessions.

### 7.2 Detecting "too far behind" and jumping back to live

**Measurements**, per audio packet and per video frame (for video, use the arrival of the frame's last byte):

- `d = local_arrival − host_capture`.
- `base = min(d)` over a sliding window. NetEq uses 2 s of media time and tracks the minimum with a monotonic deque.
- `r = d − base` is that unit's excess delay.
  - `base` absorbs the clock offset and the fixed path delay.
  - Because the window slides, `base` also follows clock drift and route changes.
- `D_now = now − host_capture(sample now playing) − base`. This is the offset actually in use: NetEq's "playout delay".
- `D_target` is the estimate from 7.3.

**Rules**, modelled on NetEq's stable mode, smart flushing and Chrome's renderer:

1. **Normal.** While `D_target ≤ D_now ≤ D_target + max(r over last 2 s) + 20 ms`, play at 1×.
2. **Gentle catch-up.** Above that band, speed up by at most 3–5%. (NetEq allows up to about 10%, but on speech.)
   - As NetEq does, start only once the stall's samples have left the 2 s window, so the very next burst doesn't empty the buffer.
3. **Jump.** If `D_now − D_target` exceeds about 250–300 ms:
   - cut audio forward so that `D_now = D_target`, with short (5–10 ms) fades;
   - move the video playout point to match.
   - Why this threshold: at 5%, gentle catch-up would need 5–6 s to remove 300 ms, which is where a jump starts to feel better. For comparison, NetEq's smart flush caps queued audio at about 600 ms.
4. **Video on a jump.** An IPPP chain can't skip P frames; libwebrtc only skips forward to a key frame already in the buffer.
   - Decode every pending frame in order, but display only the frame due at the new playout point. Chrome does the same: it decodes the burst and shows the newest due frame at each vsync.
   - If a key frame is in the queue, drop to the newest one.
   - If the backlog is too long to decode quickly (say more than 1 s of frames), request a key frame and freeze until it arrives.
5. **During a stall.**
   - Fade audio to silence over 10–20 ms rather than repeating pitch periods. NetEq's concealment is tuned for speech and fades to noise anyway.
   - Hold the last video frame.
   - When data resumes, check rule 3, then 2, then 1.
   - Before resuming, wait until about half of `D_target` is buffered (NetEq's 50% postpone rule), so playback doesn't underrun again straight away.
6. **Never fall further behind.**
   - If jumps keep firing, the link can't carry the bitrate. Tell the host to cut bitrate or frame rate.
   - No playout policy can fix a throughput deficit.

### 7.3 Sizing and adapting one shared playout delay

- **One clock for both streams.**
  - Present every unit at `host_capture + base + D_now`.
  - Audio is scheduled in AudioContext time, mapped with `getOutputTimestamp()`. Video is scheduled in `performance.now()` time at each `requestAnimationFrame`.
  - Capture timestamps from one host clock replace RTCP sender reports and the synchronizer, and sync is exact from the first packet. WebRTC needs 5–10 s before it syncs at all, then 10–40 s to get within about 30 ms (4.3).
- **The target:**
  ```
  D_target = clamp( max(Q95_audio, Q95_video + decode_p95 + render_margin), D_min, D_max )
  ```
  - Each Q95 is NetEq's estimator run over `r`: the per-500 ms maximum, a histogram of 20 ms buckets (10 ms buckets suit a small D better), the 0.95 quantile, and forgetting.
  - Measuring video at the last byte captures how long large frames take to serialize over TCP. libwebrtc models the same effect with its frame-size Kalman term.
  - `render_margin` is about 10 ms of render delay plus one vsync.
- **Grow fast, shrink slowly** (NetEq's asymmetry):
  - **On an underrun,** the timeline stretches by the stall, as NetEq's does. Rules 2 and 3 then decide whether to keep that extra delay.
  - **On a higher target,** slow down by up to 3–5% until it is reached (NetEq's preemptive expand), or simply let the next stall raise it.
  - **On a lower target,** come down only through rule 2, after the 2 s stable wait.
  - **Target decay.** NetEq's 0.983 per 500 ms has a half-life of about 20 s, and can take about 90 s to fall after a long rough patch. For near-live viewing, 0.95 per 500 ms (half-life ≈ 7 s) is a reasonable faster choice.
- **Changing audio speed without wrecking music.**
  - **Resampling** changes pitch: 1% is about 17 cents and 5% about 85 cents, which is noticeable on music. Keep it to 1–2% for steady correction. For clock drift (tens of ppm) it is inaudible.
  - **Time-domain cuts**, NetEq style, keep pitch but are only clean on periodic or quiet passages (correlation above 0.9, or low energy). On dense music, prefer a single crossfaded jump at a quiet moment.
  - Opus CELT at 510 kb/s and 24-bit PCM are music-grade, while NetEq's stretcher is tuned for speech.
- **Video simply follows the shared clock.**
  - At each vsync, show the newest decoded frame that is due, and drop older frames that were never shown. This is what Chrome's renderer does.
  - When `D_now` shrinks, frames simply show a little earlier.
  - libwebrtc turns video jitter buffering off below 5 fps. With a shared clock, keep D anyway, so sparse screen frames stay aligned with the audio.
- **Sync budget.**
  - With one clock, the remaining error is output latency: audio adds the AudioContext's output latency, and video adds decode, canvas and display time (about 1–2 vsyncs). Subtract the audio output latency from audio's schedule.
  - Aim for |A − V| of 20–30 ms or less. WebRTC's dead zone is 30 ms, and the ITU detection thresholds are +45 / −125 ms.
- **Mouse pointer.**
  - Without a timestamp, the pointer leads the video by D.
  - Either timestamp it on the host and schedule it on the same clock, or draw it at the position recorded with the frame being displayed.

### 7.4 Suggested starting values

| Parameter | WebRTC value | Suggested start [I] |
|---|---|---|
| Window for `base` (min delay) | 2 s (NetEq) | 2 s; try 5–10 s if the relay path is steady |
| Jitter sample | max per 500 ms | same |
| Histogram | 100 × 20 ms | 200 × 10 ms (0–2 s) |
| Quantile | 0.95 | 0.95 |
| Forgetting per sample | 0.983 | 0.95–0.983 |
| Initial D | 80 ms (audio) | 100 ms |
| D_min | 20 ms (one bucket) + 10 ms render | 40 ms |
| D_max | 1.5–3 s audio, 10 s video | 500 ms |
| Wait before shrinking | spike must leave the 2 s history | 2 s |
| Catch-up speed | up to ~10% (speech) | 3–5% (1–2% if resampling music) |
| Jump threshold | 600 ms queued (trial); full flush at 2–4 s | `D_now − D_target` > 250–300 ms |
| Resume after a gap | 50% of target buffered | 50% of `D_target` |
| Key-frame request repeat / host minimum gap | 200 ms / 300 ms | same |
| Static screens | repeat every 1 s; sharpen until QP converges | same idea, if the host encoder allows |

### 7.5 Things to check in the browsers (unverified)

- I did not check WebKit source for the browser APIs above. Before relying on them in iOS Safari, test:
  - `AudioContext.getOutputTimestamp()`;
  - `outputLatency`;
  - how the AudioWorklet's clock behaves in a backgrounded tab.
- Test on the Simulator and on a device, and fall back to a measured constant for output latency.
- Safari's WebRTC stack is libwebrtc (WebKit's `LibWebRTC*` backends), so sections 2–4 also describe Safari's WebRTC. That doesn't matter for a WebCodecs pipeline.

---

## 8. Gaps and disagreements

- **Discord publishes little about playout.** It gives no latency figure, no jitter-buffer design and no Go Live simulcast details. Its 2024 post implies one encode bound by the slowest viewer.
- **support.discord.com refused direct fetches.** Tier and viewer numbers come from search-engine extracts.
- **AV1 transcoding.** NVIDIA's 2023 claim that Discord transcodes AV1 conflicts with Discord's own codec-renegotiation description and with end-to-end encryption.
- **DAVE dates.** The DAVE whitepaper planned enforcement in 2025; the later docs and blog say 1 March 2026 (via helper).
- **NetEq decay speed.** webrtcHacks' NetEq example (3.5 s) assumes the histogram updates on every packet. The current default updates every 500 ms, giving about 87 s for the same case.
- **Video delay rate limit.** libwebrtc `main` has no limit on how fast the video delay changes; M120 still declares the old 100 ms/s limit.
- **Field trials.** Chrome's Finch values (for example NetEq smart flushing, or forcing the playout-delay extension) are not visible, so "default" here means the code default.
- **Music.** No primary source covers how audible NetEq's time stretching is on music.
- **Safari.** The stable Safari version that ships `jitterBufferTarget` is not confirmed.
- **ITU figures.** The ITU-R BT.1359 numbers come from secondary quotations, not from the PDF itself.

---

## 9. Sources

### Discord (primary)

- [P1] How Discord Handles Two and Half Million Concurrent Voice Users using WebRTC (2018-09-10)
- [P2] How It All Goes Live: an overview of Discord's streaming technology (2024-03-05)
- [P3] From Blocky to Brilliant: improving video quality on Discord Go Live on AMD GPUs (2024-05-01)
- [P4] How to Stream to Discord from desktop or mobile (2024-12-17)
- [P5] Bringing DAVE to All Discord Platforms (2025-09-02), via helper
- [P6] Changelog, February 20, 2023, via helper
- [P7] DAVE protocol whitepaper, via helper
- [P8] Voice Connections developer docs, via helper
- [P9] Nitro page, via helper
- [P10] Go Live and Screen Share (support), via search
- [P11] Server Boosting FAQ (support), via search
- [P12] Audio and Video Error Codes (support), via search
- [P13] Microsoft Store Codecs for Discord (support), via search

### Secondary

- [S1] NVIDIA, Discord AV1 (2023-02-24)
- [S2] Engadget, Go Live launch (2019-08-09)
- [S3] Discord Userdoccers, unofficial voice-connection docs
- [S4] Discord-video-stream community library
- [S6] Discord community feature requests
- [S7] Two low-credibility latency pages: [one][s7a], [two][s7b]
- [webrtcHacks: How WebRTC's NetEQ jitter buffer provides smooth audio (2025-06-03)][wh-neteq]

### libwebrtc: NetEq

- [design doc][neteq-doc], [packet_arrival_history.cc][neteq-pah], [decision_logic.cc][neteq-dl], [decision_logic.h][neteq-dl-h], [underrun_optimizer.cc][neteq-uo], [delay_manager.cc][neteq-dm], [delay_manager.h][neteq-dm-h], [histogram.cc][neteq-hist], [delay_constraints.cc][neteq-dc], [neteq_impl.cc][neteq-impl], [time_stretch.cc][neteq-ts], [time_stretch.h][neteq-ts-h], [accelerate.cc][neteq-acc], [expand.cc][neteq-exp], [expand.h][neteq-exp-h], [packet_buffer.cc][neteq-pb], [packet_buffer.h][neteq-pb-h], [api/neteq/neteq.h][neteq-h], [api/peer_connection_interface.h][pc-iface]
- Commits: [Rewrite NetEq stable delay mode (2023-03-31)][neteq-commit-stable], [Default enable NetEq experiments (2023-11-09)][neteq-commit-default]

### libwebrtc: video, sync and screen share

- [timing.cc][vid-timing], [M120 timing.h][vid-timing-m120], [decode_time_percentile_filter.cc][vid-dtpf], [call/video_receive_stream.h][vid-rs-h], [video_stream_buffer_controller.cc][vid-vsbc], [jitter_estimator.cc][vid-je], [frame_delay_variation_kalman_filter.cc][vid-kf], [timestamp_extrapolator.h][vid-te-h], [frame_helpers.cc][vid-fh], [frame_decode_timing.cc][vid-fdt], [frame_decode_timing.h][vid-fdt-h], [api/video/frame_buffer.cc][api-fb], [video_receive_stream2.cc][vid-rs2], [video_receive_stream2.h][vid-rs2-h], [rtp_video_stream_receiver2.cc][vid-rvsr2], [nack_requester.cc][vid-nack], [rtcp_receiver.cc][rtcp-recv], [encoder_rtcp_feedback.cc][enc-fb], [playout-delay README][pd-readme], [rtp_header_extensions.h][rtp-hdrext], [rtp_sender_video.cc][rtp-sv], [pc/jitter_buffer_delay.cc][pc-jbd]
- [rtp_streams_synchronizer2.cc][sync2], [stream_synchronization.cc][sync], [rtp_to_ntp_estimator.cc][rtp2ntp], [rtcp_sender.cc][rtcp-sender]
- [webrtc_video_engine.cc][wve], [video_stream_encoder.cc][vse], [video_stream_encoder_resource_manager.cc][vserm], [frame_cadence_adapter.cc][fca], [frame_cadence_adapter.h][fca-h]

### Chromium

- [timer_based_tick_provider.h][cr-tick], [rtc_rtp_receiver.cc][cr-rtp-receiver], [media_stream_remote_video_source.cc][cr-mrvs], [web_media_player_ms_compositor.cc][cr-compositor], [video_renderer_algorithm.cc][cr-vra], [low_latency_video_renderer_algorithm.cc][cr-llvra], [user_media_processor.cc][cr-ump], [media_stream_video_track.cc][cr-msvt]

### Standards and other

- [W3C MediaStreamTrack Content Hints][mst-hint], [W3C webrtc-pc Editor's Draft][webrtc-pc], [Safari Technology Preview 242 release notes][stp242]
- [RFC 3550][rfc3550], [RFC 4585 §6.3.1 (PLI)][rfc4585], [RFC 5104 §4.3.1 (FIR)][rfc5104], [RFC 6298][rfc6298], [draft-ietf-rmcat-gcc-02][gcc], [ITU-R BT.1359-1][itu1359]

[P1]: https://discord.com/blog/how-discord-handles-two-and-half-million-concurrent-voice-users-using-webrtc
[P2]: https://discord.com/blog/how-it-all-goes-live-an-overview-of-discords-streaming-technology
[P3]: https://discord.com/blog/from-blocky-to-brilliant-improving-video-quality-on-discord-go-live-on-amd-gpus
[P4]: https://discord.com/blog/how-to-stream-to-discord-from-desktop-or-mobile
[P5]: https://canary.discord.com/blog/bringing-dave-to-all-discord-platforms
[P6]: https://canary.discord.com/blog/discord-update-february-20-2023-changelog
[P7]: https://daveprotocol.com/
[P8]: https://docs.discord.com/developers/topics/voice-connections
[P9]: https://discord.com/nitro
[P10]: https://support.discord.com/hc/en-us/articles/360040816151-Go-Live-and-Screen-Share
[P11]: https://support.discord.com/hc/en-us/articles/360028038352-Server-Boosting-FAQ
[P12]: https://support.discord.com/hc/en-us/articles/30952914470807-Discord-Audio-and-Video-Error-Codes-Troubleshooting-Guide
[P13]: https://support.discord.com/hc/en-us/articles/37976724130711-Microsoft-Store-Codecs-for-Discord
[S1]: https://www.nvidia.com/en-us/geforce/news/nvidia-studio-discord-av1/
[S2]: https://www.engadget.com/2019-08-09-discord-s-go-live-lets-gamers-stream-to-up-to-10-people.html
[S3]: https://discord-userdoccers.vercel.app/topics/voice-connections
[S4]: https://github.com/Discord-RE/Discord-video-stream
[S6]: https://support.discord.com/hc/en-us/community/posts/360049940851-Individually-Adjust-Stream-Quality-for-Go-Live-Feature
[S7]: https://lifetips.alibaba.com/tech-efficiency/you-can-now-share-your-smartphone-screen-in-the-discord
[s7a]: https://lifetips.alibaba.com/tech-efficiency/you-can-now-share-your-smartphone-screen-in-the-discord
[s7b]: https://www.alibaba.com/product-insights/discord-vs-zoom-for-gaming-streams-fps-preservation.html
[wh-neteq]: https://webrtchacks.com/how-webrtcs-neteq-jitter-buffer-provides-smooth-audio/
[neteq-doc]: https://webrtc.googlesource.com/src/+/refs/heads/main/modules/audio_coding/neteq/g3doc/index.md
[neteq-pah]: https://webrtc.googlesource.com/src/+/refs/heads/main/modules/audio_coding/neteq/packet_arrival_history.cc
[neteq-dl]: https://webrtc.googlesource.com/src/+/refs/heads/main/modules/audio_coding/neteq/decision_logic.cc
[neteq-dl-h]: https://webrtc.googlesource.com/src/+/refs/heads/main/modules/audio_coding/neteq/decision_logic.h
[neteq-uo]: https://webrtc.googlesource.com/src/+/refs/heads/main/modules/audio_coding/neteq/underrun_optimizer.cc
[neteq-dm]: https://webrtc.googlesource.com/src/+/refs/heads/main/modules/audio_coding/neteq/delay_manager.cc
[neteq-dm-h]: https://webrtc.googlesource.com/src/+/refs/heads/main/modules/audio_coding/neteq/delay_manager.h
[neteq-hist]: https://webrtc.googlesource.com/src/+/refs/heads/main/modules/audio_coding/neteq/histogram.cc
[neteq-dc]: https://webrtc.googlesource.com/src/+/refs/heads/main/modules/audio_coding/neteq/delay_constraints.cc
[neteq-impl]: https://webrtc.googlesource.com/src/+/refs/heads/main/modules/audio_coding/neteq/neteq_impl.cc
[neteq-ts]: https://webrtc.googlesource.com/src/+/refs/heads/main/modules/audio_coding/neteq/time_stretch.cc
[neteq-ts-h]: https://webrtc.googlesource.com/src/+/refs/heads/main/modules/audio_coding/neteq/time_stretch.h
[neteq-acc]: https://webrtc.googlesource.com/src/+/refs/heads/main/modules/audio_coding/neteq/accelerate.cc
[neteq-exp]: https://webrtc.googlesource.com/src/+/refs/heads/main/modules/audio_coding/neteq/expand.cc
[neteq-exp-h]: https://webrtc.googlesource.com/src/+/refs/heads/main/modules/audio_coding/neteq/expand.h
[neteq-pb]: https://webrtc.googlesource.com/src/+/refs/heads/main/modules/audio_coding/neteq/packet_buffer.cc
[neteq-pb-h]: https://webrtc.googlesource.com/src/+/refs/heads/main/modules/audio_coding/neteq/packet_buffer.h
[neteq-h]: https://webrtc.googlesource.com/src/+/refs/heads/main/api/neteq/neteq.h
[pc-iface]: https://webrtc.googlesource.com/src/+/refs/heads/main/api/peer_connection_interface.h
[neteq-commit-stable]: https://webrtc.googlesource.com/src/+/adfc1601c1262c5c83bfae5287fff0ee015f8a9e
[neteq-commit-default]: https://webrtc.googlesource.com/src/+/7d62fe57025f9a8dbe009021000a106ff5e01077
[vid-timing]: https://webrtc.googlesource.com/src/+/refs/heads/main/modules/video_coding/timing/timing.cc
[vid-timing-m120]: https://webrtc.googlesource.com/src/+/refs/branch-heads/6099/modules/video_coding/timing/timing.h
[vid-dtpf]: https://webrtc.googlesource.com/src/+/refs/heads/main/modules/video_coding/timing/decode_time_percentile_filter.cc
[vid-rs-h]: https://webrtc.googlesource.com/src/+/refs/heads/main/call/video_receive_stream.h
[vid-vsbc]: https://webrtc.googlesource.com/src/+/refs/heads/main/video/video_stream_buffer_controller.cc
[vid-je]: https://webrtc.googlesource.com/src/+/refs/heads/main/video/timing/jitter_estimator.cc
[vid-kf]: https://webrtc.googlesource.com/src/+/refs/heads/main/video/timing/frame_delay_variation_kalman_filter.cc
[vid-te-h]: https://webrtc.googlesource.com/src/+/refs/heads/main/video/timing/timestamp_extrapolator.h
[vid-fh]: https://webrtc.googlesource.com/src/+/refs/heads/main/modules/video_coding/frame_helpers.cc
[vid-fdt]: https://webrtc.googlesource.com/src/+/refs/heads/main/video/frame_decode_timing.cc
[vid-fdt-h]: https://webrtc.googlesource.com/src/+/refs/heads/main/video/frame_decode_timing.h
[api-fb]: https://webrtc.googlesource.com/src/+/refs/heads/main/api/video/frame_buffer.cc
[vid-rs2]: https://webrtc.googlesource.com/src/+/refs/heads/main/video/video_receive_stream2.cc
[vid-rs2-h]: https://webrtc.googlesource.com/src/+/refs/heads/main/video/video_receive_stream2.h
[vid-rvsr2]: https://webrtc.googlesource.com/src/+/refs/heads/main/video/rtp_video_stream_receiver2.cc
[vid-nack]: https://webrtc.googlesource.com/src/+/refs/heads/main/modules/video_coding/nack_requester.cc
[rtcp-recv]: https://webrtc.googlesource.com/src/+/refs/heads/main/modules/rtp_rtcp/source/rtcp_receiver.cc
[enc-fb]: https://webrtc.googlesource.com/src/+/refs/heads/main/video/encoder_rtcp_feedback.cc
[pd-readme]: https://webrtc.googlesource.com/src/+/refs/heads/main/docs/native-code/rtp-hdrext/playout-delay/README.md
[rtp-hdrext]: https://webrtc.googlesource.com/src/+/refs/heads/main/modules/rtp_rtcp/source/rtp_header_extensions.h
[rtp-sv]: https://webrtc.googlesource.com/src/+/refs/heads/main/modules/rtp_rtcp/source/rtp_sender_video.cc
[pc-jbd]: https://webrtc.googlesource.com/src/+/refs/heads/main/pc/jitter_buffer_delay.cc
[sync2]: https://webrtc.googlesource.com/src/+/refs/heads/main/video/rtp_streams_synchronizer2.cc
[sync]: https://webrtc.googlesource.com/src/+/refs/heads/main/video/stream_synchronization.cc
[rtp2ntp]: https://webrtc.googlesource.com/src/+/refs/heads/main/rtc_base/rtp_to_ntp_estimator.cc
[rtcp-sender]: https://webrtc.googlesource.com/src/+/refs/heads/main/modules/rtp_rtcp/source/rtcp_sender.cc
[wve]: https://webrtc.googlesource.com/src/+/refs/heads/main/media/engine/webrtc_video_engine.cc
[vse]: https://webrtc.googlesource.com/src/+/refs/heads/main/video/video_stream_encoder.cc
[vserm]: https://webrtc.googlesource.com/src/+/refs/heads/main/video/adaptation/video_stream_encoder_resource_manager.cc
[fca]: https://webrtc.googlesource.com/src/+/refs/heads/main/video/frame_cadence_adapter.cc
[fca-h]: https://webrtc.googlesource.com/src/+/refs/heads/main/video/frame_cadence_adapter.h
[cr-tick]: https://chromium.googlesource.com/chromium/src/+/refs/heads/main/third_party/webrtc_overrides/timer_based_tick_provider.h
[cr-rtp-receiver]: https://chromium.googlesource.com/chromium/src/+/refs/heads/main/third_party/blink/renderer/modules/peerconnection/rtc_rtp_receiver.cc
[cr-mrvs]: https://chromium.googlesource.com/chromium/src/+/refs/heads/main/third_party/blink/renderer/modules/peerconnection/media_stream_remote_video_source.cc
[cr-compositor]: https://chromium.googlesource.com/chromium/src/+/refs/heads/main/third_party/blink/renderer/modules/mediastream/web_media_player_ms_compositor.cc
[cr-vra]: https://chromium.googlesource.com/chromium/src/+/refs/heads/main/media/filters/video_renderer_algorithm.cc
[cr-llvra]: https://chromium.googlesource.com/chromium/src/+/refs/heads/main/third_party/blink/renderer/modules/mediastream/low_latency_video_renderer_algorithm.cc
[cr-ump]: https://chromium.googlesource.com/chromium/src/+/refs/heads/main/third_party/blink/renderer/modules/mediastream/user_media_processor.cc
[cr-msvt]: https://chromium.googlesource.com/chromium/src/+/refs/heads/main/third_party/blink/renderer/modules/mediastream/media_stream_video_track.cc
[mst-hint]: https://www.w3.org/TR/mst-content-hint/
[webrtc-pc]: https://w3c.github.io/webrtc-pc/
[stp242]: https://developer.apple.com/documentation/safari-technology-preview-release-notes/stp-release-242
[rfc3550]: https://www.rfc-editor.org/rfc/rfc3550#section-6.4.1
[rfc4585]: https://www.rfc-editor.org/rfc/rfc4585#section-6.3.1
[rfc5104]: https://www.rfc-editor.org/rfc/rfc5104#section-4.3.1
[rfc6298]: https://www.rfc-editor.org/rfc/rfc6298#section-2
[gcc]: https://datatracker.ietf.org/doc/html/draft-ietf-rmcat-gcc-02
[itu1359]: https://www.itu.int/dms_pubrec/itu-r/rec/bt/R-REC-BT.1359-1-199811-I!!PDF-E.pdf
