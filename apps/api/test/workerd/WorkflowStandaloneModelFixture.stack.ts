import { automationWorkflowStack } from "./AutomationWorkflowFixture.stack.ts"
import WorkflowModelHost from "./WorkflowModelHost.ts"

export default automationWorkflowStack(
	"WorkflowStandaloneModelFixture",
	false,
	undefined,
	WorkflowModelHost,
)
