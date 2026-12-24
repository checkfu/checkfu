# Test a workflow on as much data as a run accepts

Testing a workflow refused a Map or Filter result over 16 KiB and a script result over 2 KiB, although a run accepts 256 KiB for both. A test now has the same limits as a run.

Config changes: none.
