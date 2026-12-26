# Run a Session's processes from the API

`POST /v1/sessions/{session_id}/processes` runs a command in the background in the Session's machine without a turn, such as the project's own server. `GET …/processes` lists the machine's processes, those the Agent started included, `GET …/processes/{process_id}/output` reads their output from an offset, and `POST …/processes/{process_id}/stop` stops one. Before, only the Agent could do any of this. A process started this way ends after `max_seconds`, 1 hour when omitted. A session token needs the new scope `processes:write`, which is granted only when asked for.

A machine that only background processes keep awake now sleeps 6 hours after the last work in it, and its processes end with it. Listing, reading or stopping processes is not work, so it does not keep a machine awake. Before, one forgotten process kept it running for ever. `config.machine.max_awake_seconds` on an Environment sets another limit, from 60 seconds to 24 hours.

`GET /v1/capabilities` lists `session_processes` on servers that have this.

Breaking: a background process that an Agent started with `process_start` ends when its machine has had no other work for 6 hours. On 0.0.9 it kept the machine awake for as long as it ran. To give it longer, set `config.machine.max_awake_seconds` on the Environment, at most 86400 (24 hours); an existing Session takes the setting with its next turn. Run a service that must stay up for longer outside the Session.

Config changes: `config.machine.max_awake_seconds` on Environments is new and optional.
