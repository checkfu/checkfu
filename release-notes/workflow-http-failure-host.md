# Failed HTTP steps name the request

A failed HTTP step says which request it was, for example `The server returned HTTP 404. The request was GET api.example.com.` Only the method and the host are named, never the path, query, headers or body. The host is left out when a template can change it.

Config changes: none.
