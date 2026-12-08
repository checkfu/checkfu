# Spike S1 & S2: Sandbox Colocation, Checkpoint Latency, and Virtual Mounts

This document records the architecture findings for colocating G2 container harnesses (`claude-code`, `codex`, `grok-build`, `antigravity`) inside `SandboxMachine` and providing Checkfu session mounts without FUSE.

## Spike S1 — `SandboxMachine` Colocation, Isolation, and Checkpoint Latency

### 1. Shared Container Base Image
Both `apps/api/src/Sandbox/image/Dockerfile` and `@checkfu/harnesses/container/Dockerfile` already build from the exact same pinned digest:

- `node:24-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530`

`Sandbox/image/Dockerfile` already installs `ca-certificates`, `curl`, `git`, `jq`, `python3`, `python3-pip`, `python3-venv`, `ripgrep`, `unzip`, and `zstd`. Adding the pinned G2 runtimes (`@anthropic-ai/claude-agent-sdk`, `@openai/codex`, `grok-build`, and `/opt/checkfu-antigravity` venv) in PR 16 keeps a single image per session container and eliminates the second `NativeHarnessMachine` container hop for G2 harnesses.

### 2. UID / Unix-Socket Isolation & Relay Boundary
Colocating the harness supervisor with agent shell execution requires preventing agent-run commands from reading harness credentials or bypassing Checkfu's egress policy (C15):

- **Process separation inside `SandboxMachine`:**
  - `harness` (UID 1000) runs the harness supervisor and holds a `0600` control directory (`/run/checkfu-harness`) containing the Unix control socket and turn-scoped spend-limited lease token.
  - `agent` (UID 1001) owns `/workspace` and `/mnt/session/outputs` and executes all agent shell commands (`bash`, native shell tools, git). Because Linux `/proc/<pid>/environ` is `0400` owned by UID 1000, agent processes running as UID 1001 cannot read the harness supervisor's lease token or environment.
- **Worker-side egress & relay boundary:**
  - `CloudflareSandboxes.do.ts` starts `SandboxMachine` with `enableInternet: false` and routes all outbound HTTP/HTTPS requests through `SessionWorkspace.do.ts:fetch` → `createMachineEgress`.
  - In PR 9, `SessionWorkspace.do.ts:fetch` adds a pre-`createMachineEgress` internal hook matching `NATIVE_RELAY_ORIGIN` and forwarding directly via Durable Object binding to `DurableHarnessSession` (scoped to `sessionId` and gated by turn-scoped spend-limited leases).
  - All non-relay HTTP/HTTPS traffic from agent processes remains strictly behind `createMachineEgress` (`allowed_hosts` / C15 + vault and repository token injection).
- **Self-hosted runner parity (`checkfu runner`):**
  - `apps/cli/src/SelfHosted/Docker.ts` will run a local egress & relay proxy in PR 11 so `self_hosted` environments enforce the same `allowed_hosts` policy and forward Checkfu relay/MCP traffic authenticated by `CHECKFU_RUNNER_KEY`.

### 3. `SavedDisk` Checkpoint Latency & Cadence
`WorkspaceMachine.checkpoint()` packs `/workspace` and `/mnt/session/outputs` using `tar -c | zstd -q -1 | split -b 4M` into `SavedDisk` (`machine_disk` SQLite table with 1 MiB chunks and atomic `SEAL = -1` generation swap) without running `STOP_COMMANDS` or removing the container.

- Verified in [`apps/api/test/SandboxColocationSpike.test.ts`](../../apps/api/test/SandboxColocationSpike.test.ts):
  - `SavedDisk.replace` + `read` round-trips 10 KiB, 1 MiB, and 8 MiB compressed archives atomically in SQLite with low-millisecond overhead and preserves the prior generation if a mid-stream failure occurs.
  - `WorkspaceMachine.checkpoint()` persists `/workspace` + `/mnt/session/outputs` while keeping the container warm and restores from the latest checkpoint if the container is later replaced.
- **Decision (PR 9):**
  - Keep `checkpointWorkspace` on `requires_action` pauses (`SessionHarness.ts:575`).
  - Add `checkpointWorkspace` at `end_turn` and before `SelectSessionRuntime` generation switches so native workspace edits are durably saved even if the container recycles before the 10-minute idle `sleep()` alarm fires.
  - Retain the 10-minute idle `sleep()` alarm and guarantee live container teardown (`remove()`) on `eraseSession` and terminal discard.

## Spike S2 — Virtual Mounts Without `/dev/fuse`

Unprivileged Cloudflare Containers and default unprivileged Docker (`self_hosted`) do not provide `/dev/fuse`.

### Decision: No FUSE; Use Checkfu MCP + Real-File Skill Materialization
- **`/mnt/memory`:** Expose live Memory Store read/write tools through the unified Checkfu MCP server (PR 10), writing immediately with SHA-256 verification via `SessionMemory` callbacks so concurrent turns and cross-session readers never see stale container snapshots.
- **`/mnt/skills`:** Materialize agent skills as real regular files (never symlinks) into user-level skill directories outside `/workspace` (`~/.claude/skills`, `~/.codex/skills`, `~/.grok/skills`, and Antigravity `skills_paths`), keeping `/workspace` clean for git operations and avoiding symlink rejections.
- **`/mnt/artifacts` and `/mnt/session/uploads`:** Expose bounded read/copy/save tools through Checkfu MCP (`save_artifact`, `artifact_data`, bounded upload reader), avoiding duplicating large binary uploads into `SavedDisk` SQLite checkpoints.
