# A self-hosted runner starts machines on an arm64 host

`checkfu runner` now runs Checkfu's sandbox image as `linux/amd64`, the only platform it is built for. Docker Desktop on an Apple Silicon Mac, or any other arm64 host, then emulates it. Before, every machine failed with "no matching manifest for linux/arm64". `--platform` names another platform for an `--image` built for it, and the start line says when the image runs under emulation.

Config changes: none.
