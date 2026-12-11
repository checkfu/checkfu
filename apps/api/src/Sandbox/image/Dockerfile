# The machine a session's commands run in. The workspace reads, writes and saves its files with
# GNU coreutils, findutils and tar, which the base image has, and zstd; the rest is what an agent
# reaches for. UID 1000 (harness) and UID 1001 (agent) provide G2 container privilege separation.
FROM node:24-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates curl gh git jq python3 python3-pip python3-venv ripgrep unzip zstd \
	&& rm -rf /var/lib/apt/lists/* \
	&& echo 'Acquire::EnableSrvRecords "false";' > /etc/apt/apt.conf.d/99checkfu-no-srv \
	&& python3 -m compileall -q -j0 /usr/lib/python3/dist-packages /usr/lib/python3.[0-9]* >/dev/null 2>&1 || true \
	&& usermod --login harness --home /home/harness --move-home node \
	&& groupmod --new-name harness node \
	&& groupadd --gid 1001 agent \
	&& useradd --uid 1001 --gid 1001 --create-home --shell /bin/bash agent \
	&& usermod -aG agent harness \
	&& mkdir -p /run/checkfu-harness /workspace \
	&& chown harness:harness /run/checkfu-harness \
	&& chmod 0700 /run/checkfu-harness \
	&& chown agent:agent /workspace \
	&& chmod 0775 /workspace
COPY --from=ghcr.io/astral-sh/uv:0.13.9@sha256:d3b601f0c7b118bc1753febf7c41cc80981df678445e0254284eecf84db79a7d /uv /usr/local/bin/uv
WORKDIR /
