require('dotenv').config();
const express = require('express');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const helmet = require('helmet');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const app = express();
const isProduction = process.env.NODE_ENV === 'production';
const port = Number(process.env.PORT || 3000);
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters');
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false },
  max: 10,
  idleTimeoutMillis: 30000
});

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '30mb' }));
app.use(session({
  store: new PgSession({ pool, tableName: 'user_sessions', createTableIfMissing: true }),
  name: 'meow.sid',
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: isProduction,
    sameSite: 'lax',
    maxAge: 1000 * 60 * 60 * 8
  }
}));

const adminLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 8, standardHeaders: 'draft-7', legacyHeaders: false });
const publicDir = __dirname;

function loadDefaults() {
  const source = fs.readFileSync(path.join(publicDir, 'js/products.js'), 'utf8') +
    '\n;globalThis.__meowSeed = { products: DEFAULT_PRODUCTS, settings: DEFAULT_SHOP_SETTINGS };';
  const sandbox = {};
  vm.runInNewContext(source, sandbox, { timeout: 1000 });
  return sandbox.__meowSeed;
}

function normalizeProductImages(product) {
  const fallback = 'https://images.unsplash.com/photo-1521572267360-ee0c2909d518?auto=format&fit=crop&w=1000&q=80';
  const images = Array.isArray(product.images) ? product.images : [];
  // Do not send local paths or embedded base64 images in the bootstrap response.
  // Large data URLs can make every page load extremely slow or freeze the browser.
  const safeImages = images.filter(image =>
    typeof image === 'string' &&
    !/^file:/i.test(image.trim()) &&
    !/^javascript:/i.test(image.trim()) &&
    !/^data:image\//i.test(image.trim())
  );
  return { ...product, images: safeImages.length ? safeImages : [fallback] };
}

function requireAdmin(req, res, next) {
  if (req.session && req.session.isAdmin === true) return next();
  return res.status(401).json({ error: 'กรุณาเข้าสู่ระบบแอดมินก่อน' });
}

function sameOrigin(req, res, next) {
  const origin = req.get('origin');
  if (origin) {
    try {
      if (new URL(origin).host !== req.get('host')) return res.status(403).json({ error: 'Invalid request origin' });
    } catch (_) { return res.status(403).json({ error: 'Invalid request origin' }); }
  }
  next();
}

async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS meow_products (
      id TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS meow_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  const seed = loadDefaults();
  const count = await pool.query('SELECT COUNT(*)::int AS count FROM meow_products');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (count.rows[0].count === 0) {
      for (const product of seed.products) {
        await client.query('INSERT INTO meow_products (id, data) VALUES ($1, $2::jsonb) ON CONFLICT (id) DO NOTHING', [product.id, JSON.stringify(product)]);
      }
    }
    const settings = { ...seed.settings };
    delete settings.adminPin;
    await client.query('INSERT INTO meow_settings (id, data) VALUES (1, $1::jsonb) ON CONFLICT (id) DO NOTHING', [JSON.stringify(settings)]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

app.get('/api/bootstrap', async (_req, res, next) => {
  try {
    const [products, settings] = await Promise.all([
      pool.query('SELECT data FROM meow_products ORDER BY updated_at DESC, id'),
      pool.query('SELECT data FROM meow_settings WHERE id = 1')
    ]);
    res.set('Cache-Control', 'no-store');
    res.json({ products: products.rows.map(row => normalizeProductImages(row.data)), settings: settings.rows[0]?.data || {} });
  } catch (error) { next(error); }
});

app.get('/api/session', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ authenticated: req.session?.isAdmin === true });
});

app.post('/api/auth/login', sameOrigin, adminLimiter, async (req, res, next) => {
  try {
    const { username, password } = req.body || {};
    const expectedUser = process.env.ADMIN_USERNAME;
    const passwordHash = process.env.ADMIN_PASSWORD_HASH;
    if (!expectedUser || !passwordHash) return res.status(503).json({ error: 'ยังไม่ได้ตั้งค่า ADMIN_USERNAME และ ADMIN_PASSWORD_HASH บนเซิร์ฟเวอร์' });
    const validPassword = typeof password === 'string' && await bcrypt.compare(password, passwordHash);
    if (username !== expectedUser || !validPassword) return res.status(401).json({ error: 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง' });
    await new Promise((resolve, reject) => req.session.regenerate(error => error ? reject(error) : resolve()));
    req.session.isAdmin = true;
    req.session.adminUser = expectedUser;
    res.json({ authenticated: true });
  } catch (error) { next(error); }
});

app.post('/api/auth/logout', sameOrigin, (req, res, next) => {
  req.session.destroy(error => {
    if (error) return next(error);
    res.clearCookie('meow.sid', { httpOnly: true, secure: isProduction, sameSite: 'lax' });
    res.json({ authenticated: false });
  });
});

app.put('/api/products', sameOrigin, requireAdmin, async (req, res, next) => {
  const products = req.body?.products;
  if (!Array.isArray(products) || products.length > 1000) return res.status(400).json({ error: 'รูปแบบรายการสินค้าไม่ถูกต้อง' });
  const ids = new Set();
  const codes = new Set();
  for (const p of products) {
    if (!p || typeof p.id !== 'string' || !p.id || ids.has(p.id) || typeof p.name !== 'string' || !p.name.trim() ||
        typeof p.code !== 'string' || !p.code.trim() || !Number.isFinite(Number(p.price)) || Number(p.price) < 0 ||
        !Array.isArray(p.images) || p.images.some(image => typeof image !== 'string' || /^file:/i.test(image.trim()) || /^javascript:/i.test(image.trim())) || !Array.isArray(p.details || [])) {
      return res.status(400).json({ error: 'ข้อมูลสินค้าไม่ถูกต้องหรือมีรหัสซ้ำ' });
    }
    const normalizedCode = p.code.trim().toLowerCase();
    if (codes.has(normalizedCode)) return res.status(400).json({ error: 'รหัสสินค้าซ้ำ: ' + p.code });
    ids.add(p.id);
    codes.add(normalizedCode);
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM meow_products');
    for (const p of products) {
      await client.query('INSERT INTO meow_products (id, data, updated_at) VALUES ($1, $2::jsonb, NOW())', [p.id, JSON.stringify(p)]);
    }
    await client.query('COMMIT');
    res.json({ success: true, count: products.length });
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally { client.release(); }
});

app.put('/api/settings', sameOrigin, requireAdmin, async (req, res, next) => {
  const input = req.body?.settings;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return res.status(400).json({ error: 'รูปแบบการตั้งค่าไม่ถูกต้อง' });
  const allowed = ['shopName', 'shopTagline', 'instagramHandle', 'instagramUrl', 'lineId', 'announcementText', 'currency'];
  const settings = {};
  for (const key of allowed) if (typeof input[key] === 'string') settings[key] = input[key].slice(0, 2000);
  try {
    await pool.query('INSERT INTO meow_settings (id, data, updated_at) VALUES (1, $1::jsonb, NOW()) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()', [JSON.stringify(settings)]);
    res.json({ success: true, settings });
  } catch (error) { next(error); }
});

app.use(express.static(publicDir, { extensions: ['html'] }));
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'API route not found' });
  res.sendFile(path.join(publicDir, 'index.html'), error => error && next(error));
});

app.use((error, _req, res, _next) => {
  console.error(error);
  res.status(500).json({ error: 'เกิดข้อผิดพลาดภายในเซิร์ฟเวอร์' });
});

initializeDatabase().then(() => {
  app.listen(port, () => console.log(`MEOW STUDIO server listening on port ${port}`));
}).catch(error => {
  console.error('Database initialization failed:', error);
  process.exit(1);
});
