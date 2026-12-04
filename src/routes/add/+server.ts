import { redirect } from '@sveltejs/kit';

/** Adding happens in the library's folders now ("+ Upload here", "+ Note here", "+ Link here"). */
export const GET = () => redirect(308, '/');
