# A process that ends just before the machine sleeps reports its exit code

A background process started with `wake_on_exit` could end in the last seconds before its idle machine went to sleep. The session was then told that the process ended when the machine stopped, and its exit code and output were lost. The session is now told how the process ended first, and the machine stays up for one more idle period so the agent can read the output.

Config changes: none
