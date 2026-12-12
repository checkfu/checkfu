# Multi-stage static Go build for the UID-1002 Checkfu workspace-agent.
# Build from monorepo root: docker build -f packages/workspace-agent/Dockerfile .
FROM golang:1.25-alpine AS builder
WORKDIR /src/packages/workspace-agent
COPY packages/workspace-agent/go.mod ./
COPY packages/workspace-agent/cmd ./cmd
COPY packages/workspace-agent/internal ./internal
ARG TARGETOS=linux
ARG TARGETARCH=amd64
RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} \
	go build -trimpath -ldflags="-s -w" -o /out/checkfu-workspace-agent ./cmd/workspace-agent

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
	&& groupadd --gid 1002 workspace-agent \
	&& useradd --uid 1002 --gid 1002 --no-create-home --shell /usr/sbin/nologin workspace-agent \
	&& usermod -aG agent harness \
	&& usermod -aG agent workspace-agent \
	&& mkdir -p /run/checkfu-harness /run/checkfu-workspace-agent /workspace /mnt/session/outputs \
	&& chown harness:harness /run/checkfu-harness \
	&& chmod 0700 /run/checkfu-harness \
	&& chown workspace-agent:workspace-agent /run/checkfu-workspace-agent \
	&& chmod 0700 /run/checkfu-workspace-agent \
	&& chown agent:agent /workspace /mnt/session/outputs \
	&& chmod 2775 /workspace /mnt/session/outputs
COPY --from=ghcr.io/astral-sh/uv:0.13.9@sha256:d3b601f0c7b118bc1753febf7c41cc80981df678445e0254284eecf84db79a7d /uv /usr/local/bin/uv
COPY --from=builder /out/checkfu-workspace-agent /usr/local/bin/checkfu-workspace-agent
RUN chmod 0755 /usr/local/bin/checkfu-workspace-agent
WORKDIR /
