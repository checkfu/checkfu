# Metadata keys may not contain "="

Setting a metadata key that contains `=` is now refused with a 400 that names the key. The `?metadata=key=value` filter splits each pair at its first `=`, so such a key could never be found. Keys saved before this change still read back, and can be removed by setting them to `null`.

Config changes: none
