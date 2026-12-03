import { building } from '$app/env';
import type { ServerInit } from '@sveltejs/kit/hooks';
import { startSync } from '#lib/server/sync.ts';
import { buildKeywordIndex, markSvgsForReindex, migrateStorage } from '#lib/server/migrate.ts';

/** Runs once, before the server answers its first request. */
export const init: ServerInit = () => {
	if (building) return;
	migrateStorage();
	buildKeywordIndex();
	markSvgsForReindex();
	startSync();
};
