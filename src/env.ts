import { defineEnvVars } from '@sveltejs/kit/env';

const withDefault = (fallback: string) => (value: string | undefined) => value || fallback;

export const variables = defineEnvVars({
	OLLAMA_HOST: {
		description: 'Local or default Ollama server, used for any model without a base URL of its own.',
		schema: withDefault('http://localhost:11434')
	},
	OLLAMA_API_KEY: {
		description: 'Bearer key for OLLAMA_HOST, e.g. when it is https://ollama.com. Never commit it.',
		schema: withDefault('')
	},
	EMBED_API: {
		description: 'API of the embedding server: "ollama", or "openai" for OpenAI-compatible services.',
		schema: withDefault('ollama')
	},
	EMBED_BASE_URL: {
		description:
			'Embedding server. Empty means OLLAMA_HOST (OLLAMA_HOST/v1 with EMBED_API=openai). ' +
			'For openai, include the version path, e.g. https://api.example.com/v1.',
		schema: withDefault('')
	},
	EMBED_API_KEY: {
		description: 'Bearer key for EMBED_BASE_URL; without one, OLLAMA_API_KEY is used. Never commit it.',
		schema: withDefault('')
	},
	CHAT_API: {
		description: 'API of the chat server: "ollama", or "openai" for OpenAI-compatible services.',
		schema: withDefault('ollama')
	},
	CHAT_BASE_URL: {
		description:
			'Server for CHAT_MODEL (answers, image descriptions), e.g. https://ollama.com. Empty means ' +
			'OLLAMA_HOST (OLLAMA_HOST/v1 with CHAT_API=openai).',
		schema: withDefault('')
	},
	CHAT_API_KEY: {
		description: 'Bearer key for CHAT_BASE_URL; without one, OLLAMA_API_KEY is used. Never commit it.',
		schema: withDefault('')
	},
	CHAT_REASONING_EFFORT: {
		description:
			'With CHAT_API=openai, sent as reasoning_effort to stop thinking models reasoning first. ' +
			'Set it empty for services that reject it.',
		schema: (value: string | undefined) => value ?? 'none'
	},
	EMBED_MODEL: {
		description:
			'Embedding model. Changing it re-embeds everything; the server explains how to confirm that at startup.',
		schema: withDefault('embeddinggemma')
	},
	EMBED_MODEL_CHANGE_CONFIRM: {
		description: 'Confirms a change of EMBED_MODEL: the code the server printed when it saw the change.',
		schema: withDefault('')
	},
	CHAT_MODEL: {
		description: 'Model for answers and image descriptions, e.g. gemma4:cloud after `ollama signin`.',
		schema: withDefault('gemma4-12b-128k:latest')
	},
	DATA_DIR: {
		description: 'Where the SQLite database and uploaded files live.',
		schema: withDefault('data')
	}
});
