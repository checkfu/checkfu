# A replaced runner key gets no more work, also from a lease that waits

Checkfu checks a runner's key again when work arrives for its waiting lease. If the key was replaced or deleted meanwhile, the lease answers 401 and the work goes to the next runner with a valid key.

Config changes: none
