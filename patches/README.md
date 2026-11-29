# Dependency patches

## Domain verification

The frozen dependency install applies this patch to the pinned build of `@alchemy.run/domain`. It enables the existing solver feasibility check at the start of aggregate and model exploration, as used by `Prove`. The solver can discard branches it proves unreachable and retains branches whose feasibility is unknown. The verification assertions, exploration bounds and fault obligations are unchanged.

The patch also models the shared path-segment check as a nonempty string that excludes slash, backslash, and the two dot segments. Other patterns remain explicitly unread in the proof report. The runtime codec is unchanged.

Remove the patch and its manifest and lockfile entries when the pinned build supports both capabilities. Update the dependency patch guard in the setup action at the same time.

## DeepSeek on workerd

The pinned DeepSeek LLM package imports its own manifest as JSON so workerd can bundle the version used in the provider's User-Agent.

The pinned DeepSeek provider uses manual redirects, which workerd supports. Its existing error handling rejects redirect responses and the client keeps its model credential on the original request.

The setup action checks the exact pins and SHA-256 digests for both patches.
