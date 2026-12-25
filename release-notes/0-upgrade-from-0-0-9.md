# Upgrade from 0.0.9 in this order

The TypeScript SDK has two clients, and they are upgraded at different times: the Promise client, imported from `@checkfu/sdk`, and the Effect client, imported from `@checkfu/sdk/effect`.

Before you deploy:

1. Test the upgrade on a separate stage. There is no way back to 0.0.9 with `checkfu deploy --rollback`: the command stops with "This release has no verified rollback to the requested revision."
2. Check the settings. `CHECKFU_API_KEY` needs at least 16 characters, and `CHECKFU_PROVIDERS` cannot use `workspace-default` or `workspace-fast` as the ID of a provider or model: the deploy stops on either. `DEEPSEEK_API_KEY` is no longer read, so have that key at hand for after the deploy.
3. Export again every setting that `checkfu deploy` does not save, such as `CHECKFU_API_DOMAIN`, `CHECKFU_JURISDICTION` and `CHECKFU_VAULT_ENCRYPTION_KEYS`. The [configuration page](https://docs.checkfu.com/self-hosting/configuration) lists them.
4. In apps that call `sessions.events.stream` on the Promise client of 0.0.9 or older, pass `allowUnknownEventTypes: true` to it.
5. Remove `harness` from agent files and from the requests that create or update an agent. Release 0.0.9 does not need it there. Also remove code that reads `harness` from an answer (note "The app and CLI no longer use the agent harness").
6. Give the times in time filters a time zone, such as `2026-12-01T00:00:00Z`. This release answers 400 without one (note "Names refuse control characters, and time filters take only documented times").
7. Give apps that send `user.interrupt` and then wait for `session.status_idle` a time limit: an idle session now accepts the interrupt, and no such event follows (note "Let a bash call hand a long command over to the background").

Then deploy the server with the `checkfu` command of this release. As soon as the new server answers, and not before:

- Upgrade every other installed `checkfu` command, such as the one in CI, but not runners, and every app on the Effect client: those of 0.0.9 cannot read an agent or a session from the new server. A create that such a client reports as failed may have been made: look before you repeat it.
- Upgrade every app that calls `runWithLocalTools`. The one of 0.0.9 stops at an event type it does not know, and takes no option against it.
- In an app that changes a session's model with `POST /v1/sessions/{session_id}/runtime`, drop `harness` from that request: 0.0.9 requires it and this release refuses it. The types of the 0.0.9 Promise client do not allow this: send it with `client.request({ method, path, body })` until you upgrade the client.
- In an app that uses session tokens and names an `actor` anywhere, in a token's requests or when its server starts a turn, mint a new token for each person with that `actor`. 0.0.9 refuses the field when a token is minted. This release refuses an `actor` that the token was not minted for, and a token without one cannot answer an approval or a question in a turn started for a person. On the 0.0.9 Promise client, mint the token with `client.request` too.

After the deploy:

1. If you used `DEEPSEEK_API_KEY`, save that key as a provider credential in each workspace that runs DeepSeek models. Then update each agent that already uses one: set `model.provider_credential_id`, or send its `model` again, which picks up the workspace's one saved key.
2. If agents, sessions or workflow steps run on `gpt-5`, `gpt-5-mini`, `gpt-5-nano`, `gpt-5-pro`, `o3` or `o3-pro` with an OpenAI key, move them to another model. OpenAI shut these down on 11 December. `GET /v1/models/{model_id}` names the one to use in `replaced_by`.
3. If `CHECKFU_API_DOMAIN` is set, read each OAuth client's `redirect_uri` and register it with the service if it changed. It changes for a client that was set up through another address of the server, such as one on `workers.dev`.
4. Upgrade the runners on your own machines. Remove `--unrestricted-egress` from their start command.
5. Upgrade the other apps on the Promise client, and delete `allowUnknownEventTypes` from them.
6. Upgrade the apps on the Python client. It needs Python 3.12, and it now reads `CHECKFU_WORKSPACE`: unset that variable where the app is to stay in the default workspace; an empty value is refused. Two more changes can stop a script; see the notes "Follow a session from Python for as long as it runs" and "Python rejects unsupported idempotency keys".

Upgrade no app and no installed `checkfu` command before the server, and do not keep an upgraded one on a server of 0.0.9; only the command that deploys comes first. An app on an upgraded SDK sends a request again when its answer is lost, and 0.0.9 can then start a second paid run, agent message or eval run, or store a second budget. 0.0.9 also ignores what it does not know in a query: `items=failed` on a rerun runs the whole batch again, and the new `from`, `to`, `actor_id` and `resource_id` filters of the audit log have no effect.

If something is wrong after the upgrade, go forward to a later release. Stored data stays as this release left it, and a session that ran a turn on this release runs no more turns on 0.0.9. What other notes say about a rollback matters only if you put 0.0.9 back some other way.

Config changes: none
