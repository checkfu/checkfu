# Terraform removes stale managed metadata

Applying a configured `metadata_json` now removes remote keys absent from the desired map. Use `jsonencode({})` to clear all keys.

Config changes: review configured metadata before applying. Omit the attribute to leave externally managed keys alone.
