# A damaged stored setup is built again by itself

When the stored setup of a cloud Environment can no longer be unpacked, Checkfu now builds it again. Before, every new machine of that Environment started without its setup until someone chose **Rebuild** or changed the Environment. One Session builds it, and the others wait for the result. A full disk or a network error does not start a rebuild.

Config changes: none.
