//  Relay between Aethex and the Google Apps Script web app (a Cloudflare Worker). 
//  Apps Script answers every POST with a redirect, and Aethex blocks redirects.
//  This follows the redirect and returns the final JSON.

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const action = url.searchParams.get('action');
    if (request.method !== 'POST') return reply({ ok: false, error: 'POST only' }, 405);
    if (!env.SHEET_KEY || url.searchParams.get('key') !== env.SHEET_KEY) return reply({ ok: false, error: 'unauthorized' }, 401);
    if (!['book', 'outcome', 'webhook'].includes(action)) return reply({ ok: false, error: 'unknown action' }, 404);

    const body = await request.text();
    if (action === 'webhook') {
      // Nobody is waiting on the line, so answer at once and save in the background.
      ctx.waitUntil(send(env, action, body, 25000).then(r => { if (!r.ok) console.error('webhook not saved', r.error); }));
      return reply({ ok: true, accepted: true });
    }
    return reply(await send(env, action, body, 8000)); // Aethex allows a tool 9 seconds
  },
};

async function send(env, action, body, timeout) {
  try {
    const target = `${env.SHEET_URL}?${new URLSearchParams({ action, key: env.SHEET_KEY })}`;
    const res = await fetch(target, {
      method: 'POST', body, headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(timeout),
    });
    return JSON.parse(await res.text());
  } catch (err) {
    console.error(action, err.name);
    return { ok: false, error: 'Technical problem. It may or may not be saved. The team will confirm.' };
  }
}

function reply(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}
