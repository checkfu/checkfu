# The workspace agent is a static Go binary with no module dependencies, cross-compiled on the
# build platform so an amd64 image builds without emulation.
FROM --platform=$BUILDPLATFORM golang:1.25-alpine@sha256:1ae0735f00daffa3aaf1363a5184c0d2dc55c78e3db4ec70241cdac97bf84b59 AS workspace-agent
ARG TARGETOS
ARG TARGETARCH
WORKDIR /src
COPY container/workspace-agent/ ./
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH \
	go build -trimpath -ldflags="-s -w" -o /out/checkfu-workspace-agent ./cmd/workspace-agent

FROM node:24-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS sandbox
ARG TARGETARCH
RUN printf 'Acquire::EnableSrvRecords "false";\n' > /etc/apt/apt.conf.d/99checkfu-no-srv && \
	apt-get update && \
	apt-get install -y --no-install-recommends ca-certificates curl git jq python3 python3-pip python3-venv python3-websocket ripgrep unzip zstd && \
	python3 -m compileall -q /usr/lib/python3* && \
	rm -rf /var/lib/apt/lists/*
RUN case "$TARGETARCH" in \
		amd64) digest=3ff57ee1d323cf8ccb836f8fa4e59b9490aec0ebf596478e90f2ddd796bbb270 ;; \
		arm64) digest=2aa49071b5cc4665ae6f3af7d513f874fa9a648daf0aa4107f0630444ffbca1f ;; \
		*) exit 1 ;; \
	esac && \
	curl --fail --silent --show-error --location --retry 3 \
		"https://github.com/cli/cli/releases/download/v2.107.0/gh_2.107.0_linux_$TARGETARCH.tar.gz" \
		--output /tmp/gh.tar.gz && \
	printf '%s  /tmp/gh.tar.gz\n' "$digest" | sha256sum --check --strict && \
	tar -xzf /tmp/gh.tar.gz --strip-components=2 -C /usr/local/bin "gh_2.107.0_linux_$TARGETARCH/bin/gh" && \
	rm -f /tmp/gh.tar.gz && \
	chmod 0755 /usr/local/bin/gh
COPY --from=ghcr.io/astral-sh/uv:0.13.9@sha256:d3b601f0c7b118bc1753febf7c41cc80981df678445e0254284eecf84db79a7d /uv /uvx /usr/local/bin/
COPY --from=workspace-agent /out/checkfu-workspace-agent /usr/local/bin/checkfu-workspace-agent
# UID 1001 (agent) runs agent shell commands; UID 1002 (workspace-agent) owns control files (0700).
# Container stays USER root so SandboxMachine can install egress CA certs and set mount ownership
# before dropping privileges per command.
RUN groupadd --gid 1001 agent && \
	useradd --uid 1001 --gid 1001 --create-home --shell /bin/bash agent && \
	groupadd --gid 1002 workspace-agent && \
	useradd --uid 1002 --gid 1002 --create-home --shell /usr/sbin/nologin workspace-agent && \
	usermod -aG agent workspace-agent && \
	mkdir -p /run/checkfu-workspace /run/checkfu-workspace-agent /workspace /mnt/session/outputs && \
	chown workspace-agent:workspace-agent /run/checkfu-workspace /run/checkfu-workspace-agent && \
	chmod 0700 /run/checkfu-workspace /run/checkfu-workspace-agent && \
	chown agent:agent /workspace /mnt/session/outputs && \
	chmod 2775 /workspace /mnt/session/outputs
USER root
WORKDIR /
CMD ["sleep", "infinity"]
