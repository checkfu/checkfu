# Send traces to collectors that take only protobuf

A trace exporter's `protocol` can be `otlp_http_protobuf` as well as `otlp_http_json`: the same spans, sent as OTLP protobuf. A workspace can have 20 trace exporters; it was 5. Not yet tried against a running collector.

Config changes: none.
