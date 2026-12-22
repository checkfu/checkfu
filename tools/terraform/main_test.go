package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/hashicorp/terraform-plugin-sdk/v2/helper/schema"
	"github.com/hashicorp/terraform-plugin-sdk/v2/terraform"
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

func TestManagedMetadata(t *testing.T) {
	for _, tc := range []struct{ name, desired, want string }{
		{"remove", `{"a":"1"}`, `{"a":"1","b":null}`},
		{"rename", `{"c":"3"}`, `{"a":null,"b":null,"c":"3"}`},
		{"empty", `{}`, `{"a":null,"b":null}`},
		{"clear", `null`, `null`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body map[string]json.RawMessage
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
				}
				if string(body["metadata"]) != tc.want || string(body["version"]) != "7" {
					t.Errorf("unexpected patch %s, version %s", body["metadata"], body["version"])
				}
				w.Write([]byte(`{"id":"agent_test","version":8,"metadata":{}}`))
			}))
			defer server.Close()
			const old = `{"a":"1","b":"2"}`
			state := &terraform.InstanceState{ID: "agent_test", Attributes: map[string]string{"metadata_json": old, "remote_version": "7"}}
			diff := &terraform.InstanceDiff{Attributes: map[string]*terraform.ResourceAttrDiff{"metadata_json": {Old: old, New: tc.desired}}}
			updated, diags := provider().ResourcesMap["checkfu_agent"].Apply(t.Context(), state, diff, &client{server.URL, "local", server.Client()})
			if diags.HasError() {
				t.Fatal(diags)
			}
			if updated.Attributes["remote_version"] != "8" {
				t.Fatal("missing refreshed version")
			}
		})
	}
}
