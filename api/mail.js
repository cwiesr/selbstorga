// /api/mail – eskalierende Tages-E-Mail mit den wichtigen To-dos (ESM, Postgres via DATABASE_URL wie api/push.js)
//
// POST { date, email, theme, mits:[...], dran:[...] }  -> Tagesliste hochladen (Upsert je Datum; der Client lädt hoch,
//                                                         weil der Sync Ende-zu-Ende-verschlüsselt ist und der Server die To-dos nicht lesen kann)
// GET  ?ack=1&date=YYYY-MM-DD&token=...                 -> als gelesen markieren (Button in der Mail) -> keine weitere Mail heute
// GET  ?cron=1  (+ optional CRON_SECRET)                -> fällige Mail senden (ab 07:00, dann ~alle 30 Min bis bestätigt, bis 20:30, Berliner Zeit)
// GET  ?status=1&date=...                               -> Debug: Zustand der heutigen Zeile
//
// Env: DATABASE_URL (vorhanden). Für den Versand per SMTP (z.B. IONOS):
//   SMTP_HOST (z.B. smtp.ionos.de), SMTP_PORT (587), SMTP_USER (deine Mailadresse), SMTP_PASS (Postfach-Passwort),
//   optional SMTP_SECURE ('true' für Port 465), MAIL_FROM (Absender, Standard = SMTP_USER).
//   Optional: CRON_SECRET, APP_URL.
import pg from 'pg';
import nodemailer from 'nodemailer';
const { Pool } = pg;

let pool;
function getPool() { if (!pool) pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 1 }); return pool; }
let tableReady;
function ensureTables(p) {
  if (!tableReady) tableReady = (async () => {
    await p.query(`CREATE TABLE IF NOT EXISTS mail_today (
      date TEXT PRIMARY KEY, email TEXT NOT NULL, theme TEXT, payload TEXT NOT NULL, token TEXT NOT NULL,
      created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL, last_sent_at BIGINT, send_count INT DEFAULT 0, acked_at BIGINT)`);
  })();
  return tableReady;
}

const SEND_START = 8 * 60;        // ab 08:00 Berlin
const SEND_END   = 20 * 60 + 30;  // bis 20:30 Berlin
const RESEND_MIN = 28;            // frühestens alle 28 Minuten erneut
// Sonntags keine Tages-Mail.

function berlinNow(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', hour12: false,
    weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(d).filter(x => x.type !== 'literal').map(x => [x.type, x.value]));
  return { weekday: p.weekday, day: +p.day, hour: +p.hour % 24, minute: +p.minute, date: `${p.year}-${p.month}-${p.day}` };
}
function body(req) { let b = req.body; if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } } return b || {}; }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function mkToken() { return Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2); }

function buildHtml(row, appUrl) {
  let data = {}; try { data = JSON.parse(row.payload) || {}; } catch {}
  const mits = Array.isArray(data.mits) ? data.mits : [];
  const dran = Array.isArray(data.dran) ? data.dran : [];
  const theme = row.theme || data.theme || '';
  const ackUrl = `${appUrl}/api/mail?ack=1&date=${encodeURIComponent(row.date)}&token=${encodeURIComponent(row.token)}`;
  const li = (arr) => arr.length ? ('<ul style="margin:6px 0 0; padding-left:20px">' + arr.map(t => `<li style="margin:5px 0; font-size:15px">${esc(t)}</li>`).join('') + '</ul>') : '<div style="color:#999; font-size:14px">—</div>';
  const endLbl = `${Math.floor(SEND_END / 60)}:${String(SEND_END % 60).padStart(2, '0')}`;
  return `<div style="font-family:system-ui,Arial,sans-serif; max-width:560px; margin:0 auto; color:#1a1a1a; padding:8px">
    <h2 style="margin:0 0 4px">🎯 Dein Tag</h2>
    ${theme ? `<div style="color:#555; margin-bottom:14px"><b>Thema heute:</b> ${esc(theme)}</div>` : ''}
    <div style="font-weight:700; text-transform:uppercase; letter-spacing:.5px; font-size:12px; color:#6c8cff; margin-top:10px">⭐ Wichtig heute</div>
    ${li(mits)}
    <div style="font-weight:700; text-transform:uppercase; letter-spacing:.5px; font-size:12px; color:#888; margin-top:16px">🗓 Heute dran</div>
    ${li(dran)}
    <div style="margin:24px 0">
      <a href="${ackUrl}" style="display:inline-block; background:#6c8cff; color:#0b1020; text-decoration:none; font-weight:700; padding:14px 24px; border-radius:10px; font-size:16px">✓ Los geht's – gelesen</a>
    </div>
    <div style="color:#888; font-size:12px; line-height:1.5">Tippst du den Button nicht, erinnert dich diese Mail alle ~30 Minuten erneut (bis ${endLbl} Uhr). Danach ist für heute Ruhe. 🙂</div>
  </div>`;
}

function smtpReady() { return !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS); }
async function sendMail(row) {
  if (!smtpReady()) return 'no_smtp';
  const host = process.env.SMTP_HOST, user = process.env.SMTP_USER, pass = process.env.SMTP_PASS;
  const port = +(process.env.SMTP_PORT || 587);
  const secure = String(process.env.SMTP_SECURE || '').toLowerCase() === 'true' || port === 465;
  const from = process.env.MAIL_FROM || user;
  const appUrl = (process.env.APP_URL || 'https://selbstorgachris.vercel.app').replace(/\/$/, '');
  let data = {}; try { data = JSON.parse(row.payload); } catch {}
  const n = (Array.isArray(data.mits) ? data.mits.length : 0) + (Array.isArray(data.dran) ? data.dran.length : 0);
  const subject = `🎯 Dein Tag – ${n} To-do${n === 1 ? '' : 's'}`;
  try {
    const transporter = nodemailer.createTransport({ host, port, secure, auth: { user, pass } });
    await transporter.sendMail({ from, to: row.email, subject, html: buildHtml(row, appUrl) });
    return 'ok';
  } catch (e) { return 'err:' + String((e && e.message) || e).slice(0, 180); }
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'content-type,x-cron-secret,authorization');
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  if (!process.env.DATABASE_URL) { res.status(500).json({ error: 'DATABASE_URL ist nicht gesetzt' }); return; }
  const q = req.query || {};
  const p = getPool();
  try {
    await ensureTables(p);

    // "Los geht's" aus der Mail -> heute keine weitere Erinnerung
    if (q.ack) {
      const d = String(q.date || ''), tok = String(q.token || '');
      const r = await p.query('SELECT token, acked_at FROM mail_today WHERE date=$1', [d]);
      const ok = r.rows.length && r.rows[0].token === tok;
      if (ok && !r.rows[0].acked_at) await p.query('UPDATE mail_today SET acked_at=$1 WHERE date=$2', [Date.now(), d]);
      const appUrl = (process.env.APP_URL || 'https://selbstorgachris.vercel.app');
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.status(ok ? 200 : 400).send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><div style="font-family:system-ui,Arial,sans-serif; text-align:center; margin-top:16vh; color:#1a1a1a">
        <div style="font-size:48px">${ok ? '✅' : '⚠️'}</div>
        <h2 style="margin:10px 0">${ok ? "Los geht's – schönen Tag!" : 'Link ungültig oder abgelaufen'}</h2>
        <p style="color:#666">${ok ? 'Für heute kommt keine weitere Erinnerung.' : ''}</p>
        <a href="${appUrl}" style="color:#6c8cff; font-weight:600">Zur App →</a></div>`);
      return;
    }

    // Tagesliste vom Client hochladen
    // Testmail: sofort senden (ohne Zeitfenster/Sonntag/Abstand), aus den mitgeschickten Daten
    if (q.test && req.method === 'POST') {
      const b = body(req);
      if (!b.email) { res.status(400).json({ error: 'email fehlt' }); return; }
      if (!smtpReady()) { res.status(200).json({ result: 'no_smtp' }); return; }
      const payload = JSON.stringify({
        mits: (b.mits || []).slice(0, 20).map(x => String(x).slice(0, 200)),
        dran: (b.dran || []).slice(0, 40).map(x => String(x).slice(0, 200)),
        theme: String(b.theme || '').slice(0, 200),
      });
      const result = await sendMail({ date: berlinNow().date, email: String(b.email).slice(0, 160), theme: String(b.theme || '').slice(0, 200), payload, token: 'test' });
      res.status(200).json({ result }); return;
    }

    if (req.method === 'POST') {
      const b = body(req);
      const d = String(b.date || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !b.email) { res.status(400).json({ error: 'date/email fehlt' }); return; }
      const payload = JSON.stringify({
        mits: (b.mits || []).slice(0, 20).map(x => String(x).slice(0, 200)),
        dran: (b.dran || []).slice(0, 40).map(x => String(x).slice(0, 200)),
        theme: String(b.theme || '').slice(0, 200),
      });
      const now = Date.now();
      // Upsert: Token/last_sent_at/acked_at des Tages bleiben erhalten (nur Inhalt wird aktualisiert)
      await p.query(`INSERT INTO mail_today (date,email,theme,payload,token,created_at,updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$6)
        ON CONFLICT (date) DO UPDATE SET email=EXCLUDED.email, theme=EXCLUDED.theme, payload=EXCLUDED.payload, updated_at=EXCLUDED.updated_at`,
        [d, String(b.email).slice(0, 160), String(b.theme || '').slice(0, 200), payload, mkToken(), now]);
      // alte Tage aufräumen
      await p.query('DELETE FROM mail_today WHERE date < $1', [berlinNow(new Date(now - 40 * 86400000)).date]).catch(() => {});
      res.status(200).json({ ok: true }); return;
    }

    if (q.status) {
      const d = String(q.date || berlinNow().date);
      const r = await p.query('SELECT date,email,theme,last_sent_at,send_count,acked_at,updated_at FROM mail_today WHERE date=$1', [d]);
      res.status(200).json({ berlin: berlinNow(), smtp_configured: smtpReady(), row: r.rows[0] || null }); return;
    }

    // Auslöser: fällige Mail senden
    if (q.cron) {
      if (process.env.CRON_SECRET) {
        const s = req.headers['x-cron-secret'] || q.secret || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        if (s !== process.env.CRON_SECRET) { res.status(401).json({ error: 'unauthorized' }); return; }
      }
      const b = berlinNow(); const nowMin = b.hour * 60 + b.minute; const report = { berlin: b, action: 'none' };
      if (b.weekday === 'Sun') { report.action = 'sunday_off'; res.status(200).json(report); return; }
      if (nowMin < SEND_START || nowMin > SEND_END) { report.action = 'outside_window'; res.status(200).json(report); return; }
      const r = await p.query('SELECT * FROM mail_today WHERE date=$1', [b.date]);
      if (!r.rows.length) { report.action = 'no_list_today'; res.status(200).json(report); return; }
      const row = r.rows[0];
      if (row.acked_at) { report.action = 'already_acked'; res.status(200).json(report); return; }
      const now = Date.now();
      if (row.last_sent_at && (now - Number(row.last_sent_at)) < RESEND_MIN * 60000) { report.action = 'too_soon'; report.next_in_min = Math.ceil((RESEND_MIN * 60000 - (now - Number(row.last_sent_at))) / 60000); res.status(200).json(report); return; }
      const result = await sendMail(row);
      if (result === 'ok') await p.query('UPDATE mail_today SET last_sent_at=$1, send_count=COALESCE(send_count,0)+1 WHERE date=$2', [now, b.date]);
      report.action = 'sent'; report.result = result; report.count = (row.send_count || 0) + 1;
      res.status(200).json(report); return;
    }

    res.status(405).json({ error: 'method not allowed' });
  } catch (e) {
    res.status(500).json({ error: String((e && e.message) || e) });
  }
}
