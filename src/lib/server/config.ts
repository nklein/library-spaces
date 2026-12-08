import {
	CHAT_API,
	CHAT_API_KEY,
	CHAT_BASE_URL,
	CHAT_MODEL,
	CHAT_REASONING_EFFORT,
	DATA_DIR,
	EMBED_API,
	EMBED_API_KEY,
	EMBED_BASE_URL,
	EMBED_MODEL,
	EMBED_MODEL_CHANGE_CONFIRM,
	OLLAMA_API_KEY,
	OLLAMA_HOST
} from '$app/env/private';

/** Which API a model server speaks: Ollama's own, or OpenAI's (base URL includes the /v1). */
export type ModelApi = 'ollama' | 'openai';

const api = (name: string, value: string): ModelApi => {
	if (value === 'ollama' || value === 'openai') return value;
	throw new Error(`${name} must be "ollama" or "openai", not "${value}"`);
};

/**
 * Each model's server defaults to the local Ollama (OLLAMA_HOST, OLLAMA_API_KEY). A key set for a
 * server of its own isn't inherited from OLLAMA_API_KEY, so it isn't sent somewhere unexpected.
 */
function server(prefix: string, apiName: string, baseUrl: string, apiKey: string) {
	const which = api(`${prefix}_API`, apiName);
	return {
		api: which,
		// Ollama serves the OpenAI API under /v1.
		baseUrl: baseUrl || (which === 'openai' ? `${OLLAMA_HOST.replace(/\/+$/, '')}/v1` : OLLAMA_HOST),
		apiKey: baseUrl ? apiKey : apiKey || OLLAMA_API_KEY
	};
}

export const config = {
	embed: {
		...server('EMBED', EMBED_API, EMBED_BASE_URL, EMBED_API_KEY),
		model: EMBED_MODEL,
		changeConfirm: EMBED_MODEL_CHANGE_CONFIRM
	},
	chat: {
		...server('CHAT', CHAT_API, CHAT_BASE_URL, CHAT_API_KEY),
		model: CHAT_MODEL,
		reasoningEffort: CHAT_REASONING_EFFORT
	},
	dataDir: DATA_DIR
};
