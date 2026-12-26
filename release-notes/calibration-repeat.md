# A failed calibration is not repeated by the SDKs

When reading the calibration of a decision fails after the decision model may have been asked, the API now answers with `x-should-retry: false`. The TypeScript and Python SDKs then report the failure instead of repeating the read, which could ask and pay for the same question again. Answers that were kept are not asked for again when you read the calibration later.

Config changes: none
