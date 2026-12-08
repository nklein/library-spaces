#!/usr/bin/env node
/**
 * Fetches the models the library uses into an Ollama server: EMBED_MODEL, and CHAT_MODEL. The
 * default chat model, gemma4-12b-128k, isn't in Ollama's library: it's made as ./Modelfile says
 * (gemma4 with a 128k context). Models already there are left alone (pass --update to fetch them
 * again), as are models reached through an OpenAI-compatible API (CHAT_API or EMBED_API=openai).
 *
 *   node tools/fetch-models.mjs [--update]
 *
 * Settings come from the environment, or from .env in the current folder: OLLAMA_HOST,
 * OLLAMA_API_KEY, EMBED_MODEL, CHAT_MODEL, and EMBED_BASE_URL / CHAT_BASE_URL (with their API
 * keys) for a model on a server of its own. Defaults are those in src/env.ts.
 */
import { readFileSync } from 'node:fs';
import { Ollama } from 'ollama';

try {
	process.loadEnvFile('.env');
} catch {
	// No .env: the environment alone.
}

const env = (name, fallback = '') => process.env[name] || fallback;
const update = process.argv.includes('--update');

const OLLAMA_HOST = env('OLLAMA_HOST', 'http://localhost:11434');
const MADE_HERE = 'gemma4-12b-128k'; // the default CHAT_MODEL, made from ./Modelfile

/** Where a model is, as the app sees it (src/lib/server/config.ts). */
function server(prefix) {
	const baseUrl = env(`${prefix}_BASE_URL`);
	return {
		api: env(`${prefix}_API`, 'ollama'),
		host: baseUrl || OLLAMA_HOST,
		apiKey: baseUrl ? env(`${prefix}_API_KEY`) : env(`${prefix}_API_KEY`) || env('OLLAMA_API_KEY')
	};
}

const wanted = [
	{ role: 'embedding', name: env('EMBED_MODEL', 'embeddinggemma'), ...server('EMBED') },
	{ role: 'chat', name: env('CHAT_MODEL', `${MADE_HERE}:latest`), ...server('CHAT') }
];

const bare = (name) => name.replace(/:latest$/, '');

/** A Modelfile's base model and parameters (only FROM and PARAMETER lines are understood). */
function readModelfile(path) {
	const out = { from: '', parameters: {} };
	for (const line of readFileSync(path, 'utf8').split('\n')) {
		const [word, ...rest] = line.trim().split(/\s+/);
		if (/^from$/i.test(word)) out.from = rest.join(' ');
		else if (/^parameter$/i.test(word) && rest.length >= 2) {
			const value = rest.slice(1).join(' ');
			out.parameters[rest[0]] = Number.isFinite(Number(value)) ? Number(value) : value;
		}
	}
	if (!out.from) throw new Error(`${path} has no FROM line.`);
	return out;
}

/** Wait for the server to answer: on a first start, Ollama may still be coming up. */
async function reachable(client, host) {
	for (let i = 0; ; i++) {
		try {
			return await client.list();
		} catch (e) {
			if (i >= 60) throw new Error(`Couldn't reach Ollama at ${host}: ${e.message}`);
			if (i === 0) console.log(`Waiting for Ollama at ${host}…`);
			await new Promise((r) => setTimeout(r, 2000));
		}
	}
}

/** Print a progress stream's status, with a percentage while downloading (at most every 2 s). */
async function follow(stream) {
	let status = '';
	let shown = 0;
	for await (const p of stream) {
		const pct = p.total ? ` ${Math.floor((100 * (p.completed ?? 0)) / p.total)}%` : '';
		if (p.status !== status || (pct && Date.now() - shown > 2000)) {
			console.log(`  ${p.status}${pct}`);
			status = p.status;
			shown = Date.now();
		}
	}
}

let failed = false;
for (const m of wanted) {
	if (m.api !== 'ollama') {
		console.log(`${m.role}: ${m.name} is reached through an OpenAI-compatible API; nothing to fetch.`);
		continue;
	}
	try {
		const client = new Ollama({ host: m.host, headers: m.apiKey ? { Authorization: `Bearer ${m.apiKey}` } : undefined });
		const have = (await reachable(client, m.host)).models.map((x) => bare(x.name));
		if (have.includes(bare(m.name)) && !update) {
			console.log(`${m.role}: ${m.name} is already in Ollama at ${m.host}.`);
			continue;
		}
		if (bare(m.name) === MADE_HERE) {
			const { from, parameters } = readModelfile(new URL('../Modelfile', import.meta.url));
			console.log(`${m.role}: making ${m.name} from ${from} (${JSON.stringify(parameters)})`);
			// Creating fetches the base model too, if it's missing.
			await follow(await client.create({ model: MADE_HERE, from, parameters, stream: true }));
		} else {
			console.log(`${m.role}: fetching ${m.name}`);
			await follow(await client.pull({ model: m.name, stream: true }));
		}
	} catch (e) {
		console.error(`${m.role}: ${m.name} failed: ${e.message}`);
		failed = true;
	}
}
process.exit(failed ? 1 : 0);
