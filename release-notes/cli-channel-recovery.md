# Retry interrupted Channel setup with the same lockfile

If `checkfu apply` loses the reply or cannot save the final Channel ID, run it again with the same lockfile, files and secrets. It reuses the original requests for the Vault credential and Channel. It also resumes an interrupted replacement without another `--rotate-secrets`. Update older CLIs before applying a project with pending Channel entries.

Config changes: none
