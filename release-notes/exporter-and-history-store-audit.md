# Trace exporters and history stores in the audit log

The audit log records when a trace exporter is created or deleted (`otel_exporter.created`, `otel_exporter.deleted`), with its name and the host of its address. The full address and the headers are never recorded.

It also records when a history store is set or deleted (`history_store.set`, `history_store.deleted`), with its name, its actor and its members. Setting a store to what it already holds adds no record.

Config changes: none
