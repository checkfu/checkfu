# Separate turns in a shared caller trace

Turns in the same caller trace now have distinct root and child span IDs. Reading or exporting a previously exported caller-linked turn again produces new IDs, so collectors may show both copies. Subsequent reads are stable. Turns without a caller trace keep their existing IDs.

Config changes: none
