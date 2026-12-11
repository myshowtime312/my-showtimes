// Reads config.json, asks SceneF's public MCP server for the next 7 days of showtimes,
// and writes data/showtimes.json for the app. Needs Node 18+ and no packages.
import fs from 'node:fs/promises';

const ENDPOINT = process.env.SCENEF_MCP || 'https://scenef.com/mcp';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const LOG = [];
for (const k of ['log', 'error']) { const o = console[k].bind(console); console[k] = (...a) => { if (LOG.length < 500) LOG.push((k === 'error' ? '! ' : '') + a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ')); o(...a); }; }
async function saveStatus() { try { await fs.mkdir('data', { recursive: true }); await fs.writeFile('data/status.json', JSON.stringify({ generated: new Date().toISOString(), log: LOG }, null, 1)); } catch {} }
let sid = null, rid = 0;

async function rpc(method, params, notify) {
  const body = { jsonrpc: '2.0', method, ...(params ? { params } : {}) };
  if (!notify) body.id = ++rid;
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(sid ? { 'mcp-session-id': sid } : {}) },
    body: JSON.stringify(body),
  });
  const s = res.headers.get('mcp-session-id'); if (s) sid = s;
  if (notify) { await res.text().catch(() => {}); return null; }
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const text = await res.text();
  let msg;
  if ((res.headers.get('content-type') || '').includes('event-stream')) {
    const datas = text.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).filter(Boolean).map(d => JSON.parse(d));
    msg = datas.find(m => m.id === body.id) || datas[datas.length - 1];
  } else msg = JSON.parse(text);
  if (!msg) throw new Error('empty reply');
  if (msg.error) throw new Error(msg.error.message || JSON.stringify(msg.error));
  return msg.result;
}

async function init() {
  sid = null;
  await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'my-showtimes', version: '1.0' } });
  await rpc('notifications/initialized', null, true);
}

async function tool(name, args) {
  for (let a = 0; ; a++) {
    try {
      const r = await rpc('tools/call', { name, arguments: args });
      if (r.isError) throw new Error((r.content || []).map(c => c.text).join(' ') || 'tool error');
      let v = r.structuredContent;
      if (!v) {
        const t = (r.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
        try { v = JSON.parse(t); } catch { v = t; }
      }
      if (v && typeof v === 'object' && v.payload && !v.venues) v = typeof v.payload === 'string' ? JSON.parse(v.payload) : v.payload;
      return v;
    } catch (e) {
      if (a >= 2) throw e;
      await sleep(/HTTP (429|5\d\d)/.test(String(e.message)) ? 5000 * (a + 1) : 1500 * (a + 1));
      if (/HTTP 40[04]/.test(String(e.message))) await init();
    }
  }
}

const dayKey = (d, tz) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(d);

async function resolveZip(zip) {
  const v = await tool('scenef_resolve_board', { place: zip });
  const txt = typeof v === 'string' ? v : JSON.stringify(v);
  console.log('  resolve', zip, '->', txt.slice(0, 200));
  let r = v && typeof v === 'object' && (v.region || v.board || v.region_id || v.regionId);
  if (typeof r !== 'string') { const m = txt.match(/region["']?\s*[=:]\s*["']?([a-z0-9-]+)/i); r = m && m[1]; }
  if (!r) throw new Error('no SceneF board for ' + zip + ': ' + txt.slice(0, 160));
  return r.toLowerCase();
}

async function venueIds(board) {
  const p = await tool('scenef_search_showtimes', { region: board, venues: ['zzz-none'], response_format: 'detailed' });
  const note = p && p.coverage_note;
  const m = note && note.match(/\(([^)]*)\)/);
  if (!m) throw new Error('could not read theater list for ' + board);
  return m[1].split(',').map(x => x.trim()).filter(Boolean);
}

async function pool(jobs, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < jobs.length) { const j = jobs[i++]; await fn(j); } }));
}

async function fetchBoard(board, tz, rows, seen, asOfs) {
  const ids = await venueIds(board);
  const days = [...Array(7)].map((_, i) => dayKey(new Date(Date.now() + i * 864e5), tz));
  const jobs = [];
  for (let i = 0; i < ids.length; i += 4) for (const d of days) jobs.push([ids.slice(i, i + 4), d]);
  let failed = 0;
  await pool(jobs, 4, async ([vs, d]) => {
    try {
      const p = await tool('scenef_search_showtimes', { region: board, venues: vs, date: d, response_format: 'detailed' });
      if (!p || typeof p !== 'object') { failed++; return; }
      if (p.data_as_of) asOfs.push(p.data_as_of);
      for (const v of p.venues || []) for (const s of v.showtimes || []) {
        if (s.screening_id) { const k = board + s.screening_id; if (seen.has(k)) continue; seen.add(k); }
        const f = s.film || {}; if (!f.title || !s.starts_at) continue;
        const vn = s.venue || v;
        rows.push([f.key || (f.title + (f.year || '')), f.title, f.year || null, f.runtime_min || null, f.directors || [],
          board + ':' + (vn.venue_id || vn.name), vn.name || v.name, vn.neighborhood || '', s.starts_at, s.ticket_url || '', s.source_tier || '', s.tags || []]);
      }
    } catch (e) { failed++; console.error('  lookup failed', board, d, e.message); }
  });
  console.log(`  ${board}: ${ids.length} theaters, ${jobs.length} lookups, ${failed} failed`);
}

// One-time look at the Chicago theater sites. Saves their pages into data/probe/ the first time
// this runs (so the page layouts can be read), then does nothing on later runs. Never fails the update.
async function probeOnce() {
  try { await fs.access('data/probe'); return; } catch {}
  await fs.mkdir('data/probe', { recursive: true });
  const UA = 'Mozilla/5.0 (compatible; my-showtimes-personal/1.0; personal showtimes viewer)';
  const seeds = process.env.PROBE_SEEDS ? JSON.parse(process.env.PROBE_SEEDS) : {
    siskel: ['https://www.siskelfilmcenter.org/', 'https://www.siskelfilmcenter.org/playing-this-week', 'https://www.siskelfilmcenter.org/playing-this-month', 'https://www.siskelfilmcenter.org/robots.txt'],
    musicbox: ['https://www.musicboxtheatre.com/', 'https://www.musicboxtheatre.com/now-showing', 'https://www.musicboxtheatre.com/films/now-showing', 'https://www.musicboxtheatre.com/robots.txt'],
    facets: ['https://www.facets.org/', 'https://facets.org/calendar/', 'https://facets.org/cinema', 'https://facets.org/robots.txt'],
  };
  const index = [];
  const grab = async (site, url, n) => {
    const row = { site, url };
    try {
      const res = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,*/*' }, redirect: 'follow', signal: AbortSignal.timeout(25000) });
      const body = await res.text();
      row.status = res.status; row.finalUrl = res.url; row.type = res.headers.get('content-type'); row.bytes = body.length;
      const file = site + '-' + n + (url.endsWith('robots.txt') ? '.txt' : '.html');
      await fs.writeFile('data/probe/' + file, body.slice(0, 1500000)); row.file = file;
      row.jsonld = (body.match(/application\/ld\+json/g) || []).length;
      row.links = [...new Set([...body.matchAll(/href="([^"#]+)"/g)].map(m => m[1]))].filter(h => /calendar|showtimes|now-showing|playing|schedule|screening|program|film/i.test(h)).slice(0, 60);
      return body;
    } catch (e) { row.error = String(e && e.message || e); }
    finally { index.push(row); }
    return '';
  };
  for (const [site, urls] of Object.entries(seeds)) {
    let n = 0; const seen = new Set(urls);
    for (const u of urls) {
      const body = await grab(site, u, n++);
      if (!body || u.endsWith('robots.txt') || n > 4) continue;
      const host = new URL(u).host.replace(/^www\./, '');
      const extra = [...new Set([...body.matchAll(/href="([^"#]+)"/g)].map(m => { try { return new URL(m[1], u).href } catch { return '' } }))]
        .filter(h => h && new URL(h).host.replace(/^www\./, '') === host && /calendar|showtimes|now-showing|playing-this|schedule/i.test(h) && !seen.has(h)).slice(0, 3);
      for (const h of extra) { seen.add(h); await grab(site, h, n++); }
    }
  }
  await fs.writeFile('data/probe/index.json', JSON.stringify(index, null, 1));
  console.log('Saved ' + index.length + ' pages to data/probe/');
}
try { await probeOnce(); } catch (e) { console.error('probe skipped:', e && e.message || e); }

const cfg = JSON.parse(await fs.readFile('config.json', 'utf8'));
let old = { places: [] };
try { old = JSON.parse(await fs.readFile('data/showtimes.json', 'utf8')); } catch {}
await init();

const places = []; let okCount = 0;
for (const pl of cfg.places) {
  console.log('Place:', pl.label);
  const tz = pl.tz || 'America/Los_Angeles';
  const rows = [], seen = new Set(), asOfs = [];
  try {
    const boards = pl.boards || [await resolveZip(pl.zip)];
    for (const b of boards) { try { await fetchBoard(b, tz, rows, seen, asOfs); } catch (e) { console.error('  board failed', b, e.message); } }
    if (!rows.length) throw new Error('no screenings found');
    rows.sort((a, b) => a[8].localeCompare(b[8]));
    places.push({ id: pl.id, label: pl.label, tz, boards: pl.boards || null, asOf: asOfs.sort()[0] || null, rows });
    okCount++;
  } catch (e) {
    console.error('  FAILED:', e.message);
    const prev = old.places.find(p => p.id === pl.id);
    if (prev) { console.error('  keeping the previous data for', pl.label); places.push(prev); }
  }
}
if (!okCount) { console.error('Nothing was updated.'); await saveStatus(); process.exit(1); }
await fs.mkdir('data', { recursive: true });
await fs.writeFile('data/showtimes.json', JSON.stringify({ generated: new Date().toISOString(), places }));
console.log('Wrote data/showtimes.json with', places.map(p => `${p.label}: ${p.rows.length}`).join(', '));
await saveStatus();
