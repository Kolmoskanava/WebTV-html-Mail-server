// WebTV mail server, no database.
const http = require('http');
const crypto = require('crypto');

const DOMAIN = 'webtv.net';
const MAX_BODY = 64 * 1024;   // largest accepted request
const MAX_PENDING = 200;      // waiting messages per mailbox
const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

// Everything is kept in memory: it is lost whenever the server sleeps, restarts or is redeployed.
const users = new Map();   // name -> key hash
let messages = [];         // waiting messages
const MAX_TOTAL = 2000;

const hash = key => crypto.createHash('sha256').update(key).digest('hex');
const fail = (status, error) => Object.assign(new Error(error), { status });

// An unknown name is claimed by the first key that uses it (also after a restart).
function auth(user, key) {
  if (!NAME.test(user) || typeof key !== 'string' || key.length < 16) throw fail(400, 'Bad name or key');
  if (!users.has(user)) users.set(user, hash(key));
  if (users.get(user) !== hash(key)) throw fail(409, 'This address is taken');
}

const routes = {
  '/register'({ user, key }) {
    auth(user, key);
    return {};
  },

  '/send'({ from, key, to, subject, body }) {
    auth(from, key);
    if (!NAME.test(to)) throw fail(400, 'Bad address');
    if (messages.filter(m => m.to === to).length >= MAX_PENDING || messages.length >= MAX_TOTAL) throw fail(429, 'That mailbox is full');
    const id = crypto.randomUUID(), date = Date.now();
    messages.push({ id, from, to, subject: String(subject || '(no subject)').slice(0, 200), body: String(body || '').slice(0, 20000), date });
    return { id, date };
  },

  '/pending'({ user, key }) {
    auth(user, key);
    return { messages: messages.filter(m => m.to === user).slice(0, 100)
      .map(m => ({ ...m, from: `${m.from}@${DOMAIN}`, to: `${m.to}@${DOMAIN}` })) };
  },

  '/ack'({ user, key, ids }) {
    auth(user, key);
    if (!Array.isArray(ids)) throw fail(400, 'Bad ids');
    messages = messages.filter(m => m.to !== user || !ids.includes(m.id));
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

const port = process.env.PORT || 3000;
server.listen(port, () => console.log('WebTV mail server on port ' + port));
