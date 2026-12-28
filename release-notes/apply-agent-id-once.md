# Apply an Automation and its Agent together

When an Automation names its default Agent by ID without a version, a single
`checkfu apply` now updates both files to use the new Agent version. Previously
the Automation could stay one version behind until a second apply.

Config changes: none
