# Audit exports and verification stop at the sequence they report

When new audit records arrive during a long export, the download now ends at the recorded head sequence. Filtered exports follow the same boundary. Verification also stops there, so new activity during a check no longer causes a false failure. Start another export or verification to include later records.

Config changes: none.
