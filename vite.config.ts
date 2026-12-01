import adapter from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
	// Vite reads __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS only from process.env, not from .env.
	// Load it here so extra hosts (e.g. a Tailscale name) can be set in .env.
	const allowedHosts =
		loadEnv(mode, process.cwd(), '__VITE_')
			.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS?.split(',')
			.map((host) => host.trim())
			.filter(Boolean) ?? [];

	return {
		// 5173 is used by another app on this machine.
		server: { port: 5180, allowedHosts },
		preview: { port: 5180, allowedHosts },
		plugins: [
			sveltekit({
				compilerOptions: {
					// Force runes mode for the project, except for libraries. Can be removed in svelte 6.
					runes: ({ filename }) =>
						filename.split(/[/\\]/).includes('node_modules') ? undefined : true
				},

				adapter: adapter()
			})
		]
	};
});
