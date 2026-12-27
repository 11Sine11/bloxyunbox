/* BloxyTurn: keep every player on one host.
 *
 * Paste this near the top of the Worker (bloxyunbox-site-src/worker.js) and call
 * it from the fetch handler before anything else runs:
 *
 *     const moved = canonicalRedirect(request, url);
 *     if (moved) return moved;
 *
 * Then change CANONICAL_HOST below to the host that owns the real database.
 * While it is set, any other deployment of this code stops taking new data and
 * sends players to the home host instead of quietly writing to its own database.
 */
const CANONICAL_HOST = 'bloxyturn.bloxyturn.workers.dev';

function canonicalRedirect(request, url) {
  if (url.hostname === CANONICAL_HOST) return null;
  const home = 'https://' + CANONICAL_HOST;

  // Bots and the app talk JSON. Answer plainly instead of redirecting a POST.
  if (url.pathname.startsWith('/api/')) {
    return new Response(JSON.stringify({
      ok: false,
      error: 'wrong_host',
      home,
      message: 'This copy of BloxyTurn is retired. Point API_BASE at ' + home,
    }), { status: 409, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  }

  // A player who bookmarked the old host goes to the same page on the home host.
  return Response.redirect(home + url.pathname + url.search, 301);
}
