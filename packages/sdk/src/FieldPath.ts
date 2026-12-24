/** Write the path of a field as code reaches it, such as `events[0].content`. */
export const fieldPath = (path: ReadonlyArray<PropertyKey>): string =>
	path.reduce<string>((parent, key) => {
		if (typeof key !== "string") {
			return `${parent}[${String(key)}]`
		}
		if (!/^[a-z_$][\w$]*$/iu.test(key)) {
			return `${parent}[${JSON.stringify(key)}]`
		}
		return parent === "" ? key : `${parent}.${key}`
	}, "")
