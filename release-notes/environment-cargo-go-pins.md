# An environment installs cargo crates and Go packages, and pins apt versions

`packages.cargo` installs crates with `cargo install`, optionally at an exact `@version`. `packages.go` installs Go packages at an exact `@vX.Y.Z` with `go install`. Both put their tools in `/usr/local/bin` and install Debian's toolchain first when the machine has none. An apt package can be pinned as `name=version`. Under limited networking, cargo needs the crates.io hosts and Go needs proxy.golang.org and sum.golang.org, each with deb.debian.org for the toolchain.

Config changes: none
