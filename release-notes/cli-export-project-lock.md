# CLI export protects project state during concurrent writes

Export and apply now share a project lock. If another command creates a project while export is reading the workspace, export stops before writing any YAML or replacing the lockfile.

Config changes: none
