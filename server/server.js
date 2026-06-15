require('dotenv').config();
const express = require('express');
const cors    = require('cors');
const path    = require('path');
const Database = require('better-sqlite3');
const nodemailer = require('nodemailer');

// ── Configuration ─────────────────────────────────────────────────────────────
const PORT         = process.env.PORT || 3001;
const ADMIN_TOKEN  = process.env.ADMIN_TOKEN || 'praxon-admin-secret';
const NOTIFY_EMAIL = process.env.NOTIFY_EMAIL || 'chandarrathala9@gmail.com';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map(s => s.trim()).filter(Boolean);

// ── Database ──────────────────────────────────────────────────────────────────
// On Render, persistent disk is mounted at /data. Locally, use the server dir.
const DB_PATH = process.env.DB_PATH || (
  process.env.RENDER ? '/data/enquiries.db' : path.join(__dirname, 'enquiries.db')
);
const db = new Database(DB_PATH);

db.exec(`
  CREATE TABLE IF NOT EXISTS enquiries (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    name      TEXT    NOT NULL,
    company   TEXT,
    email     TEXT    NOT NULL,
    service   TEXT,
    route     TEXT,
    commodity TEXT,
    message   TEXT,
    ip        TEXT,
    created_at TEXT   NOT NULL DEFAULT (datetime('now'))
  )
`);

const insertEnquiry = db.prepare(
  `INSERT INTO enquiries (name, company, email, service, route, commodity, message, ip)
   VALUES (@name, @company, @email, @service, @route, @commodity, @message, @ip)`
);

const getAllEnquiries = db.prepare(`
  SELECT * FROM enquiries ORDER BY created_at DESC
`);

const getEnquiryCount = db.prepare(`SELECT COUNT(*) AS total FROM enquiries`);

// ── Email transporter ─────────────────────────────────────────────────────────
let transporter = null;

if (process.env.SMTP_USER && process.env.SMTP_PASS) {
  transporter = nodemailer.createTransport({
    host:   process.env.SMTP_HOST   || 'smtp.gmail.com',
    port:   Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === 'true',
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  });
  transporter.verify().catch(() => {
    console.warn('[email] SMTP connection failed — enquiries will be saved to DB only.');
    transporter = null;
  });
}

async function sendNotification(enquiry) {
  if (!transporter) return;
  const subject = `New trade enquiry — ${enquiry.name}${enquiry.company ? ' · ' + enquiry.company : ''}`;
  const text = [
    `Name:      ${enquiry.name}`,
    `Company:   ${enquiry.company || '—'}`,
    `Email:     ${enquiry.email}`,
    `Service:   ${enquiry.service || '—'}`,
    `Route:     ${enquiry.route || '—'}`,
    `Commodity: ${enquiry.commodity || '—'}`,
    '',
    `Message:`,
    enquiry.message || '—',
    '',
    `Received: ${new Date().toISOString()}`,
  ].join('\n');

  await transporter.sendMail({
    from:    `"Praxon Meridian" <${process.env.SMTP_USER}>`,
    to:      NOTIFY_EMAIL,
    replyTo: enquiry.email,
    subject,
    text,
    html: `
      <div style="font-family:sans-serif;max-width:600px;color:#111">
        <h2 style="color:#0a3a2e;border-bottom:2px solid #46f3a8;padding-bottom:8px">New Trade Enquiry</h2>
        <table style="width:100%;border-collapse:collapse">
          ${[
            ['Name',      enquiry.name],
            ['Company',   enquiry.company || '—'],
            ['Email',     `<a href="mailto:${enquiry.email}">${enquiry.email}</a>`],
            ['Service',   enquiry.service || '—'],
            ['Route',     enquiry.route || '—'],
            ['Commodity', enquiry.commodity || '—'],
          ].map(([k, v]) => `
            <tr>
              <td style="padding:8px 12px;background:#f5f5f5;font-weight:600;width:120px">${k}</td>
              <td style="padding:8px 12px;border-bottom:1px solid #eee">${v}</td>
            </tr>
          `).join('')}
        </table>
        ${enquiry.message ? `
          <div style="margin-top:16px">
            <strong>Message:</strong>
            <p style="background:#f9f9f9;padding:12px;border-left:3px solid #46f3a8;margin-top:8px">${enquiry.message.replace(/\n/g, '<br>')}</p>
          </div>
        ` : ''}
        <p style="margin-top:20px;color:#888;font-size:12px">Received via praxon-meridian.vercel.app · ${new Date().toISOString()}</p>
      </div>
    `,
  });
}

// ── Express app ───────────────────────────────────────────────────────────────
const app = express();

// CORS
app.use(cors({
  origin: ALLOWED_ORIGINS.length ? ALLOWED_ORIGINS : true,
  methods: ['GET', 'POST', 'OPTIONS'],
}));

app.use(express.json({ limit: '64kb' }));
app.use(express.urlencoded({ extended: false, limit: '64kb' }));

// Serve the frontend
const FRONTEND = path.join(__dirname, '..', 'index.html');
app.get('/', (_req, res) => res.sendFile(FRONTEND));

// ── POST /api/contact ─────────────────────────────────────────────────────────
app.post('/api/contact', (req, res) => {
  const { name, company, email, service, route, commodity, message, _gotcha } = req.body || {};

  // Honeypot
  if (_gotcha) return res.status(400).json({ error: 'Invalid submission.' });

  // Validate
  if (!name || typeof name !== 'string' || name.trim().length < 2) {
    return res.status(422).json({ error: 'Please provide your full name.' });
  }
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
    return res.status(422).json({ error: 'Please provide a valid email address.' });
  }

  // Sanitise
  const enquiry = {
    name:      name.trim().slice(0, 200),
    company:   (company  || '').trim().slice(0, 200),
    email:     email.trim().toLowerCase().slice(0, 320),
    service:   (service  || '').trim().slice(0, 100),
    route:     (route    || '').trim().slice(0, 300),
    commodity: (commodity|| '').trim().slice(0, 300),
    message:   (message  || '').trim().slice(0, 4000),
    ip:        req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress || '',
  };

  // Save to database
  const result = insertEnquiry.run({
    name:      enquiry.name,
    company:   enquiry.company,
    email:     enquiry.email,
    service:   enquiry.service,
    route:     enquiry.route,
    commodity: enquiry.commodity,
    message:   enquiry.message,
    ip:        enquiry.ip,
  });

  // Fire-and-forget email notification
  sendNotification(enquiry).catch(err => {
    console.error('[email] notification failed:', err.message);
  });

  const id = result.lastInsertRowid;
  console.log(`[contact] #${id} — ${enquiry.name} <${enquiry.email}>`);
  return res.status(200).json({ ok: true, id });
});

// ── GET /api/admin/enquiries — protected by ADMIN_TOKEN ──────────────────────
app.get('/api/admin/enquiries', (req, res) => {
  const token = req.headers['x-admin-token'] || req.query.token;
  if (token !== ADMIN_TOKEN) {
    return res.status(403).json({ error: 'Forbidden.' });
  }
  const rows  = getAllEnquiries.all() || [];
  const count = getEnquiryCount.get() || { total: 0 };
  return res.json({ total: count.total, enquiries: rows });
});

// ── GET /api/admin/dashboard — simple HTML dashboard ─────────────────────────
app.get('/api/admin/dashboard', (req, res) => {
  const token = req.headers['x-admin-token'] || req.query.token;
  if (token !== ADMIN_TOKEN) {
    return res.status(403).send('<h1>403 Forbidden</h1>');
  }
  const rows  = getAllEnquiries.all() || [];
  const count = getEnquiryCount.get() || { total: 0 };

  const rows_html = rows.map(r => `
    <tr>
      <td>${r.id}</td>
      <td>${esc(r.name)}</td>
      <td>${esc(r.company || '—')}</td>
      <td><a href="mailto:${esc(r.email)}">${esc(r.email)}</a></td>
      <td>${esc(r.service || '—')}</td>
      <td>${esc(r.route || '—')}</td>
      <td>${esc(r.commodity || '—')}</td>
      <td style="max-width:300px;white-space:pre-wrap">${esc(r.message || '—')}</td>
      <td style="white-space:nowrap">${r.created_at}</td>
    </tr>
  `).join('');

  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Praxon Meridian — Enquiries</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 0; background: #050707; color: #f2efe8; }
    header { background: #0e1311; padding: 20px 32px; border-bottom: 1px solid rgba(255,255,255,0.08); display:flex; justify-content:space-between; align-items:center; }
    h1 { font-size: 1.4rem; color: #46f3a8; }
    .badge { background: #46f3a8; color: #050707; font-weight: 700; border-radius: 999px; padding: 4px 14px; font-size:0.9rem; }
    .wrap { padding: 24px 32px; overflow-x: auto; }
    table { border-collapse: collapse; width: 100%; font-size: 0.88rem; }
    th { text-align:left; font-size:0.7rem; text-transform:uppercase; letter-spacing:0.1em; color:#4a524e; padding: 10px 12px; border-bottom: 1px solid rgba(255,255,255,0.08); }
    td { padding: 12px 12px; border-bottom: 1px solid rgba(255,255,255,0.06); vertical-align:top; color:#8b928e; }
    td:nth-child(2), td:nth-child(4) { color:#f2efe8; }
    tr:hover td { background: rgba(255,255,255,0.02); }
    a { color: #46f3a8; }
    .empty { text-align:center; padding: 60px; color:#4a524e; }
  </style>
</head>
<body>
<header>
  <h1>Praxon Meridian · Enquiries</h1>
  <span class="badge">${count.total} total</span>
</header>
<div class="wrap">
  ${rows.length === 0 ? '<p class="empty">No enquiries yet.</p>' : `
  <table>
    <thead><tr><th>#</th><th>Name</th><th>Company</th><th>Email</th><th>Service</th><th>Route</th><th>Commodity</th><th>Message</th><th>Received</th></tr></thead>
    <tbody>${rows_html}</tbody>
  </table>`}
</div>
</body>
</html>`);
});

// ── Health check ──────────────────────────────────────────────────────────────
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, enquiries: (getEnquiryCount.get() || { total: 0 }).total, ts: new Date().toISOString() });
});

// ── Start ─────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n  Praxon Meridian server running`);
  console.log(`  Frontend : http://localhost:${PORT}`);
  console.log(`  API      : http://localhost:${PORT}/api/contact`);
  console.log(`  Admin    : http://localhost:${PORT}/api/admin/dashboard?token=${ADMIN_TOKEN}`);
  console.log(`  DB       : ${DB_PATH}\n`);
});

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
