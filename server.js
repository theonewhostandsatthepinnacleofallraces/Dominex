'use strict';
// DOMINEX server: Express + PostgreSQL (JSON documents kept in memory, written through to the database)
const express = require('express'), { Pool } = require('pg'), bcrypt = require('bcryptjs'), jwt = require('jsonwebtoken'),
  crypto = require('crypto'), path = require('path'), rateLimit = require('express-rate-limit'), compression = require('compression');
let webpush = null; try { webpush = require('web-push'); } catch (e) {}
let nodemailer = null; try { nodemailer = require('nodemailer'); } catch (e) {}

const ENV = process.env, PORT = ENV.PORT || 3000;
if (!ENV.DATABASE_URL) { console.error('DATABASE_URL is missing'); process.exit(1); }
const pool = new Pool({ connectionString: ENV.DATABASE_URL, ssl: ENV.PGSSL === '1' ? { rejectUnauthorized: false } : undefined, max: 8 });

// ---------- tiny document store ----------
const COLL = ['users', 'props', 'apps', 'visits', 'tx', 'issues', 'notes', 'cases', 'leads', 'rev', 'subs', 'conc', 'bcast'];
const DB = {}; COLL.forEach(c => DB[c] = new Map());
let KV = {};
let REV = 1;
const put = (c, d) => { REV++; DB[c].set(d.id, d); pool.query('INSERT INTO docs(coll,id,data) VALUES($1,$2,$3) ON CONFLICT(coll,id) DO UPDATE SET data=$3', [c, d.id, d]).catch(e => console.error('persist', c, e.message)); };
const rm = (c, id) => { REV++; DB[c].delete(id); pool.query('DELETE FROM docs WHERE coll=$1 AND id=$2', [c, id]).catch(() => {}); };
const kvSet = (k, v) => { REV++; KV[k] = v; return pool.query('INSERT INTO kv(k,v) VALUES($1,$2) ON CONFLICT(k) DO UPDATE SET v=$2', [k, JSON.stringify(v)]); };
const all = c => [...DB[c].values()];
const uid = () => crypto.randomBytes(6).toString('hex'), now = () => Date.now();
const E = (c, m) => Object.assign(new Error(m), { c });
const str = (x, n = 200) => String(x == null ? '' : x).trim().slice(0, n);
const num = x => Number(x) || 0;
const live = p => p.status === 'approved' && p.avail !== false;
const isAdm = u => !!u && u.role === 'admin';
const normNic = s => String(s || '').replace(/[\s-]/g, '').toUpperCase();
const addMonths = (d, m) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCMonth(x.getUTCMonth() + m); return x.toISOString().slice(0, 10); };

// ---------- email ----------
async function sendMail(to, subject, text) {
  const from = ENV.MAIL_FROM || ENV.ADMIN_EMAIL || 'no-reply@dominex.app', name = 'DOMINEX';
  try {
    if (ENV.BREVO_API_KEY) {
      const r = await fetch('https://api.brevo.com/v3/smtp/email', { method: 'POST', headers: { 'api-key': String(ENV.BREVO_API_KEY).replace(/\s+/g, ''), 'content-type': 'application/json' }, body: JSON.stringify({ sender: { name, email: from }, to: [{ email: to }], subject, textContent: text }) });
      if (!r.ok) throw new Error('brevo ' + r.status + ' ' + (await r.text()).slice(0, 200)); return true;
    }
    if (ENV.RESEND_API_KEY) {
      const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + ENV.RESEND_API_KEY, 'content-type': 'application/json' }, body: JSON.stringify({ from: name + ' <' + from + '>', to: [to], subject, text }) });
      if (!r.ok) throw new Error('resend ' + r.status + ' ' + (await r.text()).slice(0, 200)); return true;
    }
    if (ENV.SMTP_HOST && nodemailer) {
      await nodemailer.createTransport({ host: ENV.SMTP_HOST, port: +ENV.SMTP_PORT || 587, secure: ENV.SMTP_PORT === '465', auth: { user: ENV.SMTP_USER, pass: ENV.SMTP_PASS } }).sendMail({ from: name + ' <' + from + '>', to, subject, text });
      return true;
    }
  } catch (e) { console.error('mail error:', e.message); return false; }
  console.log('[MAIL not configured] to ' + to + ': ' + text); return false;
}

// ---------- images ----------
async function storeImg(data, owner, kind, ref) {
  if (!data) return '';
  const m = /^data:((?:image\/(?:jpeg|png|webp))|(?:video\/(?:mp4|webm|quicktime)));base64,([A-Za-z0-9+/=]+)$/.exec(String(data));
  if (!m) throw E(400, 'Invalid image');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > (m[1].startsWith('video') ? 6e6 : 2e6)) throw E(413, 'File too large');
  const id = crypto.randomBytes(10).toString('hex');
  await pool.query('INSERT INTO images(id,owner,kind,ref,mime,data) VALUES($1,$2,$3,$4,$5,$6)', [id, owner, kind, ref || '', m[1], buf]);
  return '/img/' + id;
}

// ---------- plan helpers ----------
function genPlan(L, N) { const lv = []; for (let l = 0; l < L; l++) { const us = []; for (let n = 0; n < N; n++) us.push({ id: uid(), label: (l === 0 ? 'G' : 'L' + l) + String.fromCharCode(65 + n % 26), t: null }); lv.push({ name: l === 0 ? 'Ground floor' : 'Level ' + l, units: us }); } return lv; }
function assignUnit(p, tid) { if (!p.levels || !p.levels.length) p.levels = genPlan(1, 1); for (const l of p.levels) for (const u of l.units) if (!u.t || !p.tenants.some(t => t.id === u.t)) { u.t = tid; return; } const l = p.levels[p.levels.length - 1]; l.units.push({ id: uid(), label: 'X' + l.units.length, t: tid }); }
function resizePlan(p, L, N) { const ids = (p.levels || []).flatMap(l => l.units.map(u => u.t)).filter(t => t && p.tenants.some(x => x.id === t)); const nl = genPlan(Math.max(1, Math.min(8, L)), Math.max(1, Math.min(12, N))); let k = 0; for (const l of nl) for (const u of l.units) if (k < ids.length) u.t = ids[k++]; p.levels = nl; ids.slice(k).forEach(t => assignUnit(p, t)); }

// ---------- rating and levels (computed by the platform) ----------
function rating(u) {
  const tx = all('tx').filter(t => t.type === 'rent' && t.u === u.id && t.s === 'done'), paid = tx.length, late = tx.filter(t => t.late).length;
  const bad = all('issues').filter(i => i.against === u.id && i.upheld).length + all('apps').filter(a => a.uid === u.id && a.status === 'expired').length;
  const P = paid ? 1 - late / paid : .8, C = Math.max(0, 1 - .34 * bad), I = u.kyc === 'verified' ? 1 : .5;
  const auto = Math.max(1, Math.round(5 * (.55 * P + .3 * C + .15 * I) * 10) / 10), L = (u.lr || []), la = L.length ? L.reduce((x, r) => x + r.s, 0) / L.length : 0;
  if (L.length) return { score: Math.max(1, Math.round((paid >= 3 ? (la + auto) / 2 : la) * 10) / 10), paid, late, bad, prov: false, lr: L.length };
  return { score: auto, paid, late, bad, prov: paid < 3, lr: 0 };
}
function levelL(u) {
  const mine = new Set(all('props').filter(p => p.owner === u.id).map(p => p.id)), signed = all('apps').filter(a => (a.status === 'signed' || a.status === 'expired') && mine.has(a.pid)).length;
  return signed >= 3 ? 'Prime' : signed >= 1 ? 'Trusted' : u.kyc === 'verified' ? 'Verified' : 'Starter';
}

// ---------- notifications and push ----------
async function initPush() {
  if (!webpush) return;
  if (!KV.vapid) await kvSet('vapid', webpush.generateVAPIDKeys());
  KV.vapid.pub = KV.vapid.publicKey; webpush.setVapidDetails('mailto:' + (ENV.ADMIN_EMAIL || 'admin@example.com'), KV.vapid.publicKey, KV.vapid.privateKey);
}
let FR = { exact: {}, pat: [] };
try { const j = JSON.parse(require('fs').readFileSync(path.join(__dirname, 'i18n-fr.json'), 'utf8')); FR = { exact: j.exact || {}, pat: (j.pat || []).map(([a, b]) => [new RegExp(a), b]) }; } catch (e) { console.error('i18n', e.message); }
function frText(x) { const k = String(x).trim(); if (FR.exact[k]) return FR.exact[k]; for (const [re, to] of FR.pat) if (re.test(k)) return k.replace(re, to); return x; }
async function pushTo(to, text, page) {
  if (!webpush || !KV.vapid) return 0; let n = 0;
  const u = DB.users.get(to), pg = page || (u && u.role === 'admin' ? 'inbox' : 'issues'), unread = all('notes').filter(x => x.to === to && !x.read).length;
  for (const s of all('subs').filter(s => s.uid === to)) {
    try { await webpush.sendNotification(s.sub, JSON.stringify({ title: 'DOMINEX', body: String(u && u.pref && u.pref.lang === 'fr' ? frText(text) : text).slice(0, 180), url: '/?go=' + pg, unread }), { TTL: 86400, urgency: 'high' }); n++; }
    catch (e) { if (e.statusCode === 404 || e.statusCode === 410) rm('subs', s.id); }
  }
  return n;
}
function notify(to, x, page) { if (!to) return; put('notes', { id: uid(), to, x, d: now(), read: 0 }); pushTo(to, x, page).catch(() => {}); }
function notifyAdmins(x) { all('users').filter(u => u.role === 'admin').forEach(u => notify(u.id, x)); }

// ---------- revenue ledger ("recette") ----------
function charge(owner, amt, type, pid, ref, note) {
  amt = Math.round(amt); if (!owner || amt <= 0) return;
  const r = { id: uid(), d: now(), type, amt, from: owner.id, pid, ref, note: note || '', status: 'due' };
  if ((owner.bal || 0) >= amt) { owner.bal -= amt; r.status = 'received'; r.paid = now(); }
  put('rev', r); put('users', owner);
}
function settleDues(owner) {
  all('rev').filter(r => r.from === owner.id && r.status === 'due').sort((a, b) => a.d - b.d).forEach(r => { if ((owner.bal || 0) >= r.amt) { owner.bal -= r.amt; r.status = 'received'; r.paid = now(); put('rev', r); } });
  put('users', owner);
}

// ---------- state shown to each user ----------
function userView(v, x) {
  const o = { id: x.id, name: x.name, role: x.role, kyc: x.kyc, status: x.status, pfp: x.pfp || '', pref: { plan: (x.pref || {}).plan }, rt: rating(x), ll: x.role === 'landlord' ? levelL(x) : '' };
  if (!v) return o;
  const self = v.id === x.id, adm = isAdm(v);
  const rel = v.role === 'landlord' && (all('apps').some(a => a.uid === x.id && all('props').some(p => p.id === a.pid && p.owner === v.id)) || all('props').some(p => p.owner === v.id && p.tenants.some(t => t.u === x.id)));
  const relT = v.role === 'tenant' && x.role === 'landlord' && (all('props').some(p => p.owner === x.id && (p.tenants.some(t => t.u === v.id) || all('apps').some(a => a.pid === p.id && a.uid === v.id))));
  if (self || adm) Object.assign(o, { email: x.email, phone: x.phone, nic: x.nic || '', idimg: x.idimg || '', selfie: x.selfie || '', bal: x.bal || 0, pref: x.pref || {} });
  else if (rel) Object.assign(o, { email: x.email, phone: x.phone, nic: x.nic ? '*'.repeat(Math.max(0, x.nic.length - 4)) + x.nic.slice(-4) : '', selfie: x.selfie || '' });
  else if (relT || x.role === 'landlord') Object.assign(o, { email: x.email, phone: x.phone });
  return o;
}
function propView(p, v) {
  const o = { ...p };
  if (!(isAdm(v) || (v && p.owner === v.id))) {
    delete o.legal; delete o.listed;
    o.tenants = p.tenants.map(t => v ? { id: t.id, u: t.u, name: t.name, since: t.since, selfie: t.selfie, phone: t.u === v.id ? t.phone : '', rent: t.u === v.id ? t.rent : undefined, sat: t.u === v.id ? t.sat : undefined } : { id: t.id });
  }
  return o;
}
// rent schedule of an active tenancy: months paid (prepaid at move-in + monthly payments) and the next due date
function rentInfo(a) {
  const c = a.contract, p = DB.props.get(a.pid); if (!c || a.status !== 'signed' || !p || !c.start) return null;
  const pre = c.movein && c.movein.paid ? c.movein.months : 0;
  const n = pre + all('tx').filter(t => t.type === 'rent' && t.pid === a.pid && t.u === a.uid && t.s === 'done').length;
  const today = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z').getTime(), full = n >= c.months;
  const next = full ? null : addMonths(c.start, n), days = next ? Math.round((new Date(next + 'T00:00:00Z').getTime() - today) / 864e5) : null;
  return { id: a.id, pid: a.pid, uid: a.uid, rent: p.rent, paid: n, months: c.months, next, days, start: c.start, end: c.end || null, prepaid: pre };
}
function view(v) {
  const adm = isAdm(v), st = KV.settings;
  const S = { cur: v ? v.id : null, settings: adm ? st : (v && v.role === 'landlord') ? { comm: st.comm, mgmt: st.mgmt, ad: st.ad, legal: st.legal, reg: st.reg, cau: st.cau } : { reg: st.reg, cau: st.cau }, users: [], props: [], apps: [], visits: [], tx: [], issues: [], notes: [], cases: [], leads: [], rev: [], msgs: [], vapid: (KV.vapid && KV.vapid.pub) || '', pay: { momo: ENV.MOMO_NUMBER || '', orange: ENV.ORANGE_NUMBER || '', banks: bankList() } };
  const myIds = new Set(v ? all('props').filter(p => p.owner === v.id).map(p => p.id) : []);
  const apps = all('apps').filter(a => adm || (v && (a.uid === v.id || myIds.has(a.pid))));
  const appProps = new Set(apps.map(a => a.pid));
  const props = all('props').filter(p => adm || live(p) || (v && (p.owner === v.id || p.tenants.some(t => t.u === v.id))) || appProps.has(p.id));
  S.props = props.map(p => propView(p, v)); S.apps = apps; S.rents = apps.map(rentInfo).filter(Boolean); S.bcast = adm ? all('bcast') : []; S.conc = all('conc').filter(c => adm || (v && c.owner === v.id));
  const ids = new Set(); if (v) ids.add(v.id);
  props.forEach(p => { ids.add(p.owner); if (v) p.tenants.forEach(t => t.u && ids.add(t.u)); });
  apps.forEach(a => ids.add(a.uid));
  if (v) {
    S.visits = all('visits').filter(x => adm || x.tid === v.id || myIds.has(x.pid));
    S.tx = all('tx').filter(t => adm || t.u === v.id || t.to === v.id);
    S.issues = all('issues').filter(i => adm || i.by === v.id || (i.against === v.id && i.status !== 'sent'));
    S.notes = all('notes').filter(n => n.to === v.id);
    S.cases = all('cases').filter(c => adm || c.by === v.id || (v.role === 'landlord' && myIds.has(c.pid)));
    S.tx.forEach(t => { ids.add(t.u); if (t.to) ids.add(t.to); }); S.issues.forEach(i => { ids.add(i.by); if (i.against) ids.add(i.against); }); S.cases.forEach(c => ids.add(c.by));
    S.visits.forEach(x => x.tid && ids.add(x.tid));
    if (adm) { S.leads = all('leads'); S.rev = all('rev'); all('users').forEach(u => ids.add(u.id)); }
    if (!adm) { S.tx = S.tx.map(t => t.u === v.id ? t : { ...t, proof: undefined }); S.cases = S.cases.map(c => { const o = { ...c }; return o; }); }
  }
  S.users = [...ids].map(id => DB.users.get(id)).filter(Boolean).map(x => userView(v, x));
  if (!adm) S.cases = S.cases.map(c => { const { insured, ...r } = c; return r; });
  return S;
}

// ---------- operations ----------
const OPS = {};
const need = u => { if (!u) throw E(401, 'Please log in'); return u; };
const needAdm = u => { if (!isAdm(need(u))) throw E(403, 'Admins only'); return u; };
const needVer = u => { need(u); if (!isAdm(u) && u.kyc !== 'verified') throw E(403, 'Verify your identity first'); return u; };
const getProp = (id, u, ownerOnly = true) => { const p = DB.props.get(id); if (!p) throw E(404, 'Property not found'); if (ownerOnly && !(isAdm(u) || p.owner === u.id)) throw E(403, 'Not allowed'); return p; };
const getApp = id => { const a = DB.apps.get(id); if (!a) throw E(404, 'Application not found'); return a; };

OPS.pfp = async (u, b) => { u.pfp = await storeImg(b.data, u.id, 'pub'); put('users', u); return {}; };
OPS.pref = (u, b) => { if (!['mail', 'remind', 'plan', 'dir'].includes(b.k)) throw E(400, 'Bad key'); u.pref = u.pref || {}; u.pref[b.k] = !!b.v; put('users', u); return {}; };
OPS.setLang = (u, b) => { need(u); u.pref = u.pref || {}; u.pref.lang = b.lang === 'fr' ? 'fr' : 'en'; put('users', u); return {}; };
OPS.kyc = async (u, b) => {
  if (u.role === 'admin') throw E(400, 'Not needed'); if (u.kyc === 'verified') throw E(400, 'Already verified');
  const n = normNic(b.nic); if (!/^[A-Z0-9]{6,20}$/.test(n)) throw E(400, 'Enter a valid ID card number');
  if (all('users').some(x => x.nic === n && x.id !== u.id)) throw E(409, 'This ID card number is already registered');
  if (!b.idimg || !b.selfie) throw E(400, 'ID card photo and selfie are required');
  let st = 'pending', dist = null;
  if (Array.isArray(b.idd) && b.idd.length === 128 && Array.isArray(b.sd) && b.sd.length === 128) {
    dist = Math.sqrt(b.idd.reduce((s, v, i) => s + (v - b.sd[i]) ** 2, 0));
    if (dist > 0.6) throw E(422, 'The face does not match the ID card photo. Retake both photos in good light');
    if (dist < 0.5) st = 'verified';
  }
  u.nic = n; u.idimg = await storeImg(b.idimg, u.id, 'kyc'); u.selfie = await storeImg(b.selfie, u.id, 'kyc'); u.kyc = st; u.faceDist = dist;
  if (!u.pfp) u.pfp = await storeImg(b.selfie, u.id, 'pub');
  put('users', u); notifyAdmins('Identity submitted by ' + u.name + ' (' + st + ')'); return { status: st };
};
OPS.kycDecide = (u, b) => { needAdm(u); const x = DB.users.get(b.id); if (!x) throw E(404, 'No user'); x.kyc = b.approve ? 'verified' : 'rejected'; put('users', x); notify(x.id, 'Your identity was ' + (b.approve ? 'verified' : 'rejected. Please submit it again.')); return {}; };

const AMEN = ['wifi', 'borehole', 'prepaid', 'water', 'generator', 'parking', 'security', 'fence', 'ac', 'furnished', 'kitchen', 'tiles', 'heater', 'balcony'];
function propFields(b, p) {
  const t = str(b.title, 90), c = str(b.city, 60); if (!t || !c || !(num(b.rent) > 0)) throw E(400, 'Name, city and rent are required');
  const type = ['Room', 'Studio', 'Apartment', 'House'].includes(b.type) ? b.type : 'Room';
  Object.assign(p, { title: t, city: c, quarter: str(b.quarter, 60), type, addr: str(b.addr, 120), rent: Math.round(num(b.rent)), rooms: Math.max(1, Math.min(20, Math.round(num(b.rooms)) || 1)), desc: str(b.desc, 1000), amen: Array.isArray(b.amen) ? [...new Set(b.amen.filter(k => AMEN.includes(k)))] : (p.amen || []), minMonths: Math.max(1, Math.min(24, Math.round(num(b.minMonths)) || 6)) });
}
function approveConc(p) {
  const c = p.cid && DB.conc.get(p.cid); if (!c || c.status === 'approved') return;
  c.status = 'approved'; put('conc', c);
  for (const q of all('props')) if (q.cid === c.id && q.id !== p.id && q.status === 'pending') { q.status = 'approved'; approve(q); put('props', q); notify(q.owner, 'Your property "' + q.title + '" is approved'); }
}
OPS.propAdd = async (u, b) => {
  needVer(u); if (u.role !== 'landlord' && !isAdm(u)) throw E(403, 'Only landlords add properties');
  const owner = isAdm(u) ? DB.users.get(b.owner) : u; if (!owner || owner.role !== 'landlord') throw E(400, 'Choose the owner (a landlord)');
  const ph = Array.isArray(b.photos) ? b.photos.slice(0, 4) : []; if (!ph.length) throw E(400, 'At least one photo is required');
  let c = null, newC = false;
  if (b.cid) { c = DB.conc.get(b.cid); if (!c || c.owner !== owner.id) throw E(400, 'Choose one of your concessions'); }
  else { const cn = str(b.cname, 90), cc = str(b.city, 60); if (!cn || !cc) throw E(400, 'Concession name and city are required'); c = { id: uid(), owner: owner.id, name: cn, city: cc, quarter: str(b.quarter, 60), addr: str(b.addr, 120), status: 'pending', created: now() }; newC = true; }
  const type = ['Room', 'Studio', 'Apartment', 'House'].includes(b.type) ? b.type : 'Room', unit = str(b.unit, 60);
  const p = { id: uid(), owner: owner.id, cid: c.id, photos: [], video: '', likes: [], saved: [], tenants: [], levels: genPlan(Math.max(1, Math.min(8, num(b.levels) || 1)), Math.max(1, Math.min(12, num(b.units) || 1))), avail: true, feat: false, legal: { on: false }, created: now() };
  propFields({ ...b, type, title: c.name + ' | ' + (unit || type), city: c.city, quarter: c.quarter, addr: c.addr }, p);
  for (const d of ph) p.photos.push(await storeImg(d, owner.id, 'pub'));
  if (b.video) p.video = await storeImg(b.video, owner.id, 'pub');
  if (isAdm(u) || KV.settings.auto) c.status = 'approved';
  p.status = c.status === 'approved' ? 'approved' : 'pending';
  if (newC || c.status === 'approved') put('conc', c);
  if (p.status === 'approved') { p.listed = true; charge(owner, KV.settings.ad, 'listing', p.id, p.id, p.title); }
  put('props', p); if (p.status === 'pending') notifyAdmins('New concession to validate: ' + c.name); return { id: p.id };
};
OPS.propEdit = async (u, b) => {
  const p = getProp(b.id, u); propFields(b, p);
  if (Array.isArray(b.photosAdd)) for (const d of b.photosAdd.slice(0, 4)) if (p.photos.length < 6) p.photos.push(await storeImg(d, p.owner, 'pub'));
  resizePlan(p, num(b.levels) || 1, num(b.units) || 1); put('props', p); return {};
};
OPS.propDel = (u, b) => { const p = getProp(b.id, u); if (p.tenants.length && !isAdm(u)) throw E(400, 'Remove the tenants first'); all('apps').filter(a => a.pid === p.id).forEach(a => rm('apps', a.id)); rm('props', p.id); return {}; };
OPS.propAvail = (u, b) => { const p = getProp(b.id, u); p.avail = p.avail === false; put('props', p); return {}; };
function approve(p) { if (!p.listed) { p.listed = true; charge(DB.users.get(p.owner), KV.settings.ad, 'listing', p.id, p.id, p.title); } }
OPS.propPub = (u, b) => { needAdm(u); const p = getProp(b.id, u); p.status = p.status === 'approved' ? 'hidden' : 'approved'; if (p.status === 'approved') { approve(p); approveConc(p); } put('props', p); return {}; };
OPS.propFeat = (u, b) => { needAdm(u); const p = getProp(b.id, u); p.feat = !p.feat; put('props', p); return {}; };
OPS.propSet = (u, b) => { needAdm(u); const p = getProp(b.id, u); if (!['approved', 'rejected', 'hidden', 'pending'].includes(b.s)) throw E(400, 'Bad status'); p.status = b.s; if (b.s === 'approved') { approve(p); approveConc(p); } put('props', p); notify(p.owner, 'Your property "' + p.title + '" is ' + b.s); return {}; };
OPS.tenantAdd = async (u, b) => {
  const p = getProp(b.pid, u); const name = str(b.name, 80), phone = str(b.phone, 30); if (!name || !phone || !b.since || !b.selfie) throw E(400, 'Name, phone, date and selfie are required');
  const t = { id: uid(), name, phone, since: str(b.since, 10), rent: Math.round(num(b.rent)) || p.rent, selfie: await storeImg(b.selfie, u.id, 'auth') };
  p.tenants.push(t); assignUnit(p, t.id); put('props', p); return {};
};
OPS.tenantDel = (u, b) => { const p = getProp(b.pid, u); const t = p.tenants.find(x => x.id === b.tid); p.tenants = p.tenants.filter(x => x.id !== b.tid); if (t && t.appId) { const a = DB.apps.get(t.appId); if (a && a.status === 'signed') { a.status = 'ended'; put('apps', a); if (t.u) notify(t.u, 'Your tenancy at ' + p.title + ' was ended by the landlord.'); } } put('props', p); return {}; };
OPS.unitMove = (u, b) => {
  const p = getProp(b.pid, u); let old = null, tg = null;
  (p.levels || []).forEach(l => l.units.forEach(x => { if (x.t === b.tid) old = x; if (x.id === b.unit) tg = x; }));
  if (!tg) throw E(400, 'Unit not found'); const prev = tg.t; tg.t = b.tid; if (old && old !== tg) old.t = prev || null; put('props', p); return {};
};
OPS.like = (u, b) => { need(u); if (!['likes', 'saved'].includes(b.k)) throw E(400, 'Bad key'); const p = getProp(b.pid, u, false); p[b.k] = p[b.k] || []; const i = p[b.k].indexOf(u.id); i < 0 ? p[b.k].push(u.id) : p[b.k].splice(i, 1); put('props', p); return {}; };
OPS.visit = (u, b) => {
  needVer(u); const p = getProp(b.pid, u, false); if (!b.d || !b.t) throw E(400, 'Choose a date and time');
  put('visits', { id: uid(), pid: p.id, tid: u.id, d: str(b.d, 10), t: str(b.t, 5), s: 'requested' }); notify(p.owner, 'Visit requested for ' + b.d + ' at ' + b.t + ' (' + p.title + ')'); return {};
};
OPS.visitSet = (u, b) => { const v = DB.visits.get(b.id); if (!v) throw E(404, 'Not found'); const p = getProp(v.pid, u); if (!['confirmed', 'declined'].includes(b.s)) throw E(400, 'Bad status'); v.s = b.s; put('visits', v); if (v.tid) notify(v.tid, 'Visit ' + b.s + ' for ' + v.d + ' at ' + v.t + ' (' + p.title + ')'); return {}; };

// ---- rental applications, certificate, meeting, contract, renewal ----
const FORM = ['full', 'sex', 'dob', 'pob', 'nat', 'mar', 'idiss', 'idexp', 'addr', 'city', 'job', 'emp', 'empph', 'inc', 'inc2', 'occ', 'kids', 'pets', 'ecn', 'ecp', 'ecr', 'move', 'lease', 'why', 'prev', 'ref', 'sig'];
OPS.appSend = async (u, b) => {
  needVer(u); if (u.role !== 'tenant') throw E(403, 'Only tenants apply'); const p = getProp(b.pid, u, false); if (!live(p)) throw E(400, 'This home is not available');
  if (all('apps').some(a => a.pid === p.id && a.uid === u.id && !['rejected', 'expired', 'ended'].includes(a.status))) throw E(409, 'You already applied to this home');
  const f = {}; FORM.forEach(k => { f[k] = str((b.form || {})[k], k === 'why' ? 500 : 120); });
  ['inc', 'inc2', 'occ', 'kids', 'lease'].forEach(k => f[k] = Math.round(num(f[k])));
  if (!f.full || !f.dob || !f.pob || !f.addr || !f.job || !(f.inc > 0) || !(f.occ >= 1) || !f.ecn || !f.ecp || !f.move || !f.prev || !f.ref || !f.sig) throw E(400, 'Complete every required field');
  if (f.lease < (p.minMonths || 1)) throw E(400, 'The minimum stay for this home is ' + (p.minMonths || 1) + ' months');
  const n = normNic(b.nic || u.nic); if (!/^[A-Z0-9]{6,20}$/.test(n)) throw E(400, 'Enter your national ID card number');
  if (all('users').some(x => x.nic === n && x.id !== u.id)) throw E(409, 'This ID card number belongs to another account');
  if (u.nic && u.nic !== n) throw E(400, 'The ID number must match your profile');
  if (!u.idimg && !b.idimg) throw E(400, 'Upload your ID card image'); if (!b.selfie) throw E(400, 'Add your selfie');
  const id = uid(); const selfie = await storeImg(b.selfie, u.id, 'app', id);
  if (!u.nic) u.nic = n; if (b.idimg) u.idimg = await storeImg(b.idimg, u.id, 'kyc'); if (!u.pfp) u.pfp = await storeImg(b.selfie, u.id, 'pub'); put('users', u);
  const a = { id, pid: p.id, uid: u.id, d: now(), status: 'submitted', cert: 'CD-' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '-' + crypto.randomBytes(2).toString('hex').toUpperCase(), form: { ...f, selfie }, proved: {}, meet: null, contract: null };
  put('apps', a); notify(p.owner, 'New application ' + a.cert + ' for ' + p.title); return { id };
};
const ownApp = (u, id) => { const a = getApp(id), p = getProp(a.pid, u); return { a, p }; };
OPS.appSched = (u, b) => { const { a, p } = ownApp(u, b.id); if (a.status !== 'submitted') throw E(400, 'Already scheduled'); if (!b.d || !b.t || !str(b.pl)) throw E(400, 'Set date, time and place'); a.meet = { date: str(b.d, 10), time: str(b.t, 5), place: str(b.pl, 120) }; a.status = 'meeting'; put('apps', a); notify(a.uid, 'Physical meeting on ' + a.meet.date + ' at ' + a.meet.time + ', ' + a.meet.place + '. Bring your ID card, the printed application and your proofs.'); return {}; };
OPS.appProve = (u, b) => { const { a } = ownApp(u, b.id); if (a.status !== 'meeting') throw E(400, 'Not in meeting stage'); a.proved[b.i] = !a.proved[b.i]; put('apps', a); return {}; };
OPS.appValid = (u, b) => {
  const { a, p } = ownApp(u, b.id); if (a.status !== 'meeting') throw E(400, 'Not in meeting stage');
  if (!Array.from({ length: 6 }, (_, i) => a.proved[i]).every(Boolean)) throw E(400, 'Every declaration must be proved first');
  const months = Math.round(num(b.months)) || a.form.lease; if (months < (p.minMonths || 1)) throw E(400, 'Minimum is ' + (p.minMonths || 1) + ' months');
  a.status = 'validated'; a.contract = { no: 'CT-' + a.cert.slice(3), d: now(), ls: 0, ts: 0, months, start: a.form.move, end: '', renewals: 0 }; put('apps', a);
  notify(a.uid, 'Your application is validated for ' + months + ' months. Please sign the contract.'); return {};
};
OPS.appReject = (u, b) => { const { a } = ownApp(u, b.id); if (!['submitted', 'meeting'].includes(a.status)) throw E(400, 'Cannot decline now'); a.status = 'rejected'; put('apps', a); notify(a.uid, 'Application ' + a.cert + ' was declined.'); return {}; };
OPS.appSign = (u, b) => {
  const a = getApp(b.id), p = DB.props.get(a.pid), c = a.contract; if (a.status !== 'validated' || !c) throw E(400, 'Nothing to sign');
  if (c.adm) throw E(400, 'Already validated by the admin');
  if (u.id === p.owner) c.ls = now(); else if (u.id === a.uid) c.ts = now(); else throw E(403, 'Not allowed');
  if (c.ls && c.ts) {
    c.signed = now(); notifyAdmins('Contract ' + c.no + ' signed by both parties. Please validate it.');
    notify(a.uid, 'Contract ' + c.no + ' signed by both parties. Waiting for DOMINEX to validate it.'); notify(p.owner, 'Contract ' + c.no + ' signed by both parties. Waiting for DOMINEX to validate it.');
  }
  put('apps', a); return {};
};
// admin validates (or returns) a contract signed by both parties
OPS.contractDecide = (u, b) => {
  needAdm(u); const a = getApp(b.id), p = DB.props.get(a.pid), c = a.contract; if (a.status !== 'validated' || !c || !c.ls || !c.ts || c.adm) throw E(400, 'Nothing to validate');
  if (b.ok) {
    const rent = p.rent, cau = Math.max(0, Math.round(+KV.settings.cau || 2));
    c.adm = now(); c.movein = { rent, months: c.months, rentTotal: rent * c.months, caution: rent * cau, cm: cau, total: rent * (c.months + cau), paid: 0 };
    notify(a.uid, 'Contract ' + c.no + ' is validated. Pay ' + c.movein.total + ' XAF (rent for ' + c.months + ' months ' + c.movein.rentTotal + ' + caution of ' + cau + ' months ' + c.movein.caution + ') from your wallet to start the tenancy.', 'rent');
    notify(p.owner, 'Contract ' + c.no + ' is validated. The tenancy starts when the tenant pays the full rent for the term and the caution.');
  } else {
    c.ls = 0; c.ts = 0; notify(a.uid, 'Contract ' + c.no + ' was returned by DOMINEX. Please sign it again.'); notify(p.owner, 'Contract ' + c.no + ' was returned by DOMINEX. Please sign it again.');
  }
  put('apps', a); return {};
};
// tenant pays first month + caution from the wallet; platform commission is deducted, the rest goes to the landlord wallet
OPS.payMoveIn = (u, b) => {
  needVer(u); const a = getApp(b.id), p = DB.props.get(a.pid), c = a.contract; if (a.uid !== u.id) throw E(403, 'Not allowed');
  if (a.status !== 'validated' || !c || !c.adm || !c.movein || c.movein.paid) throw E(400, 'Nothing to pay');
  const m = c.movein; if ((u.bal || 0) < m.total) throw E(400, 'Balance too low. You need ' + m.total + ' XAF in your wallet. Deposit first.');
  const owner = DB.users.get(p.owner), comm = Math.round(m.rent * KV.settings.comm / 100), mg = Math.round(m.rentTotal * KV.settings.mgmt / 100), fee = comm + mg;
  u.bal -= m.total; owner.bal = (owner.bal || 0) + m.total - fee; m.paid = now();
  const tx = { id: uid(), u: u.id, to: owner.id, type: 'movein', pid: p.id, amt: m.total, fee, rent: m.rentTotal, caution: m.caution, ref: 'RCP-' + crypto.randomBytes(3).toString('hex').toUpperCase(), s: 'done', d: now() };
  put('tx', tx); put('users', u); put('users', owner);
  if (comm > 0) put('rev', { id: uid(), d: now(), type: 'commission', amt: comm, from: owner.id, pid: p.id, ref: a.id, note: p.title + ' / ' + a.form.full, status: 'received', paid: now() });
  if (mg > 0) put('rev', { id: uid(), d: now(), type: 'management', amt: mg, from: owner.id, pid: p.id, ref: a.id, note: 'Rent ' + m.rentTotal + ' prepaid (' + m.months + ' months)', status: 'received', paid: now() });
  a.status = 'signed'; c.end = addMonths(c.start, c.months); c.signed = now();
  if (!p.tenants.some(x => x.appId === a.id)) { const te = { id: uid(), u: u.id, appId: a.id, name: a.form.full, phone: u.phone, since: a.form.move, rent: p.rent, selfie: a.form.selfie }; p.tenants.push(te); assignUnit(p, te.id); put('props', p); }
  put('apps', a); settleDues(owner);
  notify(a.uid, 'Payment received (' + m.total + ' XAF). Contract ' + c.no + ' is active until ' + c.end + '. Welcome home.');
  notify(p.owner, 'Move-in payment of ' + m.total + ' XAF received (rent for ' + m.months + ' months + caution; DOMINEX fees ' + fee + ' XAF deducted, ' + (m.total - fee) + ' XAF credited to your wallet). Contract ' + c.no + ' is active until ' + c.end + '.');
  return { ref: tx.ref };
};
OPS.appRenew = (u, b) => {
  const a = getApp(b.id), p = DB.props.get(a.pid), c = a.contract; if (a.status !== 'signed' || !c) throw E(400, 'No active contract');
  if (new Date(c.end + 'T00:00:00Z').getTime() - now() > 45 * 864e5) throw E(400, 'Renewal opens 45 days before the end');
  if (u.id === p.owner) c.rl = now(); else if (u.id === a.uid) c.rt = now(); else throw E(403, 'Not allowed');
  if (c.rl && c.rt) { c.end = addMonths(c.end, c.months); c.renewals = (c.renewals || 0) + 1; c.rl = 0; c.rt = 0; c.n30 = 0; c.n7 = 0; notify(a.uid, 'Contract ' + c.no + ' renewed for ' + c.months + ' months, until ' + c.end + '.'); notify(p.owner, 'Contract ' + c.no + ' renewed until ' + c.end + '.'); }
  else notify(u.id === p.owner ? a.uid : p.owner, 'Renewal of ' + c.no + ' confirmed by the other party. Please confirm too.');
  put('apps', a); return {};
};

// ---- wallet ----
const BANKS = [['sg', 'Société Générale'], ['cca', 'CCA Bank'], ['eco', 'Ecobank'], ['uba', 'UBA'], ['afb', 'Afriland First Bank']];
const bankList = () => BANKS.map(([id, name]) => ({ id, name: (KV.banks && KV.banks[id] && KV.banks[id].name) || name, holder: (KV.banks && KV.banks[id] && KV.banks[id].holder) || '', acct: (KV.banks && KV.banks[id] && KV.banks[id].acct) || '' }));
OPS.bankSet = async (u, b) => { needAdm(u); if (!BANKS.some(x => x[0] === b.id)) throw E(400, 'Bad key'); await kvSet('banks', { ...(KV.banks || {}), [b.id]: { name: str(b.name, 40), holder: str(b.holder, 60), acct: str(b.acct, 60) } }); return {}; };
OPS.rateTenant = (u, b) => {
  if (!isAdm(u) && u.role !== 'landlord') throw E(403, 'Not allowed');
  const t = DB.users.get(b.uid); if (!t || t.role !== 'tenant') throw E(404, 'No user'); const sv = Math.round(num(b.s)); if (!(sv >= 1 && sv <= 5)) throw E(400, 'Bad level');
  if (!isAdm(u)) { const mine = all('props').some(p => p.owner === u.id && (p.tenants.some(x => x.u === t.id) || all('apps').some(a => a.pid === p.id && a.uid === t.id))); if (!mine) throw E(403, 'Not allowed'); }
  t.lr = (t.lr || []).filter(r => r.by !== u.id); t.lr.push({ by: u.id, who: isAdm(u) ? 'DOMINEX' : u.name, s: sv, note: str(b.note, 200), d: now() }); put('users', t);
  notify(t.id, 'A landlord recorded a rating on your tenant file.'); return {};
};
OPS.dep = async (u, b) => {
  needVer(u); const amt = Math.round(num(b.amt)), ref = str(b.ref, 60); if (!(amt > 0) || !ref || !b.proof) throw E(400, 'Amount, reference and screenshot are required');
  if (all('tx').some(t => t.type === 'deposit' && t.ref === ref && t.s !== 'rejected')) throw E(409, 'This reference was already used');
  put('tx', { id: uid(), u: u.id, type: 'deposit', amt, method: (b.method === 'bank' && bankList().some(x => x.id === b.bank)) ? 'Bank transfer: ' + bankList().find(x => x.id === b.bank).name : ['MTN Mobile Money', 'Orange Money'].includes(b.method) ? b.method : 'MTN Mobile Money', bank: b.method === 'bank' ? str(b.bank, 10) : undefined, ref, proof: await storeImg(b.proof, u.id, 'proof'), s: 'pending', d: now() }); notifyAdmins('Deposit of ' + amt + ' XAF to confirm from ' + u.name); return {};
};
OPS.txDecide = (u, b) => {
  needAdm(u); const t = DB.tx.get(b.id); if (!t || t.s !== 'pending') throw E(400, 'Nothing to decide'); const x = DB.users.get(t.u);
  if (b.ok) { if (t.type === 'deposit') x.bal = (x.bal || 0) + t.amt; t.s = 'confirmed'; if (t.type === 'deposit') settleDues(x); } else { if (t.type === 'withdraw') x.bal = (x.bal || 0) + t.amt; t.s = 'rejected'; }
  put('users', x); put('tx', t); notify(x.id, (t.type === 'deposit' ? 'Your deposit' : 'Your withdrawal') + ' of ' + t.amt + ' XAF was ' + t.s + '.'); return {};
};
OPS.payRent = (u, b) => {
  needVer(u); const p = getProp(b.pid, u, false), t = p.tenants.find(x => x.u === u.id); if (!t) throw E(400, 'You are not a tenant of this home');
  const a = all('apps').find(x => x.pid === p.id && x.uid === u.id && x.status === 'signed'); if (!a) throw E(400, 'No active contract');
  const ri = rentInfo(a); if (ri && (ri.next === null || ri.days > 31)) throw E(400, ri.next === null ? 'The rent for the whole contract is already paid.' : 'Your rent is already paid until ' + ri.next + '.');
  if ((u.bal || 0) < t.rent) throw E(400, 'Balance too low. Deposit first.');
  const owner = DB.users.get(p.owner), fee = Math.round(t.rent * KV.settings.mgmt / 100); u.bal -= t.rent; owner.bal = (owner.bal || 0) + t.rent - fee;
  const tx = { id: uid(), u: u.id, to: owner.id, type: 'rent', pid: p.id, amt: t.rent, fee, ref: 'RCP-' + crypto.randomBytes(3).toString('hex').toUpperCase(), s: 'done', d: now(), late: new Date().getDate() > ((+(t.since || '').slice(8, 10) || 1) + 3) };
  put('tx', tx); put('users', u); put('users', owner);
  if (fee > 0) put('rev', { id: uid(), d: now(), type: 'management', amt: fee, from: owner.id, pid: p.id, ref: tx.id, note: 'Rent ' + t.rent + ' from ' + t.name, status: 'received', paid: now() });
  settleDues(owner); notify(owner.id, 'Rent of ' + t.rent + ' XAF received from ' + t.name + ' (' + p.title + ').'); return { ref: tx.ref };
};
OPS.withdraw = (u, b) => { needVer(u); const amt = Math.round(num(b.amt)); if (u.role !== 'landlord') throw E(403, 'Landlords only'); if (!(amt > 0) || amt > (u.bal || 0)) throw E(400, 'Invalid amount or balance too low'); u.bal -= amt; put('users', u); put('tx', { id: uid(), u: u.id, type: 'withdraw', amt, ref: str(b.num, 30), s: 'pending', d: now() }); notifyAdmins('Withdrawal request of ' + amt + ' XAF from ' + u.name); return {}; };
OPS.legalToggle = (u, b) => {
  const p = getProp(b.pid, u); if (!isAdm(u) && u.role !== 'landlord') throw E(403, 'Not allowed'); const owner = DB.users.get(p.owner); p.legal = p.legal || { on: false };
  if (p.legal.on) p.legal.on = false;
  else { const pr = KV.settings.legal; if ((owner.bal || 0) < pr) throw E(400, 'Balance too low. Deposit in the wallet first.'); owner.bal -= pr; p.legal = { on: true, since: now() }; put('users', owner); put('tx', { id: uid(), u: owner.id, type: 'legal', amt: pr, ref: p.title.slice(0, 18), s: 'done', d: now() }); put('rev', { id: uid(), d: now(), type: 'legal', amt: pr, from: owner.id, pid: p.id, ref: p.id, note: p.title, status: 'received', paid: now() }); }
  put('props', p); return {};
};

// ---- issues, legal help, satisfaction ----
const SIGS = [['LEAK', 'Water leak', 'tenant', 48], ['DOOR', 'Broken door or lock', 'tenant', 48], ['POWER', 'Electricity problem', 'tenant', 48], ['WATER', 'No running water', 'tenant', 48], ['ENTRY', 'Landlord entered without notice', 'tenant', 0], ['NEIGH', 'Disturbance from neighbours', 'tenant', 0], ['UNPAID', 'Rent not received', 'landlord', 0], ['DAMAGE', 'Property damage by the tenant', 'landlord', 0], ['MISUSE', 'Home used against the contract', 'landlord', 0], ['DONE', 'Repair completed', 'landlord', 0], ['NOISE', 'Noise complaint', 'both', 0]];
OPS.issueSend = (u, b) => {
  needVer(u); const p = getProp(b.pid, u, false), ll = u.role === 'landlord'; const sg = SIGS.find(s => s[0] === b.code && (s[2] === u.role || s[2] === 'both')); if (!sg) throw E(400, 'Choose a problem from the list');
  let against = null, tn = '';
  if (ll) { if (p.owner !== u.id) throw E(403, 'Not your concession'); const t = p.tenants.find(x => x.id === b.tid); if (!t) throw E(400, 'Choose the tenant concerned'); against = t.u || null; tn = t.name; }
  else { if (!p.tenants.some(t => t.u === u.id)) throw E(403, 'You are not a tenant here'); against = p.owner; }
  put('issues', { id: uid(), pid: p.id, by: u.id, against, tn, code: sg[0], label: sg[1], note: str(b.note, 300), due: sg[3] ? now() + sg[3] * 36e5 : 0, status: 'sent', d: now(), upheld: false, adm: '' });
  notifyAdmins('New issue: ' + sg[1] + ' at ' + p.title); return {};
};
OPS.issueAct = (u, b) => {
  needAdm(u); const i = DB.issues.get(b.id); if (!i) throw E(404, 'Not found'); const p = DB.props.get(i.pid) || {}, n = str(b.note, 300); if (n) i.adm = n; const txt = i.label + ' at ' + p.title + (n ? '. ' + n : '');
  if (b.a === 'notify') { i.status = 'notified'; notify(i.against, 'DOMINEX notice: ' + txt + '. Please act on it.'); notify(i.by, 'DOMINEX forwarded your report: ' + i.label); }
  else { i.status = 'resolved'; i.upheld = b.a === 'up'; notify(i.by, 'Your report "' + i.label + '" is resolved' + (i.upheld ? ' in your favour' : ' as dismissed') + (n ? '. ' + n : '')); notify(i.against, 'The report "' + i.label + '" is closed' + (i.upheld ? ' (upheld)' : ' (dismissed)')); }
  put('issues', i); return {};
};
OPS.caseSend = (u, b) => {
  needVer(u); const p = getProp(b.pid, u, false); const mine = p.owner === u.id || p.tenants.some(t => t.u === u.id); if (!mine) throw E(403, 'Not your concession'); const x = str(b.text, 800); if (!x) throw E(400, 'Describe the situation');
  put('cases', { id: uid(), pid: p.id, by: u.id, type: str(b.type, 40) || 'Other', text: x, status: 'open', note: '', d: now(), insured: !!(p.legal && p.legal.on) }); notifyAdmins('Legal help requested at ' + p.title); return {};
};
OPS.caseSet = (u, b) => { needAdm(u); const c = DB.cases.get(b.id); if (!c) throw E(404, 'Not found'); if (!['open', 'in review', 'closed'].includes(b.s)) throw E(400, 'Bad status'); c.status = b.s; if (str(b.note)) c.note = str(b.note, 300); put('cases', c); notify(c.by, 'Your legal request is ' + c.status + (c.note ? ': ' + c.note : '')); return {}; };
OPS.satisfaction = (u, b) => { need(u); const lv = Math.round(num(b.lv)); if (lv < 0 || lv > 5) throw E(400, 'Bad level'); const p = getProp(b.pid, u, false), t = p.tenants.find(x => x.u === u.id); if (!t) throw E(403, 'Tenants only'); t.sat = { lv, d: now() }; t.satH = (t.satH || []).concat({ lv, d: now() }).slice(-12); put('props', p); return {}; };
OPS.broadcast = (u, b) => {
  needAdm(u); const x = str(b.x, 400); if (x.length < 3) throw E(400, 'Write the message first');
  let to = all('users').filter(w => w.role !== 'admin' && w.status !== 'suspended'), label = 'Everyone';
  if (b.to === 'tenants') { to = to.filter(w => w.role === 'tenant'); label = 'All tenants'; }
  else if (b.to === 'landlords') { to = to.filter(w => w.role === 'landlord'); label = 'All landlords'; }
  else if (b.to === 'user') { const w = DB.users.get(b.uid); if (!w || w.role === 'admin') throw E(400, 'Choose a user'); to = [w]; label = w.name; }
  else if (b.to !== 'all') throw E(400, 'Choose who receives it');
  if (!to.length) throw E(400, 'No one to notify');
  to.forEach(w => notify(w.id, 'DOMINEX: ' + x)); put('bcast', { id: uid(), by: u.id, to: label, n: to.length, x, d: now() }); return { n: to.length };
};
OPS.remindTenant = (u, b) => {
  need(u); const a = getApp(b.id), p = DB.props.get(a.pid); if (!(isAdm(u) || (p && p.owner === u.id))) throw E(403, 'Not allowed');
  const r = rentInfo(a); if (!r || r.next === null) throw E(400, 'Nothing to remind'); const c = a.contract;
  if (c.lr && now() - c.lr < 20 * 3600 * 1000) throw E(400, 'A reminder was already sent in the last 20 hours');
  c.lr = now(); put('apps', a);
  notify(a.uid, 'Reminder from your landlord: rent of ' + r.rent + ' XAF for ' + p.title + (r.days < 0 ? ' was due on ' + r.next + '.' : ' is due on ' + r.next + '.'), 'rent'); return {};
};
OPS.notesRead = u => { need(u); all('notes').filter(n => n.to === u.id && !n.read).forEach(n => { n.read = 1; put('notes', n); }); return {}; };

// ---- administration ----
OPS.userSusp = (u, b) => { needAdm(u); const x = DB.users.get(b.id); if (!x || x.role === 'admin') throw E(400, 'Not allowed'); x.status = x.status === 'active' ? 'suspended' : 'active'; put('users', x); return {}; };
OPS.userDel = (u, b) => {
  needAdm(u); const x = DB.users.get(b.id); if (!x || x.role === 'admin') throw E(400, 'Not allowed');
  all('props').filter(p => p.owner === x.id).forEach(p => { all('apps').filter(a => a.pid === p.id).forEach(a => rm('apps', a.id)); rm('props', p.id); });
  all('apps').filter(a => a.uid === x.id).forEach(a => { all('props').forEach(p => { if (p.tenants.some(t => t.u === x.id)) { p.tenants = p.tenants.filter(t => t.u !== x.id); put('props', p); } }); rm('apps', a.id); });
  all('subs').filter(s => s.uid === x.id).forEach(s => rm('subs', s.id)); all('notes').filter(n => n.to === x.id).forEach(n => rm('notes', n.id)); rm('users', x.id); return {};
};
OPS.settings = async (u, b) => { needAdm(u); const s = { ...KV.settings }; ['comm', 'mgmt', 'ad', 'legal', 'cau'].forEach(k => { if (b[k] != null) s[k] = Math.max(0, num(b[k])); }); s.cau = Math.min(12, Math.round(s.cau)); await kvSet('settings', s); return {}; };
OPS.sw = async (u, b) => { needAdm(u); if (!['reg', 'auto'].includes(b.k)) throw E(400, 'Bad key'); await kvSet('settings', { ...KV.settings, [b.k]: !KV.settings[b.k] }); return {}; };
OPS.pushSub = (u, b) => { need(u); const s = b.sub; if (!s || !s.endpoint || !s.keys) throw E(400, 'Bad subscription'); const id = crypto.createHash('sha1').update(s.endpoint).digest('hex').slice(0, 16); put('subs', { id, uid: u.id, sub: s }); return {}; };
OPS.pushUnsub = (u, b) => { need(u); all('subs').filter(s => s.uid === u.id && (!b.endpoint || s.sub.endpoint === b.endpoint)).forEach(s => rm('subs', s.id)); return {}; };

// ---------- scheduled checks: renewal reminders and expiry ----------
function tick() {
  try { rentReminders(); } catch (e) { console.error('reminders', e.message); }
  for (const a of all('apps')) {
    if (a.status !== 'signed' || !a.contract || !a.contract.end) continue; const c = a.contract, p = DB.props.get(a.pid); if (!p) continue;
    const days = Math.ceil((new Date(c.end + 'T23:59:59Z').getTime() - now()) / 864e5);
    if (days <= 30 && days > 7 && !c.n30) { c.n30 = 1; put('apps', a); notify(a.uid, 'Your contract ' + c.no + ' ends on ' + c.end + '. Renew it for ' + c.months + ' months to stay.'); notify(p.owner, 'Contract ' + c.no + ' ends on ' + c.end + '. Confirm the renewal.'); }
    if (days <= 7 && days >= 0 && !c.n7) { c.n7 = 1; put('apps', a); notify(a.uid, 'Last week: contract ' + c.no + ' ends on ' + c.end + '. Without renewal you must leave.'); notify(p.owner, 'Contract ' + c.no + ' ends on ' + c.end + '.'); }
    if (days < 0) {
      a.status = 'expired'; c.expiredAt = now(); put('apps', a); p.tenants = p.tenants.filter(t => t.appId !== a.id); put('props', p);
      notify(a.uid, 'Contract ' + c.no + ' was not renewed. The tenancy has ended and you must vacate.'); notify(p.owner, 'Contract ' + c.no + ' expired without renewal. The tenant was removed from the concession.'); notifyAdmins('Contract ' + c.no + ' expired: ' + a.form.full + ' at ' + p.title);
    }
  }
}

function rentReminders() {
  for (const a of all('apps')) {
    const r = rentInfo(a); if (!r || r.next === null) continue; const c = a.contract, p = DB.props.get(a.pid), tn = DB.users.get(a.uid);
    const stage = r.days < 0 ? 'late' : r.days <= 1 ? 'd1' : r.days <= 3 ? 'd3' : r.days <= 7 ? 'd7' : null; if (!stage) continue;
    const key = r.next + ':' + stage; if (c.rk === key) continue; c.rk = key; put('apps', a);
    const amt = r.rent + ' XAF';
    if (!tn || !tn.pref || tn.pref.remind !== false) notify(a.uid, stage === 'late' ? 'Your rent of ' + amt + ' for ' + p.title + ' was due on ' + r.next + '. Please pay it from your wallet.' : 'Rent of ' + amt + ' for ' + p.title + ' is due ' + (r.days <= 0 ? 'today' : r.days === 1 ? 'tomorrow' : 'in ' + r.days + ' days') + ' (' + r.next + ').', 'rent');
    if (stage === 'late') notify(p.owner, 'Rent from ' + a.form.full + ' (' + p.title + ') is overdue since ' + r.next + '.');
  }
}
// ---------- web server ----------
const app = express(); app.set('trust proxy', 1); app.disable('x-powered-by');
app.use(compression()); app.use(express.json({ limit: '30mb' }));
app.use((req, res, next) => { res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' }); next(); });
const parseCookies = h => Object.fromEntries(String(h || '').split(';').map(s => s.trim().split('=')).filter(a => a[0]).map(a => [a[0], decodeURIComponent(a.slice(1).join('='))]));
let SECRET;
const authUser = req => { const t = parseCookies(req.headers.cookie).dx; if (!t) return null; try { const { id } = jwt.verify(t, SECRET); const u = DB.users.get(id); return u && u.status !== 'suspended' ? u : null; } catch (e) { return null; } };
const wrap = f => (req, res) => Promise.resolve(f(req, res)).catch(e => { if (e.c) return res.status(e.c).json({ error: e.message }); console.error(e); res.status(500).json({ error: 'Server error' }); });
const lim = (n, m) => rateLimit({ windowMs: m * 60 * 1000, max: n, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many attempts. Try again later.' } });
const setCookie = (req, res, u) => res.cookie('dx', jwt.sign({ id: u.id }, SECRET, { expiresIn: '14d' }), { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: 14 * 864e5, path: '/' });

app.get('/health', (req, res) => res.send('ok'));
app.get('/api/state', (req, res) => { res.set('Cache-Control', 'no-store'); res.json(view(authUser(req))); });

async function sendCode(u) {
  const code = String(crypto.randomInt(100000, 1000000)); u.cd = { h: crypto.createHash('sha256').update(code + u.id).digest('hex'), exp: now() + 15 * 60 * 1000, att: 0 }; put('users', u);
  const sent = await sendMail(u.email, 'Your DOMINEX verification code', 'Hello ' + u.name + ',\n\nYour DOMINEX verification code is ' + code + '. It expires in 15 minutes.\n\nIf you did not create an account, ignore this email.');
  return { sent, code };
}
app.post('/api/register', lim(20, 15), wrap(async (req, res) => {
  const b = req.body; if (!KV.settings.reg) throw E(403, 'Registration is paused by the admin');
  const name = str(b.name, 80), email = str(b.email, 120).toLowerCase(), phone = str(b.phone, 30), pw = String(b.password || ''), role = b.role;
  if (!name || !phone || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw E(400, 'Fill every field with valid values'); if (pw.length < 8) throw E(400, 'Password must have at least 8 characters');
  if (!['tenant', 'landlord'].includes(role)) throw E(400, 'Choose tenant or landlord'); if (!b.pfp) throw E(400, 'Add your profile picture');
  const dg = s => s.replace(/\D/g, '');
  if (all('users').some(x => x.email === email || dg(x.phone) === dg(phone))) throw E(409, 'Email or phone already registered');
  const u = { id: uid(), name, email, phone, pw: await bcrypt.hash(pw, 11), role, emailOk: false, kyc: 'none', status: 'active', pref: {}, bal: 0, created: now() };
  u.pfp = await storeImg(b.pfp, u.id, 'pub'); const r = await sendCode(u);
  res.json({ ok: true, mail: r.sent, devCode: ENV.SHOW_CODES === 'true' ? r.code : undefined });
}));
app.post('/api/resend', lim(10, 15), wrap(async (req, res) => { const u = all('users').find(x => x.email === str(req.body.email, 120).toLowerCase()); let r = { sent: true }; if (u && !u.emailOk) r = await sendCode(u); res.json({ ok: true, mail: r.sent, devCode: u && ENV.SHOW_CODES === 'true' && r.code ? r.code : undefined }); }));
app.post('/api/verify', lim(30, 15), wrap(async (req, res) => {
  const u = all('users').find(x => x.email === str(req.body.email, 120).toLowerCase()); if (!u || !u.cd) throw E(400, 'Invalid code');
  if (u.cd.exp < now() || u.cd.att >= 5) throw E(400, 'Code expired. Request a new one');
  if (u.cd.h !== crypto.createHash('sha256').update(String(req.body.code || '').trim() + u.id).digest('hex')) { u.cd.att++; put('users', u); throw E(400, 'Invalid code'); }
  u.emailOk = true; delete u.cd; put('users', u); notifyAdmins('New account: ' + u.name + ' (' + u.role + ')'); res.json({ ok: true });
}));
app.post('/api/login', lim(40, 15), wrap(async (req, res) => {
  const u = all('users').find(x => x.email === str(req.body.email, 120).toLowerCase());
  if (!u || !(await bcrypt.compare(String(req.body.password || ''), u.pw))) throw E(401, 'Wrong email or password');
  if (!u.emailOk) throw E(403, 'Verify your email first'); if (u.status === 'suspended') throw E(403, 'Account suspended. Contact DOMINEX.');
  setCookie(req, res, u); res.json({ ok: true });
}));
app.post('/api/forgot', lim(6, 15), wrap(async (req, res) => {
  const email = str(req.body.email, 120).toLowerCase(); const u = all('users').find(x => x.email === email);
  if (u && u.status !== 'suspended') {
    const tok = crypto.randomBytes(32).toString('hex'); u.rs = { h: crypto.createHash('sha256').update(tok + u.id).digest('hex'), exp: now() + 3600e3 }; put('users', u);
    const base = (ENV.PUBLIC_URL || (req.headers['x-forwarded-proto'] || req.protocol) + '://' + req.get('host')).replace(/\/$/, '');
    const link = base + '/?reset=' + tok + '&e=' + encodeURIComponent(email);
    await sendMail(email, 'DOMINEX: reset your password | Réinitialisez votre mot de passe',
      'Hello ' + u.name + ',\n\nOpen this link to choose a new password (valid for 1 hour):\n' + link + '\n\nIf you did not ask for this, ignore this email: your password stays the same.\n\n---\n\nBonjour ' + u.name + ',\n\nOuvrez ce lien pour choisir un nouveau mot de passe (valable 1 heure) :\n' + link + '\n\nSi vous n\'êtes pas à l\'origine de cette demande, ignorez cet e-mail : votre mot de passe reste inchangé.\n\nDOMINEX');
  }
  res.json({ ok: true });
}));
app.post('/api/reset', lim(10, 15), wrap(async (req, res) => {
  const u = all('users').find(x => x.email === str(req.body.email, 120).toLowerCase()), pw = String(req.body.password || '');
  if (!u || !u.rs || u.rs.exp < now()) throw E(400, 'This link is invalid or expired. Ask for a new one');
  if (pw.length < 8) throw E(400, 'Password must have at least 8 characters');
  if (u.rs.h !== crypto.createHash('sha256').update(String(req.body.token || '') + u.id).digest('hex')) throw E(400, 'This link is invalid or expired. Ask for a new one');
  u.pw = await bcrypt.hash(pw, 11); u.emailOk = true; delete u.rs; put('users', u); res.json({ ok: true });
}));
app.post('/api/logout', (req, res) => { res.clearCookie('dx', { path: '/' }); res.json({ ok: true }); });
app.post('/api/public/lead', lim(10, 30), wrap(async (req, res) => { const n = str(req.body.n, 80), p = str(req.body.p, 80), x = str(req.body.x, 800); if (!n || !p || !x) throw E(400, 'Fill in every field'); put('leads', { id: uid(), n, p, x, d: now() }); notifyAdmins('Website message from ' + n); res.json({ ok: true }); }));
app.post('/api/public/visit', lim(10, 30), wrap(async (req, res) => {
  const p = DB.props.get(req.body.pid); if (!p || !live(p)) throw E(404, 'Home not found'); const gn = str(req.body.gn, 60), gp = str(req.body.gp, 30); if (!gn || !gp || !req.body.d || !req.body.t) throw E(400, 'Fill in every field');
  put('visits', { id: uid(), pid: p.id, tid: null, gn: gn + ' (' + gp + ')', d: str(req.body.d, 10), t: str(req.body.t, 5), s: 'requested' }); notify(p.owner, 'Visit requested by ' + gn + ' for ' + req.body.d + ' at ' + req.body.t + ' (' + p.title + ')'); res.json({ ok: true });
}));
app.post('/api/op/:name', lim(400, 10), wrap(async (req, res) => { const f = OPS[req.params.name]; if (!f) throw E(404, 'Unknown action'); const u = need(authUser(req)); const r = await f(u, req.body || {}, req); res.json({ ok: true, ...(r || {}) }); }));

app.get('/img/:id', wrap(async (req, res) => {
  const r = await pool.query('SELECT owner,kind,ref,mime,data FROM images WHERE id=$1', [req.params.id]); if (!r.rows.length) return res.status(404).end();
  const m = r.rows[0], u = authUser(req); let ok = m.kind === 'pub';
  if (!ok && u) {
    if (isAdm(u)) ok = true; else if (m.kind === 'auth') ok = true; else if (m.owner === u.id) ok = true;
    else if (m.kind === 'app') { const a = DB.apps.get(m.ref), p = a && DB.props.get(a.pid); ok = !!p && p.owner === u.id; }
    else if (m.kind === 'kyc') ok = all('apps').some(a => a.uid === m.owner && DB.props.get(a.pid) && DB.props.get(a.pid).owner === u.id);
  }
  if (!ok) return res.status(403).end();
  res.set({ 'Content-Type': m.mime, 'Cache-Control': m.kind === 'pub' ? 'public, max-age=31536000, immutable' : 'private, max-age=600' }); res.send(m.data);
}));

const F = f => path.join(__dirname, f), nc = { 'Cache-Control': 'no-cache' };
const fs = require('fs');
let BUILD = '0', INDEX = '';
function loadBuild() {
  try { const idx = fs.readFileSync(F('index.html'), 'utf8'), sw = fs.readFileSync(F('sw.js'), 'utf8'); BUILD = crypto.createHash('md5').update(idx).update(sw).digest('hex').slice(0, 10); INDEX = idx.replace('</head>', '<meta name="dx-build" content="' + BUILD + '"></head>'); }
  catch (e) { console.error('build', e.message); }
}
loadBuild();
app.get('/', (req, res) => res.set(nc).type('html').send(INDEX));
app.get('/api/rev', (req, res) => { res.set('Cache-Control', 'no-store'); res.json({ rev: REV, build: BUILD }); });
app.get('/i18n-fr.json', (req, res) => res.sendFile(F('i18n-fr.json'), { headers: nc }));
app.get('/sw.js', (req, res) => res.sendFile(F('sw.js'), { headers: { ...nc, 'Content-Type': 'application/javascript', 'Service-Worker-Allowed': '/' } }));
app.get('/manifest.webmanifest', (req, res) => res.sendFile(F('manifest.webmanifest'), { headers: { ...nc, 'Content-Type': 'application/manifest+json' } }));
['logo.png', 'icon-192.png', 'icon-256.png', 'icon-512.png', 'favicon.png'].forEach(f => app.get('/' + f, (req, res) => res.sendFile(F(f), { headers: { 'Cache-Control': 'public, max-age=86400' } })));
app.use((req, res) => res.status(404).json({ error: 'Not found' }));

// ---------- start ----------
async function main() {
  await pool.query(`CREATE TABLE IF NOT EXISTS docs(coll text, id text, data jsonb NOT NULL, PRIMARY KEY(coll,id));
    CREATE TABLE IF NOT EXISTS images(id text PRIMARY KEY, owner text, kind text, ref text, mime text, data bytea, created timestamptz DEFAULT now());
    CREATE TABLE IF NOT EXISTS kv(k text PRIMARY KEY, v jsonb)`);
  for (const r of (await pool.query('SELECT coll,data FROM docs')).rows) if (DB[r.coll]) DB[r.coll].set(r.data.id, r.data);
  for (const r of (await pool.query('SELECT k,v FROM kv')).rows) KV[r.k] = r.v;
  if (!KV.secret) await kvSet('secret', crypto.randomBytes(32).toString('hex')); SECRET = ENV.JWT_SECRET || KV.secret;
  KV.settings = { comm: 10, mgmt: 5, ad: 5000, legal: 3000, reg: true, auto: false, cau: 2, ...(KV.settings || {}) }; await kvSet('settings', KV.settings);
  await initPush();
  for (const p of all('props')) {
    if (!p.cid) { const c = { id: uid(), owner: p.owner, name: p.title, city: p.city, quarter: p.quarter || '', addr: p.addr || '', status: 'approved', created: p.created || now() }; put('conc', c); p.cid = c.id; put('props', p); }
  }
  // contracts signed under the old process: bring them into the new one (admin validation, then move-in payment)
  for (const a of all('apps')) {
    const c = a.contract, p = DB.props.get(a.pid); if (a.status !== 'signed' || !c || c.adm || c.movein || !p) continue;
    if (all('tx').some(t => t.type === 'rent' && t.pid === a.pid && t.u === a.uid)) { c.adm = now(); c.legacy = true; put('apps', a); continue; } // already paying rent: keep as is
    const owner = DB.users.get(p.owner);
    for (const te of p.tenants.filter(x => x.appId === a.id)) for (const l of p.levels || []) for (const u of l.units) if (u.t === te.id) u.t = null;
    p.tenants = p.tenants.filter(x => x.appId !== a.id); put('props', p);
    for (const r of all('rev').filter(x => x.type === 'commission' && x.ref === a.id)) { if (r.status === 'received' && owner) { owner.bal = (owner.bal || 0) + r.amt; put('users', owner); } rm('rev', r.id); }
    a.status = 'validated'; c.end = ''; c.signed = now(); put('apps', a);
    notify(a.uid, 'Contract ' + c.no + ' now follows the new process: DOMINEX validates it, then you pay the rent for the term and the caution.'); notify(p.owner, 'Contract ' + c.no + ' now follows the new process: DOMINEX validates it, then the tenant pays the rent for the term and the caution.');
    notifyAdmins('Contract ' + c.no + ' signed by both parties. Please validate it.');
  }
  if (!KV.migAuto) { for (const p of all('props')) if (p.status === 'pending') { p.status = 'approved'; p.listed = true; put('props', p); } await kvSet('migAuto', true); }
  const em = (ENV.ADMIN_EMAIL || '').toLowerCase();
  if (em && ENV.ADMIN_PASSWORD) {
    let a = all('users').find(x => x.email === em);
    if (!a) { a = { id: uid(), name: ENV.ADMIN_NAME || 'Administrator', email: em, phone: 'admin-' + uid(), pw: await bcrypt.hash(ENV.ADMIN_PASSWORD, 11), role: 'admin', emailOk: true, kyc: 'verified', status: 'active', pref: {}, bal: 0, created: now() }; put('users', a); console.log('Admin account created for ' + em); }
    else if (!(await bcrypt.compare(ENV.ADMIN_PASSWORD, a.pw))) { a.pw = await bcrypt.hash(ENV.ADMIN_PASSWORD, 11); a.role = 'admin'; a.emailOk = true; put('users', a); console.log('Admin password updated from variables'); }
  } else console.warn('ADMIN_EMAIL and ADMIN_PASSWORD are not set: no admin account exists.');
  tick(); setInterval(tick, 30 * 60 * 1000);
  app.listen(PORT, () => console.log('DOMINEX listening on ' + PORT));
}
main().catch(e => { console.error(e); process.exit(1); });
module.exports = { OPS };
