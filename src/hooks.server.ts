import { building } from '$app/env';
import type { ServerInit } from '@sveltejs/kit/hooks';
import { checkEmbedModelAtStartup } from '#lib/server/embedmodel.ts';
import { startSync } from '#lib/server/sync.ts';
import {
	applyFrontMatter,
	buildKeywordIndex,
	indexLinkFields,
	markSvgsForReindex,
	migrateStorage,
	spacesAsItems,
	splitTrees,
	updateTextKinds
} from '#lib/server/migrate.ts';

/** Runs once, before the server answers its first request. */
export const init: ServerInit = async () => {
	if (building) return;
	// A changed EMBED_MODEL needs confirming first, so refusing it leaves the library as it was.
	const model = await checkEmbedModelAtStartup();
	if (!model.ok) {
		console.error(`\n${model.message}\n`);
		process.exit(1);
	}
	if (model.changed)
		console.log(`[embed] embedding model changed from ${model.changed.from} to ${model.changed.to}; re-embedding everything`);
	await splitTrees();
	migrateStorage();
	buildKeywordIndex();
	markSvgsForReindex();
	updateTextKinds();
	applyFrontMatter();
	indexLinkFields();
	spacesAsItems();
	startSync();
};
