import { building } from '$app/env';
import type { ServerInit } from '@sveltejs/kit/hooks';
import { startSync } from '#lib/server/sync.ts';
import { applyFrontMatter, buildKeywordIndex, markSvgsForReindex, migrateStorage, updateTextKinds } from '#lib/server/migrate.ts';

/** Runs once, before the server answers its first request. */
export const init: ServerInit = () => {
	if (building) return;
	migrateStorage();
	buildKeywordIndex();
	markSvgsForReindex();
	updateTextKinds();
	applyFrontMatter();
	startSync();
};
