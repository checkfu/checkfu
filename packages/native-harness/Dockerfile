FROM oven/bun:1.4.2@sha256:9114c058aeae42162ee16dd5084b95fe9473970bb6bcb5b232ab1630f0546895 AS dependencies
WORKDIR /srv
COPY . .
# A private checkout can have owner-only modes. Keep the copied files readable by the runtime user.
RUN --mount=type=cache,target=/root/.bun/install/cache \
	chmod -R a+rX /srv && \
	bun install --frozen-lockfile --production --ignore-scripts --filter @checkfu/native-harness && \
	mkdir /claude-platform /codex-platform && \
	rm -rf /srv/node_modules/.bun/@anthropic-ai+claude-agent-sdk-linux-*-musl@* && \
	mv /srv/node_modules/.bun/@anthropic-ai+claude-agent-sdk-linux-*@* /claude-platform/ && \
	mv /srv/node_modules/.bun/@openai+codex@*-linux-* /codex-platform/

FROM node:24-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
COPY --from=dependencies /claude-platform/ /srv/node_modules/.bun/
COPY --from=dependencies /codex-platform/ /srv/node_modules/.bun/
COPY --from=dependencies /srv /srv
WORKDIR /engine
USER node
EXPOSE 8080
# The Claude SDK reads Node's diagnostic report to select its Linux binary.
# Reverse DNS in that report stalls startup in a container with restricted egress.
CMD ["node", "--report-exclude-network", "/srv/packages/native-harness/src/Serve.ts"]
