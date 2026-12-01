export default {
	fetch: () =>
		new Response("Unexpected agent harness call in workflow acceptance", { status: 500 }),
}
