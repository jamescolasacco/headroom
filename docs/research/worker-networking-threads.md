# Worker networking and the page's main thread

Researched 2026-11-28 for the web client's audio path. Source read at these revisions (all 2026-11-28):

- WebKit `862e1827a0d4` ([WebKit/WebKit](https://github.com/WebKit/WebKit/tree/862e1827a0d4bac1c761e9d44abd96fc11062f8f))
- Chromium `7bef99d9a8d6` ([chromium/src](https://source.chromium.org/chromium/chromium/src/+/7bef99d9a8d677aa63b391a7c3f7f50661ce63fa:))
- Firefox `0a8b275f07ab` ([mozilla-firefox/firefox](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/))

Labels:

- **(verified)**: read in the cited primary source: code, spec, bug tracker or vendor page.
- **(inferred)**: my conclusion from verified facts. It is not stated in a source and not traced in code.
- **(report)**: a third party's measurement filed on a vendor's bug tracker. No vendor has confirmed it.
- **(unverified)**: a vendor page that would not load for me. I saw its text only in a search engine's copy.

## 1. The question

The page receives a small binary audio packet every 2.5–20 ms over a WebSocket. It plays them through an AudioWorklet that holds about 120 ms of sound. The page's main thread sometimes blocks for 300–500 ms (layout, a large DOM change, garbage collection).

Does moving the WebSocket into a dedicated Worker keep packets flowing during such a block? The new path would be Worker → MessagePort → AudioWorkletProcessor. If delivery still waits for the main thread, what else could keep the audio playing?

For each engine, three paths were traced: (1) WebSocket messages in a dedicated worker; (2) `fetch()` body chunks read in a dedicated worker; (3) MessagePort messages from a worker to an AudioWorkletGlobalScope, and `AudioWorkletNode.port`.

## 2. Short answer

| Path | Chromium / Blink | WebKit (every shipping Safari, iOS browser, WKWebView) | Gecko (Firefox) |
|---|---|---|---|
| WebSocket in a dedicated worker | Received on the worker thread. The main thread is not involved. (verified) | Received on the page's main thread, then posted to the worker. Fixed in WebKit main on 2026-11-10; not yet released. (verified) | Received on the content process's main thread, then posted to the worker. (verified) |
| `fetch()` body in a dedicated worker | Worker thread. (verified) | Main thread, then posted to the worker. (verified) | Bypasses the content process's main thread since Firefox 112. (verified) |
| MessagePort, worker → AudioWorklet | Delivered straight to the worklet thread. (verified) | Through the main thread several times, plus a round trip to the Networking process. (verified) | Through PBackground to the audio graph thread. The page's main thread is not involved. (verified) |
| `AudioWorkletNode.port` | Node side on the main thread, as specified. Processor side on the worklet thread. (verified) | Node side on the main thread. The processor side also goes through the main thread and the Networking process. (verified) | Node side on the main thread. Processor side through PBackground on the graph thread. (verified) |

**Chromium:** Edge, Android Chrome and WebView2 run the same code (inferred), and Microsoft documents WebView2 as Chromium-based Edge ([WebView2](https://learn.microsoft.com/en-us/microsoft-edge/webview2/)). Here a worker WebSocket plus a MessagePort to the worklet keeps flowing through a main-thread block. SharedArrayBuffer is optional.

**WebKit:** In every WebKit build Apple has shipped, moving the WebSocket into a worker changes nothing. The worker's socket, its `fetch()` and its MessagePort to the worklet all wait for the page's main thread.

- WebKit [326248@main](https://commits.webkit.org/326248@main) (2026-11-10, [bug 325495](https://bugs.webkit.org/show_bug.cgi?id=325495)) moved worker WebSocket receive and send off the main thread. Connecting still uses the main thread.
- That commit is newer than Safari Technology Preview 257, whose range ends at 326096@main ([STP 257](https://webkit.org/blog/18652/release-notes-for-safari-technology-preview-257/)). No Safari release contains it. (verified)
- The fix does not touch `fetch()`, MessagePort or WebTransport. Even after it ships, a worker socket that feeds the worklet through a MessagePort would still stall. Only a SharedArrayBuffer between worker and worklet avoids that. (inferred)

**Gecko:** A worker WebSocket still goes through the content process's main thread. Worker `fetch()`, WebTransport and MessagePort do not.

A third-party measurement on the WebKit tracker agrees with these traces. A dedicated worker's `fetch()` and WebSocket send completed only after a 2 s main-thread block in Safari 26.6.2. Firefox 146 delayed only the worker's WebSocket and XHR. Chromium 145 delayed nothing ([bug 326901](https://bugs.webkit.org/show_bug.cgi?id=326901), status NEW). (report)

## 3. Evidence per engine

### 3.1 What the specs require

- **HTML.** Each agent has its own event loop: window, worker or worklet. The standard notes that event loops need not match threads. It also notes that worker agents which can block effectively require their own threads ([HTML §8.1.7.1](https://html.spec.whatwg.org/multipage/webappapis.html#window-event-loop), last updated 27 Nov 2026). (verified)
- **WebSockets.** Received messages are queued as tasks on the WebSocket task source ([WebSockets §4](https://websockets.spec.whatwg.org/#feedback-from-the-protocol), 12 Nov 2026). (verified)
- **Fetch.** Fetch queues its tasks to a *task destination*, which is a global object or a parallel queue ([queue a fetch task](https://fetch.spec.whatwg.org/#queue-a-fetch-task), [task destination](https://fetch.spec.whatwg.org/#fetch-params-task-destination), 20 Nov 2026). (verified)
- **Web Audio.** It separates a *control thread* from a *rendering thread* ([control thread](https://webaudio.github.io/web-audio-api/#control-thread), [rendering thread](https://webaudio.github.io/web-audio-api/#rendering-thread)). `AudioWorkletNode.port` and `AudioWorkletProcessor.port` are the two ends of one MessagePort pair ([node port](https://webaudio.github.io/web-audio-api/#dom-audioworkletnode-port), [processor port](https://webaudio.github.io/web-audio-api/#dom-audioworkletprocessor-port)). (verified)

So nothing in the specs makes a worker's networking wait on the window's event loop. Doing so is an implementation choice. (inferred)

### 3.2 Chromium / Blink

**1. WebSocket in a worker: worker thread.** (verified)

- `DOMWebSocket` creates `WebSocketChannelImpl` directly on its own execution context. There is no worker-to-main bridge ([dom_websocket.cc L269–274](https://source.chromium.org/chromium/chromium/src/+/7bef99d9a8d677aa63b391a7c3f7f50661ce63fa:third_party/blink/renderer/modules/websockets/dom_websocket.cc;l=269-274)). The interface is exposed to workers ([websocket.idl L38](https://source.chromium.org/chromium/chromium/src/+/7bef99d9a8d677aa63b391a7c3f7f50661ce63fa:third_party/blink/renderer/modules/websockets/websocket.idl;l=38)).
- The channel binds its Mojo receivers, its `WebSocket` remote and its data-pipe watchers to the context's `kNetworking` task runner ([websocket_channel_impl.cc L262–283](https://source.chromium.org/chromium/chromium/src/+/7bef99d9a8d677aa63b391a7c3f7f50661ce63fa:third_party/blink/renderer/modules/websockets/websocket_channel_impl.cc;l=262-283), [L591–608](https://source.chromium.org/chromium/chromium/src/+/7bef99d9a8d677aa63b391a7c3f7f50661ce63fa:third_party/blink/renderer/modules/websockets/websocket_channel_impl.cc;l=591-608)). It gets its connector from the context's own interface broker ([L366–378](https://source.chromium.org/chromium/chromium/src/+/7bef99d9a8d677aa63b391a7c3f7f50661ce63fa:third_party/blink/renderer/modules/websockets/websocket_channel_impl.cc;l=366-378)).
- A worker's task runners belong to the worker thread ([worker_or_worklet_global_scope.cc L547–551](https://source.chromium.org/chromium/chromium/src/+/7bef99d9a8d677aa63b391a7c3f7f50661ce63fa:third_party/blink/renderer/core/workers/worker_or_worklet_global_scope.cc;l=547-551)). Its broker is bound on the worker thread ([worker_global_scope.cc L979–982](https://source.chromium.org/chromium/chromium/src/+/7bef99d9a8d677aa63b391a7c3f7f50661ce63fa:third_party/blink/renderer/core/workers/worker_global_scope.cc;l=979-982)).
- A Mojo watcher posts its notification straight to the sequence it is bound to ([simple_watcher.cc L86–102](https://source.chromium.org/chromium/chromium/src/+/7bef99d9a8d677aa63b391a7c3f7f50661ce63fa:mojo/public/cpp/system/simple_watcher.cc;l=86-102)).

**2. `fetch()` body in a worker: worker thread.** (verified)

- A worker builds its own `ResourceFetcher` with its own task runners and a `LoaderFactoryForWorker` ([worker_or_worklet_global_scope.cc L426–447](https://source.chromium.org/chromium/chromium/src/+/7bef99d9a8d677aa63b391a7c3f7f50661ce63fa:third_party/blink/renderer/core/workers/worker_or_worklet_global_scope.cc;l=426-447)).
- The URL loader sends the request with that task runner, and its Mojo client is bound to it ([url_loader.cc L303–304](https://source.chromium.org/chromium/chromium/src/+/7bef99d9a8d677aa63b391a7c3f7f50661ce63fa:third_party/blink/renderer/platform/loader/fetch/url_loader/url_loader.cc;l=303-304), [resource_request_sender.cc L297–309](https://source.chromium.org/chromium/chromium/src/+/7bef99d9a8d677aa63b391a7c3f7f50661ce63fa:third_party/blink/renderer/platform/loader/fetch/url_loader/resource_request_sender.cc;l=297-309)).
- The body is read from a data pipe that is watched on the same task runner ([url_loader.cc L573–577](https://source.chromium.org/chromium/chromium/src/+/7bef99d9a8d677aa63b391a7c3f7f50661ce63fa:third_party/blink/renderer/platform/loader/fetch/url_loader/url_loader.cc;l=573-577), [resource_loader.cc L287–294](https://source.chromium.org/chromium/chromium/src/+/7bef99d9a8d677aa63b391a7c3f7f50661ce63fa:third_party/blink/renderer/platform/loader/fetch/resource_loader.cc;l=287-294), [L809–811](https://source.chromium.org/chromium/chromium/src/+/7bef99d9a8d677aa63b391a7c3f7f50661ce63fa:third_party/blink/renderer/platform/loader/fetch/resource_loader.cc;l=809-811), [data_pipe_bytes_consumer.cc L40–47](https://source.chromium.org/chromium/chromium/src/+/7bef99d9a8d677aa63b391a7c3f7f50661ce63fa:third_party/blink/renderer/platform/loader/fetch/data_pipe_bytes_consumer.cc;l=40-47)).

**3. MessagePort into the AudioWorklet: straight to the worklet thread.** (verified)

- A port is a Mojo `Connector`. It receives on its execution context's `kPostedMessage` task runner and dispatches the event in `Accept` ([message_port.cc L100–112](https://source.chromium.org/chromium/chromium/src/+/7bef99d9a8d677aa63b391a7c3f7f50661ce63fa:third_party/blink/renderer/core/messaging/message_port.cc;l=100-112), [L227](https://source.chromium.org/chromium/chromium/src/+/7bef99d9a8d677aa63b391a7c3f7f50661ce63fa:third_party/blink/renderer/core/messaging/message_port.cc;l=227), [L266–268](https://source.chromium.org/chromium/chromium/src/+/7bef99d9a8d677aa63b391a7c3f7f50661ce63fa:third_party/blink/renderer/core/messaging/message_port.cc;l=266-268), [L374–408](https://source.chromium.org/chromium/chromium/src/+/7bef99d9a8d677aa63b391a7c3f7f50661ce63fa:third_party/blink/renderer/core/messaging/message_port.cc;l=374-408), [connector.cc L165–169](https://source.chromium.org/chromium/chromium/src/+/7bef99d9a8d677aa63b391a7c3f7f50661ce63fa:mojo/public/cpp/bindings/lib/connector.cc;l=165-169)).
- For a threaded worklet, that task runner belongs to the worklet's own thread ([worklet_global_scope.cc L353–357](https://source.chromium.org/chromium/chromium/src/+/7bef99d9a8d677aa63b391a7c3f7f50661ce63fa:third_party/blink/renderer/core/workers/worklet_global_scope.cc;l=353-357)).
- `AudioWorkletNode` creates a MessageChannel on the main thread. It keeps `port1` and detaches `port2` to the processor ([audio_worklet_node.cc L161–167](https://source.chromium.org/chromium/chromium/src/+/7bef99d9a8d677aa63b391a7c3f7f50661ce63fa:third_party/blink/renderer/modules/webaudio/audio_worklet_node.cc;l=161-167)). The processor is then created on the rendering thread ([audio_worklet_messaging_proxy.cc L43–61](https://source.chromium.org/chromium/chromium/src/+/7bef99d9a8d677aa63b391a7c3f7f50661ce63fa:third_party/blink/renderer/modules/webaudio/audio_worklet_messaging_proxy.cc;l=43-61)). Messages to `node.port` therefore need the main thread, as specified.
- Rendering requests are posted to the worklet's task runner ([audio_destination.cc L188–196](https://source.chromium.org/chromium/chromium/src/+/7bef99d9a8d677aa63b391a7c3f7f50661ce63fa:third_party/blink/renderer/platform/audio/audio_destination.cc;l=188-196)). Top-level frames get a real-time worklet thread and iframes a semi-real-time one ([audio_worklet_messaging_proxy.cc L201–217](https://source.chromium.org/chromium/chromium/src/+/7bef99d9a8d677aa63b391a7c3f7f50661ce63fa:third_party/blink/renderer/modules/webaudio/audio_worklet_messaging_proxy.cc;l=201-217)).

**Caveats:** I did not trace whether a main-thread garbage collection can pause a worker. Each worker has its own JS heap, so I assume it cannot (inferred). Chromium's own AudioWorklet guidance advises against MessagePort for the real-time data path, citing allocation and messaging latency, and shows a Worker + SharedArrayBuffer ring buffer instead ([Audio worklet design pattern](https://developer.chrome.com/blog/audio-worklet-design-pattern), Hongchan Choi). (verified)

### 3.3 WebKit (Safari on macOS, all browsers on iOS/iPadOS, WKWebView)

**How IPC reaches the page.** (verified)

- Networking runs in the Networking process. The WebContent process's `NetworkProcessConnection` is opened on the main run loop ([NetworkProcessConnection.cpp L89–93](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebKit/WebProcess/Network/NetworkProcessConnection.cpp#L89-L93), [Connection.h L478](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebKit/Platform/IPC/Connection.h#L478), [WebProcess.cpp L1471–1473](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebKit/WebProcess/WebProcess.cpp#L1471-L1473)).
- That connection dispatches four kinds of message from the main thread:
  - resource-load data (`WebResourceLoader`)
  - WebSocket frames (`WebSocketChannel`)
  - WebTransport messages
  - MessagePort "messages available" notices

  Sources: [NetworkProcessConnection.cpp L106–137](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebKit/WebProcess/Network/NetworkProcessConnection.cpp#L106-L137), [L318–321](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebKit/WebProcess/Network/NetworkProcessConnection.cpp#L318-L321).
- Raw IPC arrives on a separate `com.apple.IPC.ReceiveQueue`, which hands each message to whichever receive queue was registered for it ([Connection.cpp L350](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebKit/Platform/IPC/Connection.cpp#L350), [ConnectionCocoa.mm L203–206](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebKit/Platform/IPC/cocoa/ConnectionCocoa.mm#L203-L206), [L336–380](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebKit/Platform/IPC/cocoa/ConnectionCocoa.mm#L336-L380), [Connection.cpp L1179–1200](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebKit/Platform/IPC/Connection.cpp#L1179-L1200)).

**1. WebSocket in a worker, as shipped: through the main thread.** (verified)

- Before 326248@main, a worker WebSocket always got a `WorkerThreadableWebSocketChannel` ([ThreadableWebSocketChannel.cpp L61–69 at the parent commit](https://github.com/WebKit/WebKit/blob/edaf3dff024b701cf9d9762baaa31c90d13645e5/Source/WebCore/Modules/websockets/ThreadableWebSocketChannel.cpp#L61-L69)).
- That channel's `Peer` lives on the main thread and owns a Document-based channel ([WorkerThreadableWebSocketChannel.cpp L148–154](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/Modules/websockets/WorkerThreadableWebSocketChannel.cpp#L148-L154)).
- Each binary message reaches `Peer::didReceiveBinaryData` on the main thread, which then posts it to the worker ([L269–280](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/Modules/websockets/WorkerThreadableWebSocketChannel.cpp#L269-L280)).

**1b. WebSocket in a worker in WebKit main since 2026-11-10: worker thread.** (verified)

- For a worker, `ThreadableWebSocketChannel::create` first asks the provider for a worker channel ([L62–74](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/Modules/websockets/ThreadableWebSocketChannel.cpp#L62-L74)). WebKit2's provider returns one built on the worker ([WebSocketProvider.cpp L47–57](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebKit/WebProcess/Network/WebSocketProvider.cpp#L47-L57)).
- That channel registers a receive queue for its worker context ([WebSocketChannel.cpp L133–141](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebKit/WebProcess/Network/WebSocketChannel.cpp#L133-L141), [Connection.cpp L457–464](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebKit/Platform/IPC/Connection.cpp#L457-L464)).
- That queue posts each message from the IPC thread straight to the worker's run loop ([MessageReceiveQueues.h L80–96](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebKit/Platform/IPC/MessageReceiveQueues.h#L80-L96), [ScriptExecutionContext.cpp L842–853](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/dom/ScriptExecutionContext.cpp#L842-L853), [WorkerOrWorkletGlobalScope.cpp L148–153](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/workers/WorkerOrWorkletGlobalScope.cpp#L148-L153)).
- Connecting still runs a step on the main thread, where the receiver is also registered ([WebSocketChannel.cpp L229–236](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebKit/WebProcess/Network/WebSocketChannel.cpp#L229-L236)). The commit message says the same ([60e7492](https://github.com/WebKit/WebKit/commit/60e7492cd3b71621665c1ce261f8c0a95aefa84c)).
- Legacy WebKit keeps the bridge, per the same commit message. Bug 325495 was filed 2026-09-28 and closed 2026-11-10.

**2. `fetch()` in a worker: through the main thread.** (verified)

- A worker or worklet context gets a `WorkerThreadableLoader` ([ThreadableLoader.cpp L118–132](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/loader/ThreadableLoader.cpp#L118-L132)). Its `MainThreadBridge` creates a `DocumentThreadableLoader` on the main thread ([WorkerThreadableLoader.cpp L182–188](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/loader/WorkerThreadableLoader.cpp#L182-L188)).
- `didReceiveData` arrives there and is posted on to the worker ([L267–270](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/loader/WorkerThreadableLoader.cpp#L267-L270)).
- `WebResourceLoader` is main-thread-only ([WebResourceLoader.cpp L150–159](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebKit/WebProcess/Network/WebResourceLoader.cpp#L150-L159)).

**3. MessagePort between a worker and the AudioWorklet: main thread plus the Networking process.** (verified)

- Workers and worklets both use `WorkerMessagePortChannelProvider` ([MessagePortChannelProvider.cpp L61–70](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/dom/messageports/MessagePortChannelProvider.cpp#L61-L70), [WorkletGlobalScope.cpp L184–188](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/worklets/WorkletGlobalScope.cpp#L184-L188)).
- Its `postMessageToRemote` and `takeAllMessagesForPort` each start with `callOnMainThread` ([WorkerMessagePortChannelProvider.cpp L84–89](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/dom/messageports/WorkerMessagePortChannelProvider.cpp#L84-L89), [L115–136](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/dom/messageports/WorkerMessagePortChannelProvider.cpp#L115-L136)).
- On the main thread, a post either queues the message in-process or sends it to the Networking process ([WebMessagePortChannelProvider.cpp L160–188](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebKit/WebProcess/WebCoreSupport/WebMessagePortChannelProvider.cpp#L160-L188)).
- Taking messages always makes a `TakeAllMessagesForPort` round trip to the Networking process ([L123–158](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebKit/WebProcess/WebCoreSupport/WebMessagePortChannelProvider.cpp#L123-L158)).
- The "messages available" notice runs on the main thread before it is posted to the port's thread ([MessagePort.cpp L81–98](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/dom/MessagePort.cpp#L81-L98), [WebProcess.cpp L1338–1341](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebKit/WebProcess/WebProcess.cpp#L1338-L1341)).
- Only two ports that never left one context use a local queue ([MessagePort.cpp L227–238](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/dom/MessagePort.cpp#L227-L238)).
- `AudioWorkletNode` detaches `port2` through this same provider ([AudioWorkletNode.cpp L96–124](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/Modules/webaudio/AudioWorkletNode.cpp#L96-L124)). The worklet re-entangles it ([AudioWorkletGlobalScope.cpp L191–208](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/Modules/webaudio/AudioWorkletGlobalScope.cpp#L191-L208)).

**4. Rendering keeps going.** Once a worklet is ready, rendering moves to the AudioWorklet thread, which is driven by the audio callback ([BaseAudioContext.cpp L1063–1070](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/Modules/webaudio/BaseAudioContext.cpp#L1063-L1070), [AudioDestinationResampler.cpp L118–148](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/platform/audio/AudioDestinationResampler.cpp#L118-L148)). (verified) So `process()` keeps running through a main-thread block. Only new data stops arriving, and it comes later as a burst (inferred).

WKWebView in apps runs this same WebKit2 code, so it behaves the same way (inferred).

### 3.4 Gecko (Firefox)

**1. WebSocket in a worker: through the content process's main thread.** (verified)

- The open step for a worker runs as a main-thread runnable ([WebSocket.cpp L1240–1251](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/dom/websocket/WebSocket.cpp#1240-1251)). The channel's delivery is retargeted to the `WebSocketImpl`, which forwards it to the worker ([L1965–1969](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/dom/websocket/WebSocket.cpp#1965-1969), [L2836–2864](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/dom/websocket/WebSocket.cpp#2836-2864)).
- Messages arrive in the content process on the `PWebSocket` actor, which is managed by `PNecko`, which is managed by `PContent` ([PWebSocket.ipdl L21–23](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/netwerk/protocol/websocket/PWebSocket.ipdl#21-23), [L52–53](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/netwerk/protocol/websocket/PWebSocket.ipdl#52-53), [PNecko.ipdl L51–55](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/netwerk/ipc/PNecko.ipdl#51-55)).
- Managed actors share their manager's thread ([ipdl.md L1108–1113](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/ipc/docs/ipdl.md#1108-1113)). `WebSocketChannelChild` is constructed only on the main thread ([WebSocketChannelChild.cpp L72–76](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/netwerk/protocol/websocket/WebSocketChannelChild.cpp#72-76)).
- It re-dispatches each received message to the target thread ([L162–185](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/netwerk/protocol/websocket/WebSocketChannelChild.cpp#162-185), [L311–325](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/netwerk/protocol/websocket/WebSocketChannelChild.cpp#311-325)). `Close` from a worker is dispatched to the main thread ([L587–594](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/netwerk/protocol/websocket/WebSocketChannelChild.cpp#587-594)).
- Recent work keeps the actor on the main thread. For example, [bug 2061397](https://bugzilla.mozilla.org/show_bug.cgi?id=2061397) (committed 2026-08-19) moved `WebSocketChannelChild` teardown to the main thread.

**2. `fetch()` in a worker: off the content process's main thread since Firefox 112.** (verified)

- In child processes, a worker's `fetch()` goes through `FetchChild` over the worker's own PBackground actor ([Fetch.cpp L742–778](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/dom/fetch/Fetch.cpp#742-778), [PFetch.ipdl L36–49](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/dom/fetch/PFetch.ipdl#36-49)). The pref that gates this is on by default ([StaticPrefList.yaml L5514–5517](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/modules/libpref/init/StaticPrefList.yaml#5514-5517)). It was turned on in [bug 1812039](https://bugzilla.mozilla.org/show_bug.cgi?id=1812039) (fixed 2023-02-28, Firefox 112).
- A PBackground child is tied to the thread that created it ([BackgroundChild.h L27–32](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/ipc/glue/BackgroundChild.h#27-32)).
- The parent process runs the fetch on its own main thread, which is not the page's ([FetchService.cpp L215–217](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/dom/fetch/FetchService.cpp#215-217)).
- The body comes back as a `RemoteLazyInputStream` or a pipe-backed `IPCStream` ([FetchStreamUtils.cpp L57–69](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/dom/fetch/FetchStreamUtils.cpp#57-69), [IPCStreamUtils.cpp L97–130](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/ipc/glue/IPCStreamUtils.cpp#97-130)). DataPipe callbacks go to the reader's own target ([DataPipe.cpp L52–66](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/ipc/glue/DataPipe.cpp#52-66), [L658–664](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/ipc/glue/DataPipe.cpp#658-664)).
- I did not trace which of the two stream types a streaming response uses (inferred).

**3. MessagePort: PBackground, off the main thread.** (verified)

- Ports connect through the current thread's PBackground ([MessagePort.cpp L715–732](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/dom/messagechannel/MessagePort.cpp#715-732), [PMessagePort.ipdl L18](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/dom/messagechannel/PMessagePort.ipdl#18)). PBackground links any thread to a single background thread in the parent process ([BackgroundChild.h L27–32](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/ipc/glue/BackgroundChild.h#27-32)).
- Gecko runs AudioWorklet script on the MediaTrackGraph thread ([MediaTrackGraph.cpp L1192–1195](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/dom/media/MediaTrackGraph.cpp#1192-1195)). Its port binds PBackground to the graph as serial event target ([AudioWorkletImpl.cpp L94–106](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/dom/media/webaudio/AudioWorkletImpl.cpp#94-106), [AudioWorkletGlobalScope.cpp L306](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/dom/media/webaudio/AudioWorkletGlobalScope.cpp#306)).
- `AudioWorkletNode` keeps `Port1` and hands `Port2` to the processor ([AudioWorkletNode.cpp L738–753](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/dom/media/webaudio/AudioWorkletNode.cpp#738-753), [L792](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/dom/media/webaudio/AudioWorkletNode.cpp#792)).

**4. WebTransport in a worker: worker thread.** (verified) The child endpoint is bound to the global's serial event target ([WebTransport.cpp L405–438](https://searchfox.org/firefox-main/rev/0a8b275f07ab736d8d16f06232ec190270d51f25/dom/webtransport/api/WebTransport.cpp#405-438)). Firefox 114 (2023-06-06) supports WebTransport ([Firefox 114 notes](https://developer.mozilla.org/en-US/docs/Mozilla/Firefox/Releases/114)).

## 4. Options where delivery waits on the main thread

### 4.1 WebKit

Data rates for reference: 48 kHz stereo PCM is 1.536 Mb/s at 16-bit and 2.304 Mb/s at 24-bit (inferred: arithmetic). Opus runs from 6 to 510 kb/s ([RFC 6716 §2.1.1](https://www.rfc-editor.org/rfc/rfc6716#section-2.1.1)). (verified)

| Option | Availability | Works from a worker | Thread that delivers the data | Latency cost | Fidelity | Verdict |
|---|---|---|---|---|---|---|
| Worker WebSocket with 326248@main | WebKit main only. Not in STP 257 or any Safari, iOS or WKWebView release. No ship date announced. (verified) | Yes | IPC queue → worker run loop. Connect still uses main. (verified) | None | Unchanged | The real fix, but older iOS keeps the old path, so a fallback is still needed (inferred) |
| Bigger or adaptive buffer in the AudioWorklet | All versions | n/a | The worklet thread keeps rendering through the block (verified) | Buffer must exceed the block: +300–500 ms while engaged (inferred) | None | Works today. Engage it only after a stall is seen, then catch up (inferred) |
| SharedArrayBuffer ring buffer, worker → worklet | Safari 15.2+, needs COOP + COEP ([15.2](https://webkit.org/blog/12140/new-webkit-features-in-safari-15-2/)). (verified) | Yes | Shared memory, no messaging (inferred) | None. Removes the MessagePort hops | None | Needed for any off-main path in WebKit. Untested here: SAB into an AudioWorklet on Safari (inferred) |
| RTCDataChannel moved to a worker (+ SAB) | WebRTC since Safari 11 / iOS 11 ([2017](https://webkit.org/blog/7726/announcing-webrtc-and-media-capture/)). Transfer listed as implemented in [STP 124](https://webkit.org/blog/11672/release-notes-for-safari-technology-preview-124/) (2021-05-07). No extra flag in the IDL (verified). First Safari release with transfer: not found | Yes. Transfer it in the task that created it | libwebrtc signaling thread → worker run loop (verified) | Low. Unordered, `maxRetransmits: 0` avoids head-of-line blocking ([RTCDataChannelInit](https://www.w3.org/TR/webrtc/#dom-rtcdatachannelinit)) | Any bytes: PCM or Opus. Unreliable mode needs loss concealment (inferred) | The only fully off-main path in shipping Safari (inferred). The server needs ICE, DTLS and SCTP |
| WebRTC audio `MediaStreamTrack` | Safari 11+. `jitterBufferTarget` in [Safari 27.0](https://webkit.org/blog/18325/webkit-features-for-safari-27-0/). (verified) | No. `RTCPeerConnection` is Window-only, but playback is off main (verified) | Network thread → audio module queue → renderer, none of it on main (verified) | Adaptive jitter buffer (inferred) | Opus only in practice: L16 decoder present but not advertised (verified) | Robust and simple. Cannot carry lossless |
| WebTransport | Safari 26.4 ([notes](https://webkit.org/blog/17862/webkit-features-for-safari-26-4/)). (verified) | Yes | Main thread, then posted to the worker (verified) | n/a | n/a | No help in WebKit today |
| `fetch()` streaming in a worker | All versions | Yes | Main thread (verified) | n/a | n/a | No help |
| MSE / ManagedMediaSource in a worker | Workers since Safari 18.0 ([18.0](https://webkit.org/blog/15865/webkit-features-in-safari-18-0/)). MMS on iPhone since 17.1 only with an AirPlay alternative or remote playback disabled ([17.1](https://webkit.org/blog/14735/webkit-features-in-safari-17-1/)). (verified) | Yes | Playback continues from the media buffer, but new data still needs main-thread networking (verified/inferred) | Buffer must cover the block; MSE usually buffers seconds (inferred) | Container and codec limits not researched | Not suitable for a 120 ms target |
| Shorter main-thread blocks | All versions | n/a | n/a | None | None | Always worth doing. Cannot remove GC pauses. No `scheduler.yield()` in WebKit (verified) |
| Native audio in the app that hosts WKWebView | Headroom's Mac Viewer only (Headroom has no iOS app; on iPhone and iPad it runs in the browser) | n/a | The app's own threads (inferred) | None | Full | Bypasses WebKit entirely, at the cost of native code (inferred) |
| `AudioWorklet.port` / `AudioWorkletGlobalScope.port` | STP 257 only ([notes](https://webkit.org/blog/18652/release-notes-for-safari-technology-preview-257/)). (verified) | No | MessagePort machinery (inferred) | n/a | n/a | No help |

Sources for the table:

- **WebTransport:**
  - **Worker setup:** [WebSocketProvider.cpp L70–84](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebKit/WebProcess/Network/WebSocketProvider.cpp#L70-L84).
  - **Main-thread receive:** [WebTransportSession.cpp L81–86](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebKit/WebProcess/Network/WebTransportSession.cpp#L81-L86).
  - **Forwarding to the worker:** [WorkerWebTransportSession.cpp L66–73](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/Modules/webtransport/WorkerWebTransportSession.cpp#L66-L73).
  - **Enabled on iOS and macOS 26+ when Network.framework has the needed functions:** [WebPreferencesDefaultValues.cpp L568–580](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebKit/Shared/WebPreferencesDefaultValues.cpp#L568-L580), [PlatformHave.h L2025–2035](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WTF/wtf/PlatformHave.h#L2025-L2035).
- **RTCDataChannel:**
  - **Exposed to workers and transferable:** [RTCDataChannel.idl L30–33](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/Modules/mediastream/RTCDataChannel.idl#L30-L33). The spec defines this in [Transferable Data Channels](https://w3c.github.io/webrtc-extensions/#rtcdatachannel-transferable).
  - **Transferable only until the creating task ends:** [RTCDataChannel.cpp L57–69](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/Modules/mediastream/RTCDataChannel.cpp#L57-L69), [L319–340](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/Modules/mediastream/RTCDataChannel.cpp#L319-L340).
  - **In the same process, the worker takes the libwebrtc handler itself:** [L369–387](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/Modules/mediastream/RTCDataChannel.cpp#L369-L387).
  - **Messages posted straight to the context:** [LibWebRTCDataChannelHandler.cpp L192–239](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/Modules/mediastream/libwebrtc/LibWebRTCDataChannelHandler.cpp#L192-L239), called on the signaling thread per [sctp_data_channel.cc L208–217](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/ThirdParty/libwebrtc/Source/webrtc/pc/sctp_data_channel.cc#L208-L217).
  - **Dedicated threads:** [LibWebRTCProvider.cpp L194–202](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/platform/mediastream/libwebrtc/LibWebRTCProvider.cpp#L194-L202).
  - **`RTCPeerConnection` is Window-only:** [RTCPeerConnection.idl L81](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/Modules/mediastream/RTCPeerConnection.idl#L81).
- **WebRTC audio track:**
  - **Packets dispatched to the WebRTC network thread:** [LibWebRTCNetwork.cpp L68–108](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebKit/WebProcess/Network/webrtc/LibWebRTCNetwork.cpp#L68-L108), [L134–139](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebKit/WebProcess/Network/webrtc/LibWebRTCNetwork.cpp#L134-L139).
  - **Playout polled on its own queue:** [LibWebRTCAudioModule.cpp L41](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/platform/mediastream/libwebrtc/LibWebRTCAudioModule.cpp#L41), [L114–129](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/platform/mediastream/libwebrtc/LibWebRTCAudioModule.cpp#L114-L129).
  - **Renderer asserts it is off the main thread:** [AudioMediaStreamTrackRendererCocoa.cpp L159–161](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/platform/mediastream/cocoa/AudioMediaStreamTrackRendererCocoa.cpp#L159-L161), [AudioMediaStreamTrackRendererUnit.cpp L282–287](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/platform/mediastream/cocoa/AudioMediaStreamTrackRendererUnit.cpp#L282-L287).
  - **L16 marked `NotAdvertised`:** [builtin_audio_decoder_factory.cc L57–63](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/ThirdParty/libwebrtc/Source/webrtc/api/audio_codecs/builtin_audio_decoder_factory.cc#L57-L63), used by [LibWebRTCProvider.cpp L361–362](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/platform/mediastream/libwebrtc/LibWebRTCProvider.cpp#L361-L362).
  - **Stereo and bitrate are SDP parameters:** [RFC 7587 §6.1](https://www.rfc-editor.org/rfc/rfc7587#section-6.1).
- **MSE:**
  - **Workers flag is on by default:** [UnifiedWebPreferences.yaml L4354–4365](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WTF/Scripts/Preferences/UnifiedWebPreferences.yaml#L4354-L4365).
  - **A worker's `isTypeSupported` waits on the main thread:** [MediaSource.cpp L1013–1016](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WebCore/Modules/mediasource/MediaSource.cpp#L1013-L1016).
  - **What WebKit says MSE in workers is for:** its Safari 18.0 notes pitch it for sites whose main thread is very busy.
- **`scheduler.postTask()` / `yield()`:** status "unstable", default off ([UnifiedWebPreferences.yaml L5168–5174](https://github.com/WebKit/WebKit/blob/862e1827a0d4bac1c761e9d44abd96fc11062f8f/Source/WTF/Scripts/Preferences/UnifiedWebPreferences.yaml#L5168-L5174)).

### 4.2 What this means for the design (inferred)

**On shipping Safari, buffering is the only cure that needs no new transport.** In shipping WebKit, every byte that reaches the page goes through the main thread. The exceptions are WebRTC media and data channels. A WebSocket or `fetch()` from a worker is not one of them.

1. **What survives a 300–500 ms block.** The packets are not lost; they arrive as a burst afterwards. The AudioWorklet keeps playing only what it already holds. So the worklet must hold more than the block, or it must conceal the gap: silence, a fade, or Opus packet-loss concealment. Then it drops the late backlog to get back to the target latency.
2. **An off-main path today.** Create a `negotiated` RTCDataChannel and transfer it to the worker in the same task. Configure it as `ordered: false, maxRetransmits: 0`. Write into a SharedArrayBuffer ring buffer that the worklet reads. This carries both PCM and Opus. It needs a WebRTC stack on the host and cross-origin isolation on the page.
3. **After 326248@main ships.** The current worker WebSocket design works on new WebKit, but only if the worker writes into a SharedArrayBuffer. A MessagePort to the worklet still waits on the main thread.
4. **Simplest fallback.** A WebRTC audio track (Opus) is the simplest path that tolerates main-thread blocks, but it cannot offer lossless.

### 4.3 Gecko and Chromium

**Gecko:** Only the WebSocket path waits. Moving the stream from a worker WebSocket to a streaming `fetch()` or to WebTransport in the worker removes that dependency (Firefox 112+ and 114+). The MessagePort hop to the worklet is already off the main thread. (inferred from §3.4)

**Chromium:** Nothing waits on the main thread. (inferred from §3.2)

### 4.4 How established products handle Safari (from their own documentation)

| Product | Safari support | Transport stated | Notes |
|---|---|---|---|
| Parsec (web client) | No. The web client runs only on Chrome, and Parsec is not supported on iOS or iPad, including through Safari ([web app](https://support.parsec.app/hc/en-us/articles/32381650129300-Use-the-Web-App-browser), updated 2026-10-06; [compatibility](https://support.parsec.app/hc/en-us/articles/32381568346644-Hardware-and-Software-Compatibility)). (verified) | WebRTC (same page). (verified) | No hardware decoding in the browser. |
| NVIDIA GeForce NOW | Safari 16.4+ on macOS. iPhone and iPad through a Safari Home Screen web app, with a gamepad required ([requirements](https://www.nvidia.com/en-us/geforce-now/system-reqs/), [FAQ](https://www.nvidia.com/en-us/geforce-now/faq/)). (verified) | Not stated | Keyboard and mouse are limited because of Safari limitations. |
| Xbox Cloud Gaming | Browser play on macOS 14.1.2+ and iOS/iPadOS 14.4+ via Add to Home Screen ([Xbox Wire, updated 2026-11-16](https://news.xbox.com/en-us/2025/12/19/getting-started-with-xbox-cloud-gaming/)). (verified) The support page lists Safari 16+ on macOS and 14+ on iOS ([supported browsers](https://support.xbox.com/en-US/help/games-apps/cloud-gaming/supported_browsers)). (unverified) | Not stated | |
| Audiomovers LISTENTO | Requirements list Safari on Windows/macOS and iOS ([requirements](https://audiomovers.com/articles/faq/what-system-requirements-do-i-need-to-use-listento)). A Safari FAQ says to allow auto-play ([Safari FAQ](https://audiomovers.com/help/faq/what-can-i-do-if-im-having-issues-using-listento-with-the-safari-browser)). (unverified) | Not stated | Lossless PCM or AAC/Opus. Latency 0.1–2 s in the web transmitter guide; default 0.5 s in the app manual ([guide](https://audiomovers.com/storage/pdfs/WebTransmitterUserGuide.pdf), [manual](https://audiomovers.com/content/uploads/2023/03/LISTENTO-Application-User-Manual-V3.99.pdf)). (unverified) |

None of these products documents a low-latency, lossless audio path in Safari. The game streamers support Safari but do not say how. Parsec, which says it uses WebRTC, does not support Safari. Audiomovers defaults to 0.5 s of latency. (inferred)

### 4.5 Apple's rules on browser engines

- **Guideline 2.5.6:** "Apps that browse the web must use the appropriate WebKit framework and WebKit JavaScript". It points to engine entitlements for the EU and Japan ([App Review Guidelines](https://developer.apple.com/app-store/review/guidelines/), read 2026-11-28). (verified)
- **European Union:** Other engines are allowed on iOS 17.4+ and iPadOS 18+ ([alternative engines, EU](https://developer.apple.com/support/alternative-browser-engines/)). (verified) There are two entitlements:
  - a *Web Browser Engine* entitlement for dedicated browser apps;
  - an *Embedded Browser Engine* entitlement for in-app browsing in non-browser apps. Content that is embedded in the app, or only obtainable through it, is excluded.
- **Japan:** Other engines are allowed in iOS 26.2 and later ([alternative engines, Japan](https://developer.apple.com/support/alternative-browser-engines-jp/); [Apple Newsroom, 2025-12-17](https://www.apple.com/newsroom/2025/12/apple-announces-changes-to-ios-in-japan/)). (verified)
- **In practice:** As of 2026-11-20, Mozilla says no developer has been able to launch a non-WebKit browser on iOS ([Mozilla blog](https://blog.mozilla.org/en/mozilla/internet-policy/apple-ios-browser-engine-rules/)). Google documents that Chrome on iOS and iPadOS uses WebKit ([Blink](https://developer.chrome.com/docs/web-platform/blink)). (verified)
- **For Headroom:** On iPhone and iPad, assume WebKit for every browser. Headroom has no iOS app; one that embedded the web client would be WKWebView too, since the embedded-engine entitlement excludes content embedded in the app. (inferred)

## 5. Measured here (2026-11-27/28)

Two separate harnesses, written independently, ran on this Mac. Each sent 8 or 16 bytes every 10 ms while the page
busy-looped its main thread for 500 ms. The cells show the longest gap between arrivals across the block, and how
many messages arrived inside it.

| Browser | WebSocket, page | WebSocket, worker | `fetch()` stream, worker | Worker → MessagePort → AudioWorklet |
|---|---|---|---|---|
| Chromium 153 (headless) | 501–507 ms / 0 | 10–14 ms / 38–50 | 10–13 ms / 42–50 | 11 ms / 49–50 |
| WebKit (Playwright build 2386) | 500–511 ms / 0 | 500–509 ms / 0 | 501–509 ms / 0 | 500–509 ms / 0 (worklet not rendering: no gesture) |
| iOS 26.3 Simulator Safari | 500–514 ms / 0 | 502–506 ms / 0 | 502–504 ms / 0 | 503–508 ms / 0 (worklet not rendering: no gesture) |

**The real client:**

- **Headless Chromium** (`tests/audio-stall-cdp.mjs`): with freezes of 300, 400, 500 and 500 ms, the socket worker gave
  0 dropouts and played bit-exactly, lossless and compressed alike. The socket kept on the page cost 2 dropouts and
  about 370 ms of concealed sound.
- **iOS 26.3 WKWebView, worker forced on:** still 2 dropouts and 367 ms concealed.
- **Everyday actions in the iOS client** (WKWebView, iPhone 17 Pro simulator; Settings and other sheets, scaling,
  frame rate, sound quality, a rotation, the stats overlay, the keyboard): the page froze for at most 35 ms. One run
  under heavy machine load reached 84 ms. Every run stayed under the 120 ms playout floor, with no dropouts from the
  actions.

## 6. Open questions

1. **Ship date of the WebKit fix.** Which Safari, iOS and WKWebView release will carry 326248@main? No announcement found. A Safari Technology Preview after 257 should be the first build with it (inferred).
2. **Other worker paths in WebKit.** Will `fetch()`, MessagePort and WebTransport get the same treatment? [Bug 326901](https://bugs.webkit.org/show_bug.cgi?id=326901) is open (NEW) and covers fetch, IndexedDB, Cache, OPFS, XHR, WebSocket and BroadcastChannel.
3. **RTCDataChannel transfer in Safari.** In which Safari release did transfer first ship? Can a channel from `ondatachannel` be transferred in WebKit, given the first-task rule? Needs a device test.
4. **SharedArrayBuffer into a Safari AudioWorklet.** Does it work under COOP+COEP on iOS and in WKWebView? Safari 27.0 lists a fix to SharedArrayBuffer cloning and agent-cluster assignment ([27.0](https://webkit.org/blog/18325/webkit-features-for-safari-27-0/)), so test on the oldest supported iOS.
5. **Not traced:**
   - whether a main-thread garbage collection can pause a worker or worklet heap in WebKit or Chromium;
   - how Chromium's worker WebSocket history unfolded (GitHub and googlesource rate-limited me);
   - which stream type Gecko uses for a long-lived PFetch body.
6. **Undocumented transports.** GeForce NOW and Xbox Cloud Gaming do not document how they move audio on Safari. Audiomovers' pages load client-side, so its rows are unverified.
7. **macOS apps.** Could a macOS app embed a non-WebKit engine instead of WKWebView? Not researched. Guideline 2.5.6 does not name a platform.
