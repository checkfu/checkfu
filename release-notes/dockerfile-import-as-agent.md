# An imported Dockerfile gives a config the agent can set up

Setup steps run as the agent, not as root. `POST /v1/environments/import-dockerfile` now lists a `WORKDIR` or `COPY` outside `/home/agent`, `/workspace` and `/tmp`, and a `RUN` that needs root for `apt`, in `unmapped` with the reason, instead of making a step that fails. `apt-get install` maps to `packages` wherever it stands.

Variables in `ENV`, `WORKDIR` and `COPY` take the value an earlier `ENV` gave them, and `$PATH` stands for the machine's own. `COPY file .` puts the file in the current directory.

Only the first stage is imported. Every line of a later stage is listed in `unmapped`.

Config changes: none
