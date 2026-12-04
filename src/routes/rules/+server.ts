import { redirect } from '@sveltejs/kit';

/** The Controls page became part of the Controls page; old links and bookmarks still work. */
export const GET = () => redirect(308, '/controls');
