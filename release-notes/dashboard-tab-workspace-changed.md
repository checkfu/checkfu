# A dashboard tab stops when another tab switches the workspace

Switching the workspace in one dashboard tab changes the workspace that every other open tab sends its requests to. Those tabs now open a prompt that names the new workspace and offers **Reload**, and the page behind the prompt cannot be used. Before, a tab that still showed the old workspace could create an environment or send a message in the new one.

Config changes: none.
