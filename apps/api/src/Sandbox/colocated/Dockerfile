# Unified colocated sandbox image combining the @checkfu/harnesses native runtime (/srv, Claude,
# Codex, Grok Build, Antigravity) with the Checkfu workspace tools and UID 1000 (harness) /
# UID 1001 (agent) privilege separation. Stays USER root so SandboxMachine can configure egress
# trust and mount ownership before dropping privileges per command.
ARG NATIVE_BASE_IMAGE
FROM ${NATIVE_BASE_IMAGE}
USER root
RUN apt-get update \
	&& apt-get install -y --no-install-recommends git jq python3-pip ripgrep unzip \
	&& rm -rf /var/lib/apt/lists/* \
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
WORKDIR /
