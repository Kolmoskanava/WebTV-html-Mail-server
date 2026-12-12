// WebTV mail server. Needs the environment variable DATABASE_URL (Postgres).
const http = require('http');
const crypto = require('crypto');
const { Pool } = require('pg');

const DOMAIN = 'webtv.net';
const MAX_BODY = 64 * 1024;   // largest accepted request
const MAX_PENDING = 200;      // waiting messages per mailbox
const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is missing'); process.exit(1); }
const db = new Pool({ connectionString: process.env.DATABASE_URL });
db.on('error', e => console.error('database:', e.message));

const hash = key => crypto.createHash('sha256').update(key).digest('hex');
const fail = (status, error) => Object.assign(new Error(error), { status });

async function auth(user, key) {
  const r = await db.query('SELECT key_hash FROM users WHERE name=$1', [user]);
  if (!r.rows.length || r.rows[0].key_hash !== hash(String(key))) throw fail(403, 'Not registered');
}

const routes = {
  async '/register'({ user, key }) {
    if (!NAME.test(user) || typeof key !== 'string' || key.length < 16) throw fail(400, 'Bad name or key');
    await db.query('INSERT INTO users(name,key_hash) VALUES($1,$2) ON CONFLICT (name) DO NOTHING', [user, hash(key)]);
    const r = await db.query('SELECT key_hash FROM users WHERE name=$1', [user]);
    if (r.rows[0].key_hash !== hash(key)) throw fail(409, 'This address is taken');
    return {};
  },

  async '/send'({ from, key, to, subject, body }) {
    await auth(from, key);
    if (!NAME.test(to)) throw fail(400, 'Bad address');
    if (!(await db.query('SELECT 1 FROM users WHERE name=$1', [to])).rows.length) throw fail(404, 'No such address');
    const count = await db.query('SELECT count(*)::int AS n FROM messages WHERE recipient=$1', [to]);
    if (count.rows[0].n >= MAX_PENDING) throw fail(429, 'That mailbox is full');
    const id = crypto.randomUUID(), date = Date.now();
    await db.query('INSERT INTO messages(id,sender,recipient,subject,body,date) VALUES($1,$2,$3,$4,$5,$6)',
      [id, from, to, String(subject || '(no subject)').slice(0, 200), String(body || '').slice(0, 20000), date]);
    return { id, date };
  },

  async '/pending'({ user, key }) {
    await auth(user, key);
    const r = await db.query('SELECT * FROM messages WHERE recipient=$1 ORDER BY date LIMIT 100', [user]);
    return { messages: r.rows.map(m => ({ id: m.id, from: `${m.sender}@${DOMAIN}`, to: `${m.recipient}@${DOMAIN}`,
      subject: m.subject, body: m.body, date: Number(m.date) })) };
  },

  async '/ack'({ user, key, ids }) {
    await auth(user, key);
    if (!Array.isArray(ids)) throw fail(400, 'Bad ids');
    await db.query('DELETE FROM messages WHERE recipient=$1 AND id = ANY($2::text[])', [user, ids.map(String)]);
    return {};
  }
};

function reply(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
  });
  res.end(JSON.stringify(data));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const parts = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { reject(fail(413, 'Too large')); req.destroy(); } else parts.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString() || '{}') || {}); } catch { reject(fail(400, 'Bad JSON')); } });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return reply(res, 204, {});
  const path = req.url.split('?')[0];
  if (req.method === 'GET' && path === '/') return reply(res, 200, { ok: true, service: 'webtv-mail' });
  const route = req.method === 'POST' && Object.hasOwn(routes, path) && routes[path];
  if (!route) return reply(res, 404, { ok: false, error: 'Not found' });
  try {
    reply(res, 200, { ok: true, ...(await route(await readJson(req))) });
  } catch (e) {
    if (!e.status) console.error(e);
    reply(res, e.status || 500, { ok: false, error: e.status ? e.message : 'Server error' });
  }
});

(async () => {
  await db.query(`
    CREATE TABLE IF NOT EXISTS users(name text PRIMARY KEY, key_hash text NOT NULL);
    CREATE TABLE IF NOT EXISTS messages(id text PRIMARY KEY, sender text NOT NULL, recipient text NOT NULL,
      subject text NOT NULL, body text NOT NULL, date bigint NOT NULL);
    CREATE INDEX IF NOT EXISTS messages_recipient ON messages(recipient);`);
  const port = process.env.PORT || 3000;
  server.listen(port, () => console.log('WebTV mail server on port ' + port));
})().catch(e => { console.error(e); process.exit(1); });
