# Rotating vault keys reaches trace exporters and open sign-ins

`checkfu custody rewrap` and `POST /v1/custody/rewrap` now also re-encrypt the headers of every workspace's trace exporters, and connect page sign-ins that are still open. Before, neither was re-encrypted nor counted, so removing the old key stopped trace delivery until the key was put back or the exporter was created again.

With this, a sweep covers every secret that `CHECKFU_VAULT_ENCRYPTION_KEYS` encrypts. A part of the deployment can keep running the previous deploy for up to 24 hours. What it holds now counts as `locked` until it runs the new one, where it counted as `skipped` before. Sweep until a whole sweep reports `0` updated and `0` locked, then remove the old key.

Config changes: none
