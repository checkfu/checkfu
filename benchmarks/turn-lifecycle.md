# Where a shell turn spends its time

## Reproduce locally

Run from the repository root with Docker available.

```sh
CHECKFU_TURN_PROFILE=1 bun run --cwd apps/api test:workerd test/workerd/TurnBudget.workerd.ts -t 'measures first observed'
```

The opt-in case uses the full local stack, ten-second test idle setting and a loopback OpenAI Responses server standing in for gpt-4o-mini. Every prompt requests the same shell command `echo $((73*89))`. A sample must have two model requests, the computed result 6497 in the second request, the expected reply and an idle session. It prints one `TURN_PROFILE` JSON line per completed turn. Ordinary budget cases still use the existing fixture and limits.

Create three sessions on one stack, running an immediate repeat in each. Wait for each machine’s sleep log, then run one control turn per session on the same stack. After confirming sleep again, halt the stack twice and restart on the same persisted stage each time. On each restart run one turn per existing session in the original order. The first session after restart also sees any remaining lazy startup. Later sessions have lost their object instances but share already exercised Worker code. This forces process loss, a stronger intervention than an individual object eviction. It cannot isolate the effect of a single eviction, or guarantee how production would place isolates.

All times come from one Node process's monotonic clock. Start immediately before sending the user event, after opening the event stream. Model arrival means the fake provider sees the first request. Provider time covers its local handling of that request. Tool use and tool result mean the client saw the corresponding committed event over SSE. Their difference includes dispatch, machine work, and event delivery. These windows include queuing and transport. The data cannot separate CPU from wait time.

A new SQL wrapper marks an observed object activation. The first such observation in a loaded module estimates isolate startup. Setup observations include session creation and opening the stream, and are drained before the send. Async telemetry can arrive late. The trace records workspace startup or restore logs, with immediate reuse inferred when a warm turn emitted neither.

## Local observations

Run on macOS arm64 with Node 24.22.3, Bun 1.4.2 and base revision `f946be9bc0`. All 15 samples succeeded. Each cell shows the median and nearest-rank p95 in milliseconds, except for whole-turn RPC counts. With these small groups the p95 is the maximum. Stack startup is outside every turn. The two restarts took 46.5 and 37.6 seconds to become ready.

| Lifecycle | Turns | Model arrival | Provider | Tool use | Use to result | Result | RPC count |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Initial turn, new machine | 1 | 327 / 327 | 2.7 / 2.7 | 1131 / 1131 | 4945 / 4945 | 6075 / 6075 | 47 / 47 |
| Warm repeat | 3 | 113 / 721 | 0.5 / 1.0 | 1585 / 1683 | 440 / 2076 | 1590 / 3760 | 42 / 45 |
| Fresh objects on warm Workers, new machine | 2 | 303 / 511 | 18.6 / 32.6 | 1215 / 1378 | 3449 / 3654 | 4664 / 4706 | 47.5 / 50 |
| Same stack after machine sleep | 3 | 171 / 268 | 1.8 / 3.5 | 1110 / 1204 | 8869 / 16941 | 9971 / 18144 | 58 / 72 |
| First after restart | 2 | 394 / 441 | 2.7 / 2.8 | 1135 / 1149 | 5061 / 5099 | 6197 / 6220 | 46 / 47 |
| Remaining evicted objects on restarted stack | 4 | 101 / 160 | 4.4 / 11.1 | 1073 / 1161 | 3714 / 4095 | 4781 / 5256 | 49 / 50 |

All first turns in new sessions logged a machine start. Repeats logged neither a start nor a restore. All nine post-sleep samples logged a restore. An earlier exploratory run halted an awake machine. Its first post-restart request returned a replacement notice instead of executing the command, which is why the test checks both sleep and the actual result.

On both restarts the first turn saw the first tenant activation during setup and the first session and Pi activations during the turn. The remaining four sessions saw their session activation during setup and Pi activation during the turn, with no first-in-isolate markers. Immediate repeats showed no activations. Two sleep controls saw a tenant activation, so even that comparison includes possible object churn.

## Repeat with tenant timings

After the directory telemetry change, a second run at `0d9844944` completed all 15 samples without errors. The median / p95 client times to the tool result in milliseconds were 1208 / 1246 for warm repeats, 3426 / 3494 for fresh objects on warm Workers, 3043 / 3525 after sleep, 4171 / 4222 first after restart and 3920 / 6527 for remaining evicted objects. The initial result took 3756 ms. The warm events arrived within four milliseconds of one another again, so their separation is a poor estimate of raw shell execution time.

Across these turns the collector saw 229 tenant and 12 directory calls. No observed tenant or directory RPC exceeded 13 ms. The per-turn sums ranged from 27 to 133 ms, including work that could overlap. They cannot by themselves explain the seconds of separation between warm and restored tool results. The initial run and this repeat both found a larger wait after sleep, but variation in the tail makes the magnitude uncertain.

## Decision

The consistent difference was the wait for tool output. In the initial run all 12 starts or restores took at least 3.2 seconds from observed tool use to result, while the three repeats took at most 2.1 seconds. Delivery can batch events, including one repeat whose two events arrived under five milliseconds apart. These intervals cannot measure container launch in isolation. A busy shared host and a fixed session order also limit comparisons. Both first-after-restart model arrivals were slower than later arrivals on that stack, but a warm repeat took longer still. The data cannot attribute the delay to a specific import.

Every initial-run trace had two snapshot reads and two or three detail reads from the API to the session. The window includes opening a stream and posting a message across distinct requests. Sharing a snapshot across those requests risks stale session state. Each turn also had two model requests and two matching usage starts and settlements. Repeated tool event reads increased during long waits, reaching 15 in the longest sleep control. Those counts alone cannot establish a cost per call or distinguish polling caused by a slow tool from a slow tool caused by polling.

Keep the existing Worker boundaries, budgets and production metrics. Before combining reads or delaying imports, measure individual same-request spans under an isolated load. The first-observation marker also depends on local stack ordering and arrives too early in setup for a reliable production turn label.

