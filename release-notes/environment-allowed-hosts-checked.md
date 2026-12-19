# An environment's allowed hosts must be hosts

An entry in `allowed_hosts` that could never match a request, such as `https://x.com`, `x.com/path`, ` x.com` or `*.example.com`, is now refused with a 400 that names the entry. Before, it was saved and every request to the meant host was blocked. Host names are saved in lower case. The field's description in the API reference states the matching rule. Environments already saved are read as before.

Config changes: none
