'use strict';
// Provider API keys, encrypted at rest: DATA_DIR/provider-keys.json (mode 600), AES-256-GCM.
// The encryption key is PROVIDER_KEY_SECRET (.env, or DATA_DIR/secrets.json when .env is missing / read-only),
// so a copy of the data folder alone does not reveal the keys. Plain keys never leave the server.
const fs = require('fs');
const crypto = require('crypto');

function createKeyStore(file, secret) {
  if (!secret) throw new Error('provider key store needs a secret');
  const k = crypto.createHash('sha256').update('provider-keys:' + secret).digest();
  let data = { v: 1, keys: {} };
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); if (j && j.keys) data = j; } catch {}
  const save = () => { const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 }); fs.renameSync(tmp, file); try { fs.chmodSync(file, 0o600); } catch {} };
  const enc = (s) => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', k, iv);
    const ct = Buffer.concat([c.update(String(s), 'utf8'), c.final()]); return [iv, c.getAuthTag(), ct].map(b => b.toString('base64')).join('.'); };
  const dec = (s) => { try { const [iv, tag, ct] = String(s).split('.').map(x => Buffer.from(x, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', k, iv); d.setAuthTag(tag); return Buffer.concat([d.update(ct), d.final()]).toString('utf8'); } catch { return ''; } };
  return {
    get: (id) => (data.keys[id] ? dec(data.keys[id]) : ''),
    set(id, value) { if (value) data.keys[id] = enc(value); else delete data.keys[id]; save(); },
    del(id) { if (data.keys[id]) { delete data.keys[id]; save(); } },
  };
}

module.exports = { createKeyStore };
