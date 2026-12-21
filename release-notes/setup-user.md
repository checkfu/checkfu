# Run environment setup as the agent

Only system package installation retains root privileges. Other packages, files and scripts run as the agent. Cached layers rebuild on next use and preserve numeric ownership.

Config changes: move setup files and install targets to writable directories such as /home/agent. Use packages.apt for system dependencies. Scripts that require root will fail.
