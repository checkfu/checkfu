/** Write the path of a field as code reaches it, such as `events[0].content`. */
export const fieldPath = (path: ReadonlyArray<PropertyKey>): string =>
	path.reduce<string>((parent, key) => {
		if (typeof key === "string" && /^[a-z_$][\w$]*$/iu.test(key)) {
			return parent === "" ? key : `${parent}.${key}`
		}
		return `${parent}[${typeof key === "string" ? JSON.stringify(key) : String(key)}]`
	}, "")
