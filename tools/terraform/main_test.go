package main

import (
	"github.com/hashicorp/terraform-plugin-sdk/v2/helper/schema"
	"testing"
)

func TestResources(t *testing.T) {
	p := provider()
	if err := p.InternalValidate(); err != nil {
		t.Fatal(err)
	}
	if len(p.ResourcesMap) != 6 {
		t.Fatal("expected six managed resources")
	}
	for name, key := range map[string]string{"checkfu_webhook": "signing_secret", "checkfu_api_key": "secret"} {
		s := p.ResourcesMap[name].Schema[key]
		if !s.Sensitive || !s.Computed {
			t.Fatalf("%s is not protected", key)
		}
	}
	if !p.ResourcesMap["checkfu_api_key"].Schema["scopes_json"].ForceNew {
		t.Fatal("key scope changes require replacement")
	}
}

func TestLimitedNetworking(t *testing.T) {
	compare := provider().ResourcesMap["checkfu_environment"].Schema["config_json"].DiffSuppressFunc
	config := `{"networking":{"type":"limited","allowed_hosts":[]}}`
	for _, permission := range []string{"allow_mcp_servers", "allow_package_managers"} {
		remote := `{"networking":{"type":"limited","allowed_hosts":[],"` + permission + `":`
		if !compare("", remote+"false}}", config, nil) || compare("", remote+"true}}", config, nil) {
			t.Fatal(permission)
		}
	}
}

func TestEndpoint(t *testing.T) {
	t.Setenv("CHECKFU_API_KEY", "local")
	for _, base := range []string{"http://example.com", "https://user@example.com", "https://example.com?query", ""} {
		t.Setenv("CHECKFU_BASE_URL", base)
		if _, diagnostics := configure(t.Context(), &schema.ResourceData{}); !diagnostics.HasError() {
			t.Fatalf("accepted %s", base)
		}
	}
}
