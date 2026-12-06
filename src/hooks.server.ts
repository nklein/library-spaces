import { building } from '$app/env';
import type { ServerInit } from '@sveltejs/kit/hooks';
import { startSync } from '#lib/server/sync.ts';
import {
	applyFrontMatter,
	buildKeywordIndex,
	markSvgsForReindex,
	migrateStorage,
	spacesAsItems,
	splitTrees,
	updateTextKinds
} from '#lib/server/migrate.ts';

/** Runs once, before the server answers its first request. */
export const init: ServerInit = async () => {
	if (building) return;
	await splitTrees();
	migrateStorage();
	buildKeywordIndex();
	markSvgsForReindex();
	updateTextKinds();
	applyFrontMatter();
	spacesAsItems();
	startSync();
};
