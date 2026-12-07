export const isToolResultFileName = (name: string) =>
	/^(?:[1-9][0-9]*\.(?:png|jpg|gif|webp)|structured\.json|content\.(?:txt|json))$/u.test(name)
