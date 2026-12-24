# `checkfu runner --unrestricted-egress` is gone

The flag did nothing: a runner started without `--allowed-hosts` already follows each environment's own networking.

Breaking: `checkfu runner --unrestricted-egress` is refused as an unknown flag. Remove it from your start command.

Config changes: `.env.example` no longer lists `CHECKFU_PUBLISH_DOMAIN`, which nothing reads.
