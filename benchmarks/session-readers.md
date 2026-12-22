# Should idle Session readers use hibernating sockets?

Keep the current RPC stream. A local prototype kept readers connected across object reconstruction, but billed duration and production hibernation are inconclusive. No deployed comparison was authorized. A change would add acknowledgement handling, replay on reconnect and another place to enforce backpressure. The local results alone do not justify that work.

## Where the subscription lives

In `Http/SessionsHandlers.ts`, the API Worker authorizes the request, opens a subscription before paging history and merges live events with keepalives. Grant expiry and API key checks stop the stream. The public WebSocket in `Http/SessionSocket.ts` dispatches to this same handler, forwards bytes and sends tool replies through the normal HTTP route. Those timers and that socket live outside SessionDO.

`SessionEventBus.ts` opens the remote stream and peels its first chunk. In `Session.do.ts`, the object has already registered the reader when it sends the ready sequence. After that, an idle reader waits on a queue. Cancellation closes the subscription scope. A resumable reader must retain its last delivered durable sequence through catch-up, without advancing it for previews.

[Cloudflare's lifecycle conditions](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/) rule out unfinished requests, pending I/O, active timers, unfinished background tasks and ordinary WebSockets. Work on an active turn or an outbox delivery can keep the object busy independently. An armed platform alarm can wake it later. I found no periodic JavaScript timer or ordinary socket required by a quiet SessionDO itself. A live response stream is the outstanding work to isolate.

## Local experiment

Use a loopback Worker and two fresh SQLite-backed objects per trial under workerd 1.20261117.1. Assign a random identifier in the object constructor. Include it in the ready message and in each publication. Do not poll the object during quiet intervals.

- Return a readable stream from a native RPC method for the control. For the candidate, upgrade an internal fetch with [acceptWebSocket](https://developers.cloudflare.com/durable-objects/best-practices/websockets/). The API Worker accepts its end and exposes the same stream boundary. Store only the attachment version, acknowledged sequence and outstanding UTF-8 byte count. Recover the sockets from the object context on each publication.
- Connect two HTTP readers with one-second Worker keepalives and one WebSocket reader to each group. Wait 12 seconds, publish a durable event, publish a second immediately, wait another 12 seconds and publish a third. Time from sending each publication until all three readers receive it using one Node process's monotonic clock.
- Cancel one reader. Send a preview to the other two, reconnect from sequence 2 and require only sequence 3 on replay. Send twelve concurrent writes and require sequences 4 through 15 in order on all readers. Close them and inspect subscriptions after three seconds.
- For the candidate, withhold acknowledgements from one of two readers. Send fifteen events of 32,000 three-byte characters each plus framing. Close the stalled socket before outstanding bytes exceed 1 MiB. Replay from the last delivered sequence using SQLite.

This isolates transport semantics. The probe uses small newline-delimited frames and a native RPC stream in place of the full Alchemy and Effect pipeline. The stalled reader simulates downstream backpressure by withholding acknowledgements. A production implementation would have to tie acknowledgements to consumption, cap outstanding rows too and avoid retaining a second queue during history replay.

## Observations

All three paired trials completed with the same reader mix. The socket object's constructor identifier changed across all six quiet intervals with no reader reconnects, evidence of local hibernation. The RPC object kept its identifier throughout each trial. Neither object changed identifiers between the consecutive writes. These counts describe observed activations, not every runtime event.

| Transport | First event after each idle interval, ms | Immediate repeat, ms |
| --- | --- | --- |
| Native RPC | 5, 8 / 5, 11 / 13, 49 | 2, 2, 2 |
| Internal socket | 5, 21 / 5, 13 / 10, 29 | 2, 2, 3 |

The times include local HTTP, scheduling on a shared host and the slowest reader. Six intervals cannot establish a latency advantage. Both groups delivered the expected sequence under concurrent writes. The socket group closed only the stalled reader at sequence 25. It resumed with 26 through 30 while the healthy reader received all fifteen large events. Restarting workerd over the same SQLite files and reconnecting one event behind returned exactly the expected next sequence in all six objects. This models process replacement, not a rolling deployment.

An earlier probe without Worker keepalives still had three open subscriptions six seconds after cancellation. With keepalives and a close reply on the public WebSocket, both groups had zero subscriptions at the three-second check. This is a reason to keep cancellation and connection liveness at the Worker boundary.

The existing application tests for idle SSE, key archival and expiry passed, as did the event bus and turn read suites. The prototype never received credentials. It did not exercise production authorization or local tool replies over a replacement transport. Before migrating, compare billed duration for equal connected reader-hours in an authorized environment, verify reconstruction there, and run the public stream and tool reply journeys across a real rollout. Retain the RPC path until those results justify replacing it.
