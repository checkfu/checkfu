import { automationWorkflowStack } from "./AutomationWorkflowFixture.stack.ts"
import WorkflowHttpFixtureWorker from "./WorkflowHttpFixtureWorker.ts"

export default automationWorkflowStack(
	"AutomationWorkflowRestartFixture",
	false,
	WorkflowHttpFixtureWorker,
)
