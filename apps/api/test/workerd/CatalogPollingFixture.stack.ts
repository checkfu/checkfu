import { automationWorkflowStack } from "./AutomationWorkflowFixture.stack.ts"
import OAuthPiHarnessWorker from "./OAuthPiHarnessWorker.ts"

export default automationWorkflowStack(
	"CatalogPollingFixture",
	false,
	undefined,
	OAuthPiHarnessWorker,
)
