import { redirect } from '@sveltejs/kit';

/** Adding happens in the library's folders now ("+ Add here"). */
export const GET = () => redirect(308, '/');
