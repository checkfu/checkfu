# Two self-hosted runners can share a Docker host

`checkfu runner` names itself after the host unless `--runner-id` is set, so runners for two environments on one host had the same id. When one started or stopped, it removed the other's session containers, and starting one removed the other's egress forwarder, which cut its sessions off the network. A runner now removes only what belongs to its own environment, and its forwarder and session networks carry the environment id in their names.

Two runners for the same environment on one host still need different `--runner-id` values.

If an older runner crashed or was killed on this host, the new one does not find what it left. Do this before you start the new runner, while no runner with this ID runs on the host: the new one's containers have the same label. Remove the old one's containers with `docker rm -f $(docker ps -aq --filter label=checkfu.runner=<runner id>)`: files in them that were not saved yet are lost, and if two runners on this host share the ID, the containers of both go. The runner ID is the host name unless you set `--runner-id`, and the runner prints it when it starts. Then remove the forwarder with `docker rm -f $(docker ps -aq --filter label=checkfu.runner-egress=<runner id>)`, then the networks with `docker network rm $(docker network ls -q --filter label=checkfu.runner-egress=<runner id>)`.

Config changes: none.
