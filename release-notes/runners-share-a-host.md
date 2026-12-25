# Two self-hosted runners can share a Docker host

`checkfu runner` names itself after the host unless `--runner-id` is set, so runners for two environments on one host had the same id. When one started or stopped, it removed the other's session containers, and starting one removed the other's egress forwarder, which cut its sessions off the network. A runner now removes only what belongs to its own environment, and its forwarder and session networks carry the environment id in their names.

Two runners for the same environment on one host still need different `--runner-id` values.

If an older runner crashed on this host, the new one does not find what it left. Remove the forwarder with `docker rm -f $(docker ps -aq --filter label=checkfu.runner-egress=<runner id>)`, then the networks with `docker network rm $(docker network ls -q --filter label=checkfu.runner-egress=<runner id>)`.

Config changes: none.
