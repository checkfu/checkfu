package main

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/hashicorp/terraform-plugin-sdk/v2/diag"
	"github.com/hashicorp/terraform-plugin-sdk/v2/helper/schema"
	"github.com/hashicorp/terraform-plugin-sdk/v2/helper/structure"
	"github.com/hashicorp/terraform-plugin-sdk/v2/helper/validation"
	"github.com/hashicorp/terraform-plugin-sdk/v2/plugin"
)

//go:embed resources.json
var resources []byte

type definition struct {
	Name, Path, Guard, Secret string
	Archive                   bool
	Fields                    []field
}
type field struct {
	Key, Kind         string
	Required, Replace bool
}

func (f field) attribute() string {
	if f.Kind == "json" {
		return f.Key + "_json"
	}
	return f.Key
}

type client struct {
	base, key string
	http      *http.Client
}

func configure(_ context.Context, _ *schema.ResourceData) (any, diag.Diagnostics) {
	base := strings.TrimRight(os.Getenv("CHECKFU_BASE_URL"), "/")
	u, err := url.Parse(base)
	if err != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || !(u.Scheme == "https" || u.Scheme == "http" && (u.Hostname() == "localhost" || u.Hostname() == "127.0.0.1" || u.Hostname() == "::1")) {
		return nil, diag.Errorf("Set CHECKFU_BASE_URL to an HTTPS endpoint or local test server")
	}
	key := os.Getenv("CHECKFU_API_KEY")
	if key == "" {
		return nil, diag.Errorf("Set CHECKFU_API_KEY")
	}
	return &client{base, key, &http.Client{Timeout: 45 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}, nil
}

var missing = errors.New("resource not found")

func (c *client) call(ctx context.Context, method, path string, body map[string]any) (map[string]any, error) {
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			return nil, err
		}
	}
	req, err := http.NewRequestWithContext(ctx, method, c.base+path, &buf)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.key)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := c.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode == 404 {
		return nil, missing
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return nil, fmt.Errorf("%s %s: %s (request %s)", method, path, res.Status, res.Header.Get("Request-Id"))
	}
	if res.StatusCode == 204 {
		return nil, nil
	}
	var value map[string]any
	decoder := json.NewDecoder(res.Body)
	decoder.UseNumber()
	if err := decoder.Decode(&value); err != nil {
		return nil, err
	}
	return value, nil
}

func (d definition) path(data *schema.ResourceData) string {
	return d.Path + "/" + url.PathEscape(data.Id())
}

func (d definition) read(ctx context.Context, data *schema.ResourceData, meta any) diag.Diagnostics {
	value, err := meta.(*client).call(ctx, "GET", d.path(data), nil)
	if errors.Is(err, missing) || value["archived_at"] != nil || value["status"] == "archived" {
		data.SetId("")
		return nil
	}
	if err != nil {
		return diag.FromErr(err)
	}
	return d.record(data, value)
}

func (d definition) record(data *schema.ResourceData, value map[string]any) diag.Diagnostics {
	id, ok := value["id"].(string)
	if !ok || id == "" || id == "." || id == ".." || strings.Contains(id, "/") || data.Id() != "" && data.Id() != id {
		return diag.Errorf("Unexpected %s id", d.Name)
	}
	data.SetId(id)
	if d.Guard != "" {
		version, ok := value[d.Guard].(json.Number)
		if !ok {
			return diag.Errorf("Missing %s", d.Guard)
		}
		if err := data.Set("remote_version", version.String()); err != nil {
			return diag.FromErr(err)
		}
	}
	if d.Secret != "" && value[d.Secret] != nil {
		if err := data.Set(d.Secret, value[d.Secret]); err != nil {
			return diag.FromErr(err)
		}
	}
	for _, f := range d.Fields {
		v := value[f.Key]
		if f.Kind == "json" && data.Get(f.attribute()) == "null" {
			metadata, object := v.(map[string]any)
			if v == nil || (f.Key == "metadata" && object && len(metadata) == 0) {
				v = json.RawMessage("null")
			}
		}
		if v != nil {
			switch f.Kind {
			case "reference":
				if obj, ok := v.(map[string]any); ok {
					v = obj["id"]
				}
			case "json":
				encoded, err := json.Marshal(v)
				if err != nil {
					return diag.FromErr(err)
				}
				v = string(encoded)
			}
		}
		if err := data.Set(f.attribute(), v); err != nil {
			return diag.FromErr(err)
		}
	}
	return nil
}

func metadataPatch(previous, desired string) (map[string]*string, error) {
	var old map[string]string
	if previous != "" {
		if err := json.Unmarshal([]byte(previous), &old); err != nil {
			return nil, err
		}
	}
	var patch map[string]*string
	if err := json.Unmarshal([]byte(desired), &patch); err != nil {
		return nil, err
	}
	if patch != nil {
		for key := range old {
			if _, keep := patch[key]; !keep {
				patch[key] = nil
			}
		}
	}
	return patch, nil
}

func (d definition) write(ctx context.Context, data *schema.ResourceData, meta any) diag.Diagnostics {
	body := map[string]any{}
	path := d.Path
	if data.Id() != "" {
		path = d.path(data)
		if d.Guard != "" {
			body[d.Guard] = json.Number(data.Get("remote_version").(string))
		}
	}
	for _, f := range d.Fields {
		key := f.attribute()
		if data.Id() != "" && (!data.HasChange(key) || f.Replace) {
			continue
		}
		v, ok := data.GetOk(key)
		if !ok && data.Id() == "" && !f.Required {
			continue
		}
		if f.Key == "metadata" && data.Id() != "" {
			if !ok {
				continue
			}
			old, desired := data.GetChange(key)
			patch, err := metadataPatch(old.(string), desired.(string))
			if err != nil {
				return diag.FromErr(err)
			}
			v = patch
		} else if f.Kind == "json" {
			v = json.RawMessage(v.(string))
		}
		body[f.Key] = v
	}
	value, err := meta.(*client).call(ctx, "POST", path, body)
	if err != nil {
		return diag.FromErr(err)
	}
	return d.record(data, value)
}

func (d definition) remove(ctx context.Context, data *schema.ResourceData, meta any) diag.Diagnostics {
	method, path := "DELETE", d.path(data)
	if d.Archive {
		method, path = "POST", path+"/archive"
	}
	_, err := meta.(*client).call(ctx, method, path, nil)
	if err != nil && !errors.Is(err, missing) {
		return diag.FromErr(err)
	}
	data.SetId("")
	return nil
}

// A limited network denies both kinds of access by default. Compare those
// defaults explicitly so a newly enabled permission still shows up in plans.
func networkDefaults(raw string) string {
	var config map[string]any
	decoder := json.NewDecoder(strings.NewReader(raw))
	decoder.UseNumber()
	if decoder.Decode(&config) != nil {
		return raw
	}
	network, ok := config["networking"].(map[string]any)
	if !ok || network["type"] != "limited" {
		return raw
	}
	for _, name := range []string{"allow_mcp_servers", "allow_package_managers"} {
		if _, set := network[name]; !set {
			network[name] = false
		}
	}
	encoded, err := json.Marshal(config)
	if err != nil {
		return raw
	}
	return string(encoded)
}

func (d definition) resource() *schema.Resource {
	attrs := map[string]*schema.Schema{}
	r := &schema.Resource{Schema: attrs, CreateContext: d.write, ReadContext: d.read, DeleteContext: d.remove}
	for _, f := range d.Fields {
		a := &schema.Schema{Type: schema.TypeString, Required: f.Required, Optional: !f.Required, Computed: !f.Required, ForceNew: f.Replace}
		if f.Kind == "json" {
			a.ValidateFunc = validation.StringIsJSON
			if d.Name == "environment" && f.Key == "config" {
				a.DiffSuppressFunc = func(_ string, old, new string, _ *schema.ResourceData) bool {
					return networkDefaults(old) == networkDefaults(new)
				}
			}
			a.StateFunc = func(v any) string {
				normalized, err := structure.NormalizeJsonString(v)
				if err != nil {
					return v.(string)
				}
				return normalized
			}
		}
		if !f.Replace {
			r.UpdateContext = d.write
		}
		attrs[f.attribute()] = a
	}
	if d.Secret != "" {
		attrs[d.Secret] = &schema.Schema{Type: schema.TypeString, Computed: true, Sensitive: true}
	}
	if d.Guard != "" {
		attrs["remote_version"] = &schema.Schema{Type: schema.TypeString, Computed: true}
	}
	return r
}

func provider() *schema.Provider {
	var defs []definition
	if err := json.Unmarshal(resources, &defs); err != nil {
		panic(err)
	}
	p := &schema.Provider{ResourcesMap: map[string]*schema.Resource{}, ConfigureContextFunc: configure}
	for _, d := range defs {
		p.ResourcesMap["checkfu_"+d.Name] = d.resource()
	}
	return p
}
func main() { plugin.Serve(&plugin.ServeOpts{ProviderFunc: provider}) }
