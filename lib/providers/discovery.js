'use strict';
// Model discovery on top of the adapters' listModels(): every configured key is asked, results are cached per
// connection + key, and two different facts are kept apart:
//   visible - the key's model list contains the model (says nothing about quota, billing or permission to run it)
//   access  - a real generation request with that key succeeded ('ok') or was refused ('denied')
// A connector opts in with discovery(ctx) -> spec:
//   { adapter, conn, keys, local, models (built-in entries kept first), aliases (names that are not real models),
//     listOpts (passed to adapter.listModels), filter(model), canVerify }  or null = no model list to ask for.
// The cache file holds model names and HMAC fingerprints only - never a key, a masked key or a URL.
const fs = require('fs');
const crypto = require('crypto');
const { maskTail, redactKeys, isRateLimit, trimUrl } = require('./util');

const DAY = 86400e3;
const LOCAL_TTL_MS = 30e3;   // local servers: models come and go with a pull / load
const ERROR_TTL_MS = 30e3;   // a failing key is not asked again on every dialog open
const KEEP_MS = 60 * DAY;    // unused entries are dropped from the file
const PARALLEL = 4;
const VERIFY_MS = 120e3;     // an overloaded model can take over a minute to answer even one token

async function mapLimit(list, fn) {
  const out = new Array(list.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(PARALLEL, list.length) }, async () => { while (i < list.length) { const n = i++; out[n] = await fn(list[n], n); } }));
  return out;
}
function errText(e, keys) {
  const m = e && e.name === 'TimeoutError' ? 'timeout (no answer)' : e && e.cause && e.cause.code ? `${e.message} (${e.cause.code})` : String((e && e.message) || e);
  return redactKeys(m, keys).slice(0, 300);
}
// what a failed generation request says about access. 429 / 5xx / network errors prove nothing either way.
function classify(e) {
  const st = Number(e && e.status), msg = String((e && e.message) || '');
  if (isRateLimit(e)) return 'rate_limited';
  if ([401, 403, 404].includes(st) || (st === 400 && /api.?key.{0,20}(not valid|invalid)|invalid.{0,10}api.?key/i.test(msg))) return 'denied';
  return 'error';
}

function createDiscovery({ file, secret, ttlMs = 6 * 3600e3, now = Date.now }) {
  if (!secret) throw new Error('model discovery needs a secret');
  let data = { v: 1, lists: {}, access: {} };
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); if (j && j.v === 1 && j.lists && j.access) data = j; } catch {}
  const errors = new Map(), inflight = new Map(); // memory only
  const save = () => {
    const old = now() - KEEP_MS;
    for (const [k, v] of Object.entries(data.lists)) if (!(v && v.at > old)) delete data.lists[k];
    for (const [k, v] of Object.entries(data.access)) {
      for (const [m, a] of Object.entries(v || {})) if (!(a && a.at > old)) delete v[m];
      if (!v || !Object.keys(v).length) delete data.access[k];
    }
    try { const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 }); fs.renameSync(tmp, file); } catch {} // a cache: losing it is fine
  };
  const hmac = (...parts) => crypto.createHmac('sha256', 'model-discovery:' + secret).update(JSON.stringify(parts)).digest('hex').slice(0, 32);
  const accessId = (s, key) => hmac('access', s.adapter.id, trimUrl(s.conn.baseUrl), s.conn.auth || null, s.conn.headers || null, key || '');
  const listId = (s, key) => hmac('list', accessId(s, key), s.listOpts || null);
  const slots = (s) => (s.keys.length ? s.keys.map((key, i) => ({ key, slot: i + 1, tail: maskTail(key) })) : [{ key: undefined, slot: 0, tail: '' }]);

  async function listFor(s, key, refresh) {
    const id = listId(s, key), hit = data.lists[id], err = errors.get(id);
    if (!refresh) {
      if (hit && now() - hit.at < (s.local ? LOCAL_TTL_MS : ttlMs) && !err) return hit;
      if (err && now() - err.at < ERROR_TTL_MS) return { ...(hit || { models: null, at: 0 }), error: err };
    }
    if (!inflight.has(id)) inflight.set(id, (async () => {
      try {
        const models = (await s.adapter.listModels(s.conn, key, s.listOpts)).map(m => ({ value: String(m.value), label: String(m.label || m.value) }));
        errors.delete(id); data.lists[id] = { at: now(), models }; return data.lists[id];
      } catch (e) {
        const error = { at: now(), message: errText(e, s.keys), code: (e && e.code) || '' };
        errors.set(id, error); return { ...(data.lists[id] || { models: null, at: 0 }), error }; // the last good list stays usable
      } finally { inflight.delete(id); }
    })());
    return inflight.get(id);
  }
  // { model: { ok: [slots], denied: [slots], at } }
  function accessMap(s) {
    const out = {};
    for (const { key, slot } of slots(s)) for (const [m, a] of Object.entries(data.access[accessId(s, key)] || {})) {
      const o = (Object.hasOwn(out, m) && out[m]) || { ok: [], denied: [], at: 0 };
      o[a.s === 'ok' ? 'ok' : 'denied'].push(slot); o.at = Math.max(o.at, a.at);
      Object.defineProperty(out, m, { value: o, enumerable: true, configurable: true, writable: true });
    }
    return out;
  }
  // Outcome of a real request with keys[slot-1]; written only when it changes or is a day old.
  function record(s, slot, model, status) {
    if (!model || !['ok', 'denied'].includes(status) || (s.aliases || []).includes(model)) return;
    const id = accessId(s, s.keys[slot - 1]);
    const map = new Map(Object.entries(data.access[id] || {})), cur = map.get(model);
    if (cur && cur.s === status && now() - cur.at < DAY) return;
    map.set(model, { s: status, at: now() }); data.access[id] = Object.fromEntries(map); save();
  }
  async function discover(s, { refresh = false } = {}) {
    const ks = slots(s), before = ks.map(k => data.lists[listId(s, k.key)]);
    const got = await mapLimit(ks, (k) => listFor(s, k.key, refresh));
    if (ks.some((k, i) => data.lists[listId(s, k.key)] !== before[i])) save();
    const seen = new Map();
    for (const m of s.models || []) seen.set(m.value, { ...m, builtin: true, visible: [], ...((s.aliases || []).includes(m.value) ? { alias: true } : {}) });
    got.forEach((r, i) => { for (const m of r.models || []) {
      if (s.filter && !s.filter(m)) continue;
      if (!seen.has(m.value)) seen.set(m.value, { ...m, visible: [] });
      const v = seen.get(m.value).visible; if (!v.includes(ks[i].slot)) v.push(ks[i].slot);
    } });
    const keys = ks.map(({ slot, tail }, i) => ({ slot, tail, ok: !got[i].error, count: (got[i].models || []).length, at: got[i].at,
      ...(got[i].error ? { error: got[i].error.message, stale: !!got[i].models } : {}) }));
    const failed = got.every(r => r.error) ? got[0].error : null, ats = got.map(r => r.at).filter(Boolean);
    return { models: [...seen.values()], keys, access: accessMap(s), discovery: { supported: true, canVerify: s.canVerify !== false, fetchedAt: ats.length ? Math.min(...ats) : 0 },
      ...(failed ? { error: failed.message, errorKey: failed.code } : {}) };
  }
  // One minimal generation request per key (costs a few tokens) - only ever on an explicit user action.
  async function verify(s, model) {
    const results = await mapLimit(slots(s), async ({ key, slot, tail }) => {
      try { await (s.adapter.verify || s.adapter.ping).call(s.adapter, { conn: s.conn, key, model, ms: VERIFY_MS }); record(s, slot, model, 'ok'); return { slot, tail, status: 'ok' }; }
      catch (e) { const status = classify(e); record(s, slot, model, status); return { slot, tail, status, detail: errText(e, s.keys) }; }
    });
    return { model, results, access: accessMap(s) };
  }
  return { discover, verify, record };
}

module.exports = { createDiscovery, classify };
