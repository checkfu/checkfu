# Upgrade from 0.0.9 in this order

If you have one server and one app that creates sessions, sends messages and reads events, these are your steps. If you have more, such as a Slack Channel or your own runner, add its steps from the list after them.

- **Before the deploy:** decide what a turn may cost (step 2), check the settings (step 3), export again those that a deploy does not save (step 4), and see whether your agents run on a model named in step 9. There is no way back to 0.0.9, so try the upgrade on a separate stage first if you can (step 1).
- **In the app, also before:** pass `allowUnknownEventTypes` (step 5), remove `harness` (step 6), and look for the requests in step 13. Steps 7 and 8 count if it filters by time or interrupts turns.
- **Deploy the server,** before you upgrade the app.
- **At once after it:** upgrade the app if it imports `@checkfu/sdk/effect` (the Effect client) or calls `runWithLocalTools`, and every other installed `checkfu` command except a runner's (step 17). To keep the old limit on tool calls, set `max_tool_calls_per_turn: 64` on the agent.
- **When it suits you:** upgrade an app on the Promise client, imported from `@checkfu/sdk` (step 18), or on the Python client (step 19).

Read these too if you have:

- Automations: step 11 and what step 13 says about `batch`, before the deploy; steps 20 and 21 after it.
- Scripts that run `checkfu`: step 12, before the deploy.
- A Slack Channel: step 14, before the deploy.
- Agents that start background processes with `process_start`: step 15, before the deploy.
- `CHECKFU_API_DOMAIN` set: step 10 before the deploy, step 16 after it.
- A self-hosted runner: step 17, after the deploy. Do not restart it before the new server answers.
- Session tokens with an `actor`, or requests to `/runtime`: the points under "As soon as the new server answers".

This page has what most apps meet. Everything under "Breaking changes" in these release notes holds for this upgrade too: look there for what else you use.

If your app has `@checkfu/sdk` from npm: the newest version there before this release is 0.0.6. What this page says about the clients of 0.0.9 holds for it too, at the same steps. It also does not know the event type `user.message_cancelled` (step 5), nor some answers that a server of 0.0.9 already gives, above all these two:

- `session_id` is `null` when you start, rerun or recover an automation that is a workflow. The Effect client of 0.0.6 then reports a failure although the run was started: look before you start it again.
- `turn` of a sent `user.message` is `null` when the message has `scheduled_for`.

Handle `null` in both places; the types of the new client ask for it.

Before you deploy:

1. Test the upgrade on a separate stage. There is no way back to 0.0.9 with `checkfu deploy --rollback`: the command stops with "This release has no verified rollback to the requested revision."
2. Decide what a turn may cost. A turn may now run for an hour instead of 10 minutes and make 500 tool calls instead of 64, so the same agent can cost more, and no error tells you. To keep the old time limit, set `turn_timeout_seconds: 600` on the agent now; the limit on calls can be set only after the deploy, see below. A new setting on an agent holds for sessions created after it; an existing session keeps its agent version until you move it. A workspace [budget](https://docs.checkfu.com/concepts/budgets) with `action: "block"` covers every session, and you can create it now.
   - `gpt-5.6-sol` counts at the price OpenAI publishes, so budgets and run limits of agents on it are reached sooner (note "Requests to gpt-5.6-sol are booked at OpenAI's published price").
   - Tokens read from or written to a provider's cache count at the input price when the model's price list has no price for them (note "Cached tokens count at the input price where a model lists no cached price").
   - The `model_spend_limit_micro_usd` of a run or a session now counts what its subagents spend, so it is reached sooner. The same holds for sessions that take their limit from the agent's `default_model_spend_limit_micro_usd`. Raise a limit that was set for the parent's own requests alone (note "A model spend limit holds a turn and its subagents together").
   - A budget with `metric: "machine_ms"` now also counts what a machine does outside tool calls: file writes and processes over the API, `verify` commands, cloning, and background processes for as long as they run. One with `action: "block"` can stop turns sooner. Raise its `hard_limit`, or watch its `spent_units` in the first days (note "A Session reports all the time its machine works").
   - A `model` or `consolidate` step of a workflow on an OpenAI provider credential counts at the model's listed price, toward budgets and `run_budget_micro_usd` (note "Model steps on OpenAI count at the listed price").
3. Check the settings. `CHECKFU_API_KEY` needs at least 16 characters, and `CHECKFU_PROVIDERS` cannot use `workspace-default` or `workspace-fast` as the ID of a provider or model: the deploy stops on either. `DEEPSEEK_API_KEY` is no longer read, so save that key as a provider credential in each workspace that runs DeepSeek models and set `model.provider_credential_id` on their agents. 0.0.9 accepts both, so do it now. Hosts that end in `.localdomain` are now refused; the note "Private `.localdomain` hosts are refused everywhere" says how an environment can still reach one.
4. Export again every setting that `checkfu deploy` does not save, such as `CHECKFU_API_DOMAIN`, `CHECKFU_JURISDICTION` and `CHECKFU_VAULT_ENCRYPTION_KEYS`. The [configuration page](https://docs.checkfu.com/self-hosting/configuration) lists them.
5. In apps that call `sessions.events.stream` on the Promise client of 0.0.9 or older, pass `allowUnknownEventTypes: true` to it. TypeScript then wants you to skip events whose `type` is `unknown_event` before you read a field such as `created_at`.
6. Remove `harness` from agent files and from the requests that create or update an agent. Release 0.0.9 does not need it there. Also remove code that reads `harness` from an answer (note "The app and CLI no longer use the agent harness").
7. Give the times in time filters a time zone, such as `2026-12-01T00:00:00Z`. This release answers 400 without one (note "Names refuse control characters, and time filters take only documented times").
8. Give apps that send `user.interrupt` and then wait for `session.status_idle` a time limit: an idle session now accepts the interrupt, and no such event follows.
9. If agents, sessions or workflow steps run on `gpt-5`, `gpt-5-mini`, `gpt-5-nano`, `gpt-5-pro`, `o3` or `o3-pro` with an OpenAI key, move them to another model. OpenAI shut these down on 11 December.
10. If `CHECKFU_API_DOMAIN` is set and already serves the API, read each OAuth client's `redirect_uri` through that domain and register it with the service beside the old one.
11. Look at the Automations that start on platform events. In each workspace, read every page of `GET /v1/automations` and note the active ones with `platform_triggers`. These events start Automations more often after the upgrade, and that can cost money:
    - `file.created`: also when a session saves an output, up to 500 in one turn, when a channel saves an attachment, and when a workflow step writes a File, up to 50 from one `each` step. Each File starts one run.
    - `artifact.version_added`: also when a workflow step saves an Artifact version.
    - `memory_store.created`: also when an Agent gets its own memory store at its first session.
    - `automation_run.succeeded`: also after a workflow that ends with a `batch` step (note "A batch run ends as succeeded once its items are worked through").

    Pause each Automation that must not follow these before you deploy, or create a budget with `action: "block"`. A paused Automation also stops its schedule and its polling, and answers a signed delivery with 409.

    An Automation no longer starts from the end of a turn that its own workflow's message or its session's subagent caused (`session.status_idled`, `session.status_terminated`), and the runs that a workflow starts in other Automations count in its chain of three.
12. Before you upgrade the command in a script, search "Breaking changes" for `checkfu`: some flags are gone, `checkfu apply .` reads more files, and some commands now exit with an error. Among them are the commands that wait for a run, such as `checkfu runs create`, when the run fails, and `checkfu automations test` and `checkfu automations test-tools` when they find a fault.
13. Look for these requests in your apps. They need no client upgrade to change:
    - Archiving an agent, environment or memory store, or deleting an environment or memory store, answers 409 while an automation uses it, even a paused one. Archive that automation first, or point it elsewhere. Deleting an artifact answers 409 too while an automation that is not archived, or an older agent version that a profile or a running experiment uses, needs it.
    - Archiving an agent, environment, automation, memory store or vault over plain HTTP with a body, even `{}`, answers 400. Send no body.
    - `POST /v1/runs` answers `status: stopped` with an `error` of type `timeout` for a run still going at its `timeout_ms`. 0.0.9 answers `running`.
    - A rerun of a workflow without `start` begins at its first step. 0.0.9 begins at the agent. Name `start` in scripts that rerun a workflow whose agent is not the first step: 0.0.9 accepts it too, so do it now.
    - Creating or updating an eval set with a `contains` or `exact_match` grader answers 400 when a case has no `expected` text. Stored sets keep running.
    - Starting an eval run answers 400 when its set has a `rubric` grader and no decision model key can answer it. Set `TYPESAFE_API_KEY` on the deployment, or name a saved credential in the grader (note "An eval run that cannot be graded does not start").
    - A run that ends on a `batch` step now ends as `succeeded`, not `skipped`. Subscribe webhooks on `automation_run.skipped` to `automation_run.succeeded` too, and accept both statuses in code and workflows. Keep both until a day after the deploy.
    - Webhooks receive more events: `file.created` and `artifact.version_added` for what a workflow step saves, and `memory_store.created` for an Agent's own memory store. `session.outputs_recorded` was accepted in 0.0.9 but never sent; it now comes once for each turn whose outputs are recorded.
    - A webhook on `inbound_channel.delivery_failed` also receives turns that failed, reached a limit or were stopped, with the reason `turn_failed`. A message that starts nothing because the agent is archived or the workspace is paused has the reason `agent_archived` or `workspace_paused`, where it had `session_unavailable`. Accept the new reasons, and look at alerts that count this event.
    - A session token that was minted from a Dashboard sign-in, or by an app that a person connected, such as the CLI signed in through the browser or an MCP client, ends with that sign-in or connection. A sign-in lasts at most an hour, whatever `ttl_seconds` says. In a server that needs longer tokens, mint them with an API key; 0.0.9 accepts that too, so do it now (note "A session token ends with the sign-in or app connection that minted it").
    - `POST /v1/sessions/{session_id}/compact` answers 409 when it arrives just as a turn starts. Send it again when the session is idle.
    - These change without an error: the type of a raw file upload, the `retry_status` of a dropped message, the tags of the `command_rejected` metric, and images sent inside messages, which are deleted with their session. See their notes.
14. Look at your Slack Channels. After the upgrade a Slack Channel answers when its bot is mentioned in a room, where 0.0.9 ignores the mention. Each answer is a turn that can cost money. To keep the old behavior, remove `app_mention` from the event subscriptions of the Slack app. To let only some people start a turn, set `senders` on the Channel; 0.0.9 accepts that too, and it also holds for direct messages at once (note "Post a scheduled report as a Slack thread people can answer").
15. Look for background processes that must run for more than 6 hours, such as a server that an agent started. 0.0.9 lets them run without a limit; after the upgrade they end at the latest once their machine has had no other work for 6 hours. The deploy itself does not stop a running machine on Cloudflare. Stopping a self-hosted runner to upgrade it does, and Cloudflare can stop a machine at any time, so be ready to start such a process again. 0.0.9 refuses the setting that gives them longer. So as soon as the new server answers, set `config.machine.max_awake_seconds` on the environment, at most 86400 (24 hours), and send each such session a message within 6 hours: it takes the setting with its next turn. Move what must run for longer out of the session.

Then deploy the server with the `checkfu` command of this release. Upgrade no app and no other installed `checkfu` command before the server, and do not keep an upgraded one on a server of 0.0.9. An app on an upgraded SDK sends a request again when its answer is lost, and 0.0.9 can then start a second paid run, agent message or eval run, store a second budget or add a second channel.

If a runner starts from the same installed `checkfu`, do not restart it between installing the new command and the new server's first answer.

In the first minutes, and for up to 24 hours where a session, channel or environment stays busy, a request can answer 503 with "The service is updating to a new release". Send it again some minutes later. A channel is added only once when you repeat the request with the same `Idempotency-Key`.

As soon as the new server answers, and not before:

- To keep the old limit on tool calls, set `max_tool_calls_per_turn: 64` on the agent. If the answer is 503, send it again some minutes later.
- Upgrade every other installed `checkfu` command, such as the one in CI, but not runners, and every app on the Effect client: those of 0.0.9 cannot read an agent or a session from the new server, and they fail on an event type they do not know, such as `session.machine_used`, which any session gets whose turn uses its machine. A create that such a client reports as failed may have been made: look before you repeat it.
- Upgrade every app that calls `runWithLocalTools`. The one of 0.0.9 stops at an event type it does not know, and takes no option against it: your tool then does not run, and the session stays at `requires_action`. The new one returns with `stopReason: "requires_action"` when a call waits for somebody else: pass `onRequiresAction` if the script is to wait for an approval, and list in `tools` every custom tool it answers.
- In an app that changes a session's model with `POST /v1/sessions/{session_id}/runtime`, drop `harness` from that request: 0.0.9 requires it and this release refuses it. The types of the 0.0.9 Promise client do not allow this: send it with `client.request({ method, path, body })` until you upgrade the client.
- In an app that uses session tokens and names an `actor` anywhere, in a token's requests or when its server starts a turn, mint a new token for each person with that `actor`. 0.0.9 refuses the field when a token is minted. This release refuses an `actor` that the token was not minted for, and a token without one cannot answer an approval or a question in a turn started for a person. On the 0.0.9 Promise client, mint the token with `client.request` too.
- When you upgrade an app on the TypeScript SDK, with either client, run its type check. The types of answers have new values, such as new event types, the `pull_request` checkout of a repository, the `session.outputs_recorded` trigger and the `otlp_http_protobuf` protocol of a trace destination, so a `switch` or `Record` that must name every value can stop compiling. Give a `switch` over values from the API a default branch.

After the deploy:

16. If `CHECKFU_API_DOMAIN` is set, check that each OAuth client's `redirect_uri` is registered with the service. It changes for a client that was set up through another address of the server, such as one on `workers.dev`.
17. Upgrade the runners on your own machines, each when no turn runs on it: `checkfu sessions list --status running` lists the sessions of a workspace with a turn running; look in each workspace that uses the runner's environment. Stop the old runner with Ctrl-C or SIGTERM, not by killing it, and give it 60 seconds to clean up: `docker stop`, for one, waits only 10 unless you pass `-t 90`. If it was killed, clean up first as the note "Two self-hosted runners can share a Docker host" says. Remove `--unrestricted-egress` from the start command. If it has `--allowed-hosts`, list `github.com` there for sessions that clone, fetch or push, and `api.github.com` for `gh` and the GitHub API, before you start the new runner; 0.0.9 accepts these entries too (note "A runner's --allowed-hosts also covers requests relayed through Checkfu").
18. Upgrade the other apps on the Promise client, and delete `allowUnknownEventTypes` from them. The new client answers an unknown query parameter with `BadRequestError`, where the old one ignored it. In JavaScript, look for options such as `signal` beside `after`; they had no effect there and belong in the third argument:

   ```ts
   client.sessions.events.stream(id, { after, signal }) // before
   client.sessions.events.stream(id, { after }, { signal }) // now
   ```
19. Upgrade the apps on the Python client. Install it from the source of this release: `python -m pip install --force-reinstall ./packages/sdk-python`. To tell them apart whatever the version number says: the new one has `Checkfu.pages`, the old one does not. It needs Python 3.12, and it now reads `CHECKFU_WORKSPACE`: unset that variable where the app is to stay in the default workspace; an empty value is refused. Two more changes can stop a script; see the notes "Follow a session from Python for as long as it runs" and "Python rejects unsupported idempotency keys".
20. To start one run for all the files a turn saves, instead of one for each file, change the Automation's `file.created` trigger to `session.outputs_recorded`.
21. Unpause the Automations that you paused for this upgrade. Look at the `platform_triggers` of each one first. If the time of a one-time schedule passed while it was paused, unpausing answers 400 until you send a new `schedule` with it (note "Unpausing an Automation asks for a new time when its one-time run was missed").

If something is wrong after the upgrade, go forward to a later release. Stored data stays as this release left it, and a session that ran a turn on this release runs no more turns on 0.0.9.

Config changes: none
