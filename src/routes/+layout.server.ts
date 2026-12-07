import { lastPlace } from '#lib/server/spaces.ts';
import type { LayoutServerLoad } from './$types';

/** The last place in the library any tab used: where a new tab starts (see place.svelte.ts). */
export const load: LayoutServerLoad = () => ({ sharedPlace: lastPlace() });
