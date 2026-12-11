// Reads config.json, asks SceneF's public MCP server for the next 7 days of showtimes,
// and writes data/showtimes.json for the app. Needs Node 18+ and no packages.
import fs from 'node:fs/promises';

const ENDPOINT = process.env.SCENEF_MCP || 'https://scenef.com/mcp';
const sleep = ms => new Promise(r => setTimeout(r, ms));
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
      await sleep(1500 * (a + 1));
      if (/HTTP 40[04]/.test(String(e.message))) await init();
    }
  }
}

const dayKey = (d, tz) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(d);

async function resolveZip(zip) {
  const v = await tool('scenef_resolve_board', { place: zip });
  const txt = typeof v === 'string' ? v : JSON.stringify(v);
  const m = txt.match(/region=([a-z0-9-]+)/i);
  if (!m) throw new Error('no SceneF board for ' + zip + ': ' + txt.slice(0, 160));
  return m[1].toLowerCase();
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
if (!okCount) { console.error('Nothing was updated.'); process.exit(1); }
await fs.mkdir('data', { recursive: true });
await fs.writeFile('data/showtimes.json', JSON.stringify({ generated: new Date().toISOString(), places }));
console.log('Wrote data/showtimes.json with', places.map(p => `${p.label}: ${p.rows.length}`).join(', '));
