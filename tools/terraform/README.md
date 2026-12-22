# Checkfu provider

Build from this directory with Go 1.26.5 or newer. Use a separate working directory for each workspace. Set `CHECKFU_BASE_URL` to the server origin and `CHECKFU_API_KEY` to a key with access to the resources. Plain HTTP is limited to loopback.

```sh
dev=$(mktemp -d)
go build -o "$dev/terraform-provider-checkfu" .
export TF_CLI_CONFIG_FILE="$dev/dev.tfrc"
cat > "$TF_CLI_CONFIG_FILE" <<EOF_CONFIG
provider_installation {
  dev_overrides {
    "checkfu/checkfu" = "$dev"
  }
  direct {}
}
EOF_CONFIG
mkdir "$dev/example"
cd "$dev/example"
cat > main.tf <<'CONFIG'
terraform {
  required_providers {
    checkfu = { source = "checkfu/checkfu" }
  }
}

resource "checkfu_agent" "reviewer" {
  name  = "Reviewer"
  model = "gpt-4o-mini"
}
CONFIG
terraform plan
terraform apply
```

This uses the local development override. Skip registry initialization. Choose a model available on your server. Edit the published agent name in the dashboard and run `terraform plan` again to see the repair. To inspect a specific resource address and its dependencies, use `terraform plan -target=checkfu_agent.reviewer`. Run a full plan before applying. Unset `TF_CLI_CONFIG_FILE` when finished.

## Resource fields

The embedded [manifest](resources.json) lists every input. Use a plain string for a string field or a reference ID (agent or model). For a JSON field, append `_json` and use `jsonencode`, for example `event_types_json = jsonencode(["*"])`. Supply the whole nested value. Omitted optional attributes are server-managed. Removing an optional attribute releases control of it. To clear a nullable JSON field, use `jsonencode(null)`.

When you set `metadata_json`, Terraform manages the entire map. Applying removes keys missing from configuration, including keys added outside Terraform. Set `metadata_json = jsonencode({})` to remove every key on any supported resource. Omit the attribute to leave metadata alone. Agent, Automation and Memory Store updates also accept `jsonencode(null)` to clear metadata. Use an object when creating resources or updating an Environment.

| Resource | Required inputs | Destroy |
| --- | --- | --- |
| checkfu_agent | name, model | Archive |
| checkfu_environment | name | Archive |
| checkfu_automation | name and a valid workflow or agent configuration | Archive |
| checkfu_memory_store | name | Archive |
| checkfu_webhook | url, event_types_json | Delete |
| checkfu_api_key | name | Archive |

Updates to key inputs replace the key. API key `secret` and webhook `signing_secret` are sensitive computed attributes. State and saved plans can contain secrets. Restrict access, encrypt storage and keep these files out of source control. The provider reads the server credential from the environment.

## Verification

From the repository root, `bun run generate` derives the resource manifest from OpenAPI and `bun run generate:check` detects drift. Run `go -C tools/terraform test ./...` for schema and permission checks. With Go and the CLI on PATH, run `CHECKFU_TEST_PROVIDER=1 bun run --cwd tools/release test Provider.test.ts`. The test builds a temporary provider, applies all six resources to the local test API, verifies targeted and full plans after an external edit, repairs the drift and destroys the fixtures.

CI runs the Go tests and local API fixture in the `test (rest)` leg on every pull request, merge group and push to main. The same commands run during triage with Go 1.26.5 and Terraform 1.14.8.
