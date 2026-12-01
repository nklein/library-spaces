import { defineEnvVars } from '@sveltejs/kit/env';

const withDefault = (fallback: string) => (value: string | undefined) => value || fallback;

export const variables = defineEnvVars({
	OLLAMA_HOST: {
		description: 'Ollama server for embeddings, and for chat unless CHAT_BASE_URL is set.',
		schema: withDefault('http://localhost:11434')
	},
	OLLAMA_API_KEY: {
		description: 'Only needed when OLLAMA_HOST is https://ollama.com. Never commit it.',
		schema: withDefault('')
	},
	CHAT_BASE_URL: {
		description:
			'Ollama-API server for CHAT_MODEL (answers, image descriptions), e.g. https://ollama.com. ' +
			'Empty means OLLAMA_HOST.',
		schema: withDefault('')
	},
	CHAT_API_KEY: {
		description: 'Bearer key for CHAT_BASE_URL. Empty means OLLAMA_API_KEY. Never commit it.',
		schema: withDefault('')
	},
	EMBED_MODEL: {
		description: 'Embedding model. Changing it requires re-indexing (delete data/library.db).',
		schema: withDefault('embeddinggemma')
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
