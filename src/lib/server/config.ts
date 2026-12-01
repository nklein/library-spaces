import {
	CHAT_API_KEY,
	CHAT_BASE_URL,
	CHAT_MODEL,
	DATA_DIR,
	EMBED_MODEL,
	OLLAMA_API_KEY,
	OLLAMA_HOST
} from '$app/env/private';

export const config = {
	/** Embeddings always use the Ollama server at OLLAMA_HOST. */
	embedHost: OLLAMA_HOST,
	embedApiKey: OLLAMA_API_KEY,
	embedModel: EMBED_MODEL,
	/** Chat can use a different Ollama-API server (e.g. https://ollama.com); defaults to OLLAMA_HOST. */
	chatHost: CHAT_BASE_URL || OLLAMA_HOST,
	chatApiKey: CHAT_BASE_URL ? CHAT_API_KEY : CHAT_API_KEY || OLLAMA_API_KEY,
	chatModel: CHAT_MODEL,
	dataDir: DATA_DIR
};
