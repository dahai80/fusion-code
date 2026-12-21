export async function previewPlugin(plugin: string) {
	const { previewRegistryPlugin } = await import(
		"../../commands/plugins/registry.js"
	);
	return previewRegistryPlugin(plugin);
}

export async function installPluginFromRegistry(
	plugin: string,
	scope: "user" | "project" | "local",
) {
	const { installRegistryPlugin } = await import(
		"../../commands/plugins/registry.js"
	);
	return installRegistryPlugin(plugin, scope);
}
