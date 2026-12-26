import { OTHER_KEY, OTHER_KEY_STATUS } from "../session-scope.ts"

/** For a caller that words a refusal itself: this one is said in the Worker's words. */
export const refuseOtherKey = (response: Response): void => {
	if (response.status === OTHER_KEY_STATUS) {
		throw new Error(OTHER_KEY)
	}
}
