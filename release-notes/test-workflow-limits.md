# Test a workflow on as much data as a run accepts

Testing a workflow refused a Map or Filter result over 16 KiB and a script result over 2 KiB, although a run accepts 256 KiB for both. A test now has the same limits as a run.

Breaking: the constant `LEGACY_AUTOMATION_EACH_OUTPUT_BYTES` is no longer exported from `@checkfu/sdk/effect` and `@checkfu/sdk/Schemas`. Use `MAX_AUTOMATION_EACH_OUTPUT_BYTES`, which 0.0.9 has too.

Config changes: none.
