import { randomBytes } from 'node:crypto';
import { config } from './config';
import { db, deleteMeta, getMeta, normalizeModel, setMeta } from './db';
import { embed } from './models';

/**
 * Changing EMBED_MODEL means every vector has to be made again: vectors from different models
 * can't be compared. So the server won't start with a new model until the change is confirmed.
 *
 * The first start with a new model stores a random code (with the old and new model names) and
 * stops, saying how to confirm: restart with EMBED_MODEL_CHANGE_CONFIRM set to that code. The
 * code is kept, so a restart loop (Docker's `restart: unless-stopped`) keeps printing the same
 * one. It's tied to that change: switching to yet another model gets a new code, so a confirm
 * left in .env never confirms a later change.
 *
 * Confirming drops the vectors and records the new model; sync.ts then re-embeds every chunk in
 * the background (nothing is fetched or described again). Restoring the old model instead just
 * drops the code.
 *
 * Before offering a code, and again before acting on one, the new model is tried once: if it
 * can't be reached or used, it's better to know before the old vectors are gone.
 */

const PENDING = 're-index confirm';

interface Pending {
	from: string;
	to: string;
	code: string;
}

function readPending(): Pending | null {
	try {
		return JSON.parse(getMeta(PENDING) ?? 'null') as Pending | null;
	} catch {
		return null;
	}
}

export type EmbedModelCheck = { ok: true; changed?: { from: string; to: string } } | { ok: false; message: string };

/** How long to wait for the new model to answer: a cold model can take a while to load. */
const PROBE_MS = 120_000;

/** Ask the embedding model for one vector. Null if it answered; otherwise why not. */
async function probeEmbedModel(): Promise<string | null> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`no answer within ${PROBE_MS / 1000} seconds`)), PROBE_MS);
	});
	try {
		const [vec] = await Promise.race([embed(['A test of the embedding model.']), timeout]);
		return vec?.length ? null : 'it returned no vector';
	} catch (e) {
		return e instanceof Error ? e.message : String(e);
	} finally {
		clearTimeout(timer);
	}
}

/** Run at startup, before anything is embedded. */
export async function checkEmbedModelAtStartup(): Promise<EmbedModelCheck> {
	const stored = getMeta('embed_model');
	const wanted = normalizeModel(config.embed.model);
	const given = config.embed.changeConfirm.trim();
	if (!stored || stored === wanted) {
		deleteMeta(PENDING);
		if (given)
			console.warn('[embed] EMBED_MODEL_CHANGE_CONFIRM is set, but no change of model is waiting for it. It can be removed.');
		return { ok: true };
	}

	const failure = await probeEmbedModel();
	if (failure)
		return {
			ok: false,
			message: [
				`The EMBED_MODEL changed from ${stored} to ${wanted}, but ${wanted} can't be used:`,
				`    ${failure}`,
				'Check that the model is available (for Ollama, `npm run tool:fetch-models` fetches it) and',
				`that its EMBED_* settings are right, then start again. Or restore the EMBED_MODEL ${stored}.`
			].join('\n')
		};

	let pending = readPending();
	if (!pending || pending.from !== stored || pending.to !== wanted) {
		pending = { from: stored, to: wanted, code: randomBytes(6).toString('hex') };
		setMeta(PENDING, JSON.stringify(pending));
	}
	if (given === pending.code) {
		switchModel(wanted);
		return { ok: true, changed: { from: stored, to: wanted } };
	}

	const lines = [
		`The EMBED_MODEL changed from ${stored} to ${wanted}.`,
		'This requires re-indexing everything in your library with the new model.',
		`If you don't want to do this, please restore the EMBED_MODEL ${stored}.`,
		'If you do want to do this, restart with the following environment variable set:',
		'',
		`    EMBED_MODEL_CHANGE_CONFIRM="${pending.code}"`
	];
	if (given) lines.push('', `(EMBED_MODEL_CHANGE_CONFIRM is set to "${given}", which isn't the code for this change.)`);
	return { ok: false, message: lines.join('\n') };
}

/**
 * Drop the old vectors and record the new model, in one transaction. The vector table is made
 * again, at the new model's size, by the first vector stored. Chunks keep their text and their
 * keyword index; each start re-embeds chunks without vectors until there are none.
 */
function switchModel(model: string) {
	db.transaction(() => {
		db.exec(`DROP TABLE IF EXISTS vec_chunks`);
		deleteMeta('embed_dims');
		setMeta('embed_model', model);
		deleteMeta(PENDING);
	})();
}
