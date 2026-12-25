# Keep a run going when its workspace cannot list it

One failed write to the list of runs could end a healthy automation run as an internal error. The run now goes on, and later writes bring the list up to date.

Config changes: none
