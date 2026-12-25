# Rotating vault keys reaches the vaults of every workspace

`checkfu custody rewrap` and `POST /v1/custody/rewrap` now re-encrypt the vaults of every workspace. Before, they re-encrypted those of the default workspace only and still reported `0` locked, so removing the old key left the other workspaces' vault secrets unreadable until the key was put back.

If you rotated `CHECKFU_VAULT_ENCRYPTION_KEYS` before, keep or restore the old key after the new one and sweep again with this version. A `--cursor` from an earlier version's vault pages answers 400: start the sweep again without it.

Remove the old key once a whole sweep reports `0` updated and `0` locked. Only a sweep that started after the deploy was fully rolled out counts: parts of the deployment can run the previous one for up to 24 hours.

Config changes: none
