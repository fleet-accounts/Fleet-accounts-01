'use strict';
/* FleetAccount standalone server.
   Storage: Postgres via DATABASE_URL (Neon free tier) in production.
   Local dev fallback: SQLite file (node:sqlite). Render free disk is
   ephemeral, so DATABASE_URL is REQUIRED on Render or data is lost. */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DASH = ['salary','trip','labour','fuel','expense','advance','fine','visa','ticket','vehicles','drivers','approve'];
const APPLIES = ['trip','labour','night','room','fine','fuel','advance','visa','ticket'];
const ROLES = ['Owner','Admin','Manager','Driver','Helper'];
const SALARY = {Driver:2500, Helper:1350, Admin:2500, Manager:3000, Owner:0};

/* ---------------- storage ---------------- */
let pgPool = null, sqlite = null;
async function initDb(){
  if (process.env.DATABASE_URL){
    const {Pool} = require('pg');
    pgPool = new Pool({connectionString: process.env.DATABASE_URL,
      ssl: /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL) ? false : {rejectUnauthorized:false},
      max: 3});
    await pgPool.query('CREATE TABLE IF NOT EXISTS fleetaccount_kv (id TEXT PRIMARY KEY, data JSONB NOT NULL)');
    console.log('Storage: Postgres (DATABASE_URL)');
  } else {
    const {DatabaseSync} = require('node:sqlite');
    sqlite = new DatabaseSync(process.env.SQLITE_PATH || path.join(__dirname,'data.db'));
    sqlite.exec('CREATE TABLE IF NOT EXISTS kv (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
    console.log('Storage: local SQLite file (dev only). Set DATABASE_URL on Render!');
    if (process.env.RENDER) console.warn('WARNING: on Render without DATABASE_URL data will be LOST on redeploy/sleep.');
  }
}
const emptyDb = () => ({companies:[], staff:[], trips:[], expenses:[], vehicles:[], leaves:[], sessions:[]});
async function loadDb(){
  if (pgPool){
    const r = await pgPool.query("SELECT data FROM fleetaccount_kv WHERE id='main'");
    return r.rows.length ? r.rows[0].data : emptyDb();
  }
  const row = sqlite.prepare("SELECT data FROM kv WHERE id='main'").get();
  return row ? JSON.parse(row.data) : emptyDb();
}
async function saveDb(db){
  if (pgPool){
    await pgPool.query("INSERT INTO fleetaccount_kv(id,data) VALUES('main',$1) ON CONFLICT(id) DO UPDATE SET data=$1",[JSON.stringify(db)]);
  } else {
    sqlite.prepare("INSERT INTO kv(id,data) VALUES('main',?) ON CONFLICT(id) DO UPDATE SET data=excluded.data").run(JSON.stringify(db));
  }
}
/* Serialize all requests that touch the DB (single free instance). */
let queue = Promise.resolve();
function withDb(fn){ const run = () => fn(); const p = queue.then(run, run); queue = p.catch(()=>{}); return p; }

/* ---------------- helpers ---------------- */
const uid = () => crypto.randomBytes(8).toString('hex');
const nowISO = () => new Date().toISOString();
function hashPin(pin, salt){ salt = salt || crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(String(pin), salt, 32).toString('hex'); }
function checkPin(pin, stored){ if(!stored) return false; const [salt,h] = stored.split(':');
  try { return crypto.timingSafeEqual(Buffer.from(hashPin(pin,salt).split(':')[1],'hex'), Buffer.from(h,'hex')); } catch(e){ return false; } }
const tokenHash = t => crypto.createHash('sha256').update(t).digest('hex');
function companyCode(db){ let c; do { c = 'FA' + crypto.randomInt(1000,10000); } while(db.companies.some(x=>x.code===c)); return c; }
function dubaiToday(){ return new Date(new Date().toLocaleString('en-US',{timeZone:'Asia/Dubai'})); }
function planOf(co){
  if (co.plan === 'lifetime') return {status:'lifetime', daysLeft:null};
  const end = co.plan === 'active' ? co.paidUntil : co.demoEnds;
  const days = Math.ceil((new Date(end) - Date.now())/86400000);
  if (days <= 0) return {status:'expired', daysLeft:0, end};
  return {status: co.plan === 'active' ? 'active' : 'demo', daysLeft:days, end};
}
function defaultDash(role){
  const d = {};
  for (const k of DASH){
    if (role==='Admin') d[k]={see:true,edit:true};
    else if (role==='Owner') d[k]={see:true,edit:false};
    else if (role==='Manager') d[k]={see:true,edit:false};
    else if (role==='Driver') d[k]={see:!['drivers','approve'].includes(k),edit:false};
    else d[k]={see:false,edit:false};
  }
  return d;
}
function newStaff(db, companyId, f){
  const role = ROLES.includes(f.role) ? f.role : 'Driver';
  const s = { id:uid(), companyId, name:String(f.name||'').trim(), role,
    salary: Number(f.salary ?? SALARY[role] ?? 0), pinHash: f.pin ? hashPin(f.pin) : null,
    active:true, canApprove: role==='Admin'||role==='Manager',
    applies:Object.fromEntries(APPLIES.map(k=>[k,true])), dash:defaultDash(role),
    passport:f.passport||'', visa:f.visa||'', licence:f.licence||'', vehicleId:f.vehicleId||'',
    deleteChances:2, createdAt:nowISO() };
  db.staff.push(s); return s;
}
const pubStaff = s => { const {pinHash, ...rest} = s; return {...rest, hasPin: !!pinHash}; };

function auth(db, req){
  const cookie = (req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith('fa_session='));
  if (!cookie) return null;
  let rawTok=''; try{ rawTok=decodeURIComponent(cookie.slice(11)); }catch(e){ return null; }
  const th = tokenHash(rawTok);
  const sess = db.sessions.find(s=>s.tokenHash===th && new Date(s.expires)>new Date());
  if (!sess) return null;
  const me = db.staff.find(s=>s.id===sess.staffId && s.active);
  if (!me) return null;
  const company = db.companies.find(c=>c.id===me.companyId);
  return {me, company, sess};
}
function isAppOwner(ctx){ return ctx.company && ctx.company.isFirst && ['Owner','Admin'].includes(ctx.me.role); }
function canEdit(ctx, item){ return ctx.me.role==='Admin' || !!(ctx.me.dash?.[item]?.edit); }
function canSee(ctx, item){ return ctx.me.role==='Admin' || !!(ctx.me.dash?.[item]?.see); }

/* Driver trip cash: hidden until last day of the trip month (Asia/Dubai). */
function stripTripForDriver(t){
  const d = dubaiToday();
  const [y,m] = (t.date||'').split('-').map(Number);
  const monthEnd = new Date(y, m, 0); // last day of trip month
  const reveal = d >= new Date(monthEnd.getFullYear(), monthEnd.getMonth(), monthEnd.getDate());
  return reveal ? t : {...t, rate:null, cashHidden:true};
}

function stateFor(db, ctx){
  const cid = ctx.company.id, me = ctx.me;
  const plan = planOf(ctx.company);
  let staff = db.staff.filter(s=>s.companyId===cid);
  let trips = db.trips.filter(t=>t.companyId===cid);
  let expenses = db.expenses.filter(e=>e.companyId===cid);
  let vehicles = db.vehicles.filter(v=>v.companyId===cid);
  let leaves = db.leaves.filter(l=>l.companyId===cid);
  if (me.role==='Driver'){
    staff = staff.filter(s=>s.id===me.id);
    trips = trips.filter(t=>t.driverId===me.id).map(stripTripForDriver);
    expenses = expenses.filter(e=>e.personId===me.id);
    vehicles = vehicles.filter(v=>v.driverId===me.id || v.id===me.vehicleId);
    leaves = leaves.filter(l=>l.personId===me.id);
  }
  const out = { me:pubStaff(me), company:{id:cid,name:ctx.company.name,code:ctx.company.code,
      phone:ctx.company.phone||'', contact:ctx.company.contact||'', isFirst:!!ctx.company.isFirst, plan},
    staff:staff.map(pubStaff), trips, expenses, vehicles, leaves,
    persistent: !!process.env.DATABASE_URL };
  if (isAppOwner(ctx)){
    out.companies = db.companies.map(c=>({id:c.id,name:c.name,code:c.code,phone:c.phone||'',
      createdAt:c.createdAt, isFirst:!!c.isFirst, plan:planOf(c), isNew: !!c.isNew}));
    out.newCompanies = out.companies.filter(c=>c.isNew && !c.isFirst);
  }
  return out;
}

/* ---------------- actions ---------------- */
const ACTIONS = {
  async setup(db, b){
    if (db.companies.length) throw err('Already set up', 400);
    if (!b.ownerName || !b.adminName || !b.ownerPin || !b.adminPin) throw err('Owner/Admin name and PIN required',400);
    const co = {id:uid(), code:companyCode(db), name:String(b.companyName||'Obaid Al Mansoori').trim(),
      phone:b.phone||'', contact:b.phone||'', isFirst:true, plan:'lifetime', createdAt:nowISO(), isNew:false};
    db.companies.push(co);
    newStaff(db, co.id, {name:b.ownerName, role:'Owner', pin:b.ownerPin});
    newStaff(db, co.id, {name:b.adminName, role:'Admin', pin:b.adminPin});
    return {ok:true, code:co.code};
  },
  async register(db, b){
    if (!db.companies.length) throw err('App not set up yet',400);
    if (!b.companyName || !b.adminName || !b.pin) throw err('Company name, your name and PIN required',400);
    if (String(b.pin).length < 4) throw err('PIN must be at least 4 digits',400);
    const co = {id:uid(), code:companyCode(db), name:String(b.companyName).trim(), phone:b.phone||'',
      contact:b.phone||'', isFirst:false, plan:'demo',
      demoEnds:new Date(Date.now()+15*86400000).toISOString(), createdAt:nowISO(), isNew:true};
    db.companies.push(co);
    newStaff(db, co.id, {name:b.adminName, role:'Admin', pin:b.pin});
    return {ok:true, code:co.code, demoDays:15};
  },
  async login(db, b, req, res){
    let co;
    if (!b.code) co = db.companies.find(c=>c.isFirst);
    else co = db.companies.find(c=>c.code.toUpperCase()===String(b.code).trim().toUpperCase());
    if (!co) throw err('Wrong Company Code',401);
    const me = db.staff.find(s=>s.companyId===co.id && s.active &&
      s.name.toLowerCase()===String(b.name||'').trim().toLowerCase());
    if (!me || me.role==='Helper' || !checkPin(b.pin, me.pinHash)) throw err('Wrong name or PIN',401);
    const token = crypto.randomBytes(32).toString('hex');
    db.sessions = db.sessions.filter(s=>new Date(s.expires)>new Date());
    db.sessions.push({tokenHash:tokenHash(token), staffId:me.id,
      expires:new Date(Date.now()+30*86400000).toISOString()});
    res.setHeader('Set-Cookie', `fa_session=${token}; HttpOnly; Path=/; Max-Age=${30*86400}; SameSite=Lax${process.env.RENDER?'; Secure':''}`);
    return {ok:true};
  },
  async logout(db, b, req, res, ctx){
    if (ctx) db.sessions = db.sessions.filter(s=>s!==ctx.sess);
    res.setHeader('Set-Cookie',`fa_session=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax${process.env.RENDER?'; Secure':''}`);
    return {ok:true};
  },
  async state(db, b, req, res, ctx){ return stateFor(db, ctx); },

  /* generic CRUD, company-scoped */
  async save(db, b, req, res, ctx){
    const {kind, item} = b; const cid = ctx.company.id;
    const coll = {staff:db.staff, trips:db.trips, expenses:db.expenses, vehicles:db.vehicles, leaves:db.leaves}[kind];
    if (!coll) throw err('Bad kind',400);
    guardWrite(ctx, kind, item, db);
    let rec = item.id ? coll.find(x=>x.id===item.id && x.companyId===cid) : null;
    if (item.id && !rec) throw err('Not found',404);
    const clean = sanitize(kind, item, ctx, db);
    if (rec){ Object.assign(rec, clean); }
    else { rec = {id:uid(), companyId:cid, createdAt:nowISO(), ...clean};
      if (kind==='staff'){ const s = newStaff(db, cid, {...clean, pin:item.pin}); rec = s; }
      else coll.push(rec); }
    if (kind==='staff' && item.pin) rec.pinHash = hashPin(item.pin);
    return {ok:true, id:rec.id};
  },
  async remove(db, b, req, res, ctx){
    const {kind, id} = b; const cid = ctx.company.id;
    const coll = {staff:db.staff, trips:db.trips, expenses:db.expenses, vehicles:db.vehicles, leaves:db.leaves}[kind];
    if (!coll) throw err('Bad kind',400);
    const rec = coll.find(x=>x.id===id && x.companyId===cid);
    if (!rec) throw err('Not found',404);
    guardWrite(ctx, kind, rec, db, true);
    if (kind==='staff' && (rec.id===ctx.me.id || rec.role==='Owner')) throw err('Cannot delete Owner or yourself',400);
    if (['Driver','Manager'].includes(ctx.me.role) && ctx.me.role!=='Admin' && kind!=='staff'){
      if ((ctx.me.deleteChances??2) <= 0) throw err('Delete chances finished. Call Admin.',403);
      ctx.me.deleteChances--;
    }
    coll.splice(coll.indexOf(rec),1);
    return {ok:true};
  },
  async approveTrip(db, b, req, res, ctx){
    const t = db.trips.find(x=>x.id===b.id && x.companyId===ctx.company.id);
    if (!t) throw err('Trip not found',404);
    if (!(ctx.me.role==='Admin' || ctx.me.canApprove || canEdit(ctx,'approve'))) throw err('No approve permission',403);
    if (t.rate != null) throw err('Already approved',400);
    const rate = Number(b.rate); if (!(rate>0)) throw err('Enter rate',400);
    t.rate = rate; if (b.customer!==undefined) t.customer = b.customer;
    if (b.paid!==undefined) t.paid = !!b.paid;
    return {ok:true};
  },
  async access(db, b, req, res, ctx){
    if (ctx.me.role!=='Admin') throw err('Only Admin can change access',403);
    const s = db.staff.find(x=>x.id===b.staffId && x.companyId===ctx.company.id);
    if (!s) throw err('Person not found',404);
    if (b.field==='active'){ if (s.id===ctx.me.id) throw err('Admin cannot deactivate themselves',400); s.active=!!b.value; }
    else if (b.field==='canApprove') s.canApprove=!!b.value;
    else if (b.field==='applies') s.applies[b.key]=!!b.value;
    else if (b.field==='dash'){ s.dash[b.key]=s.dash[b.key]||{see:false,edit:false}; s.dash[b.key][b.sub]=!!b.value; }
    else throw err('Bad field',400);
    return {ok:true};
  },
  async companiesSeen(db, b, req, res, ctx){
    if (!isAppOwner(ctx)) throw err('Not allowed',403);
    db.companies.forEach(c=>c.isNew=false); return {ok:true};
  },
  async activateCompany(db, b, req, res, ctx){
    if (!isAppOwner(ctx)) throw err('Not allowed',403);
    const co = db.companies.find(c=>c.id===b.companyId);
    if (!co || co.isFirst) throw err('Company not found',404);
    if (b.plan==='lifetime'){ co.plan='lifetime'; }
    else if (b.plan==='off'){ co.plan='demo'; co.demoEnds=new Date(Date.now()-1000).toISOString(); }
    else { const months = b.plan==='year'?12:1;
      const base = Math.max(Date.now(), co.plan==='active'&&co.paidUntil?new Date(co.paidUntil):0);
      co.plan='active'; co.paidUntil=new Date(base+months*30*86400000).toISOString(); }
    co.isNew=false; return {ok:true, plan:planOf(co)};
  },
  async setContact(db, b, req, res, ctx){
    if (ctx.me.role!=='Admin') throw err('Only Admin',403);
    ctx.company.contact = String(b.contact||''); return {ok:true};
  },
  async changePin(db, b, req, res, ctx){
    if (!checkPin(b.oldPin, ctx.me.pinHash)) throw err('Wrong current PIN',401);
    if (String(b.newPin||'').length<4) throw err('PIN must be at least 4 digits',400);
    ctx.me.pinHash = hashPin(b.newPin); return {ok:true};
  },
};
function err(msg, code){ const e=new Error(msg); e.code=code||400; return e; }

function guardWrite(ctx, kind, item, db, isDelete){
  const me = ctx.me;
  if (planOf(ctx.company).status==='expired' && !isAppOwner(ctx)) throw err('Demo/plan expired. Contact FleetAccount to activate (AED 99/month).',402);
  if (me.role==='Admin') return;
  if (kind==='staff'){ if (!canEdit(ctx,'salary') && !canEdit(ctx,'drivers')) throw err('No permission',403); return; }
  if (kind==='vehicles'){ if (!canEdit(ctx,'vehicles')) throw err('Only Admin can add/edit vehicles',403); return; }
  if (kind==='trips'){
    if (me.role==='Driver'){
      if (!me.applies?.trip) throw err('Trip not allowed for you',403);
      if (isDelete || item.id){
        const t = db.trips.find(x=>x.id===item.id);
        if (!t || t.driverId!==me.id) throw err('Not your trip',403);
        if (t.rate!=null) throw err('Rate already set. Ask Admin.',403);
      }
      return;
    }
    if (canEdit(ctx,'trip') || me.canApprove) return;
    throw err('No permission',403);
  }
  if (kind==='expenses'){
    if (me.role==='Driver'){
      if (!['fuel','maintenance','salik','parking'].includes(item.type)) throw err('Driver can add fuel/maintenance/Salik/parking only',403);
      if (item.id){ const e=db.expenses.find(x=>x.id===item.id); if(!e||e.personId!==me.id) throw err('Not your entry',403); }
      return;
    }
    const map={fuel:'fuel',labour:'labour',night:'labour',fine:'fine',visa:'visa',ticket:'ticket',advance:'advance'};
    if (canEdit(ctx, map[item.type]||'expense')) return;
    throw err('No permission',403);
  }
  if (kind==='leaves') return;
}
function sanitize(kind, item, ctx, db){
  const s = (v,n)=>String(v??'').slice(0,n||200);
  const doc = v => (typeof v==='string' && v.startsWith('data:') && v.length<3_000_000) ? v : (v===''?'':undefined);
  if (kind==='staff'){
    const role = ROLES.includes(item.role)?item.role:'Driver';
    const out = {name:s(item.name,80), role, salary:Number(item.salary??SALARY[role]??0),
      passport:s(item.passport,20), visa:s(item.visa,20), licence:s(item.licence,20), vehicleId:s(item.vehicleId,40)};
    if (item.applies) out.applies = Object.fromEntries(APPLIES.map(k=>[k,!!item.applies[k]]));
    return out;
  }
  if (kind==='trips'){
    const out = {driverId: ctx.me.role==='Driver'?ctx.me.id:s(item.driverId,40),
      from:s(item.from,120), to:s(item.to,120), date:s(item.date,20), time:s(item.time,10),
      customer:s(item.customer,120), paid:!!item.paid};
    if (ctx.me.role!=='Driver' && item.rate!==undefined && item.rate!=='' && item.rate!==null) out.rate=Number(item.rate);
    else if (!item.id) out.rate=null;
    const p=doc(item.photo); if(p!==undefined) out.photo=p;
    const drv = db.staff.find(x=>x.id===out.driverId && x.companyId===ctx.company.id);
    if (drv && drv.applies && !drv.applies.trip && ctx.me.role!=='Driver') throw err('Trip not ticked for this person',400);
    return out;
  }
  if (kind==='expenses'){
    const out = {type:s(item.type,30), personId: ctx.me.role==='Driver'?ctx.me.id:s(item.personId,40),
      vehicleId:s(item.vehicleId,40), amount:Number(item.amount||0), date:s(item.date,20),
      note:s(item.note,200), paidAmount:Number(item.paidAmount||0),
      km:Number(item.km||0), litres:Number(item.litres||0)};
    const p=doc(item.photo); if(p!==undefined) out.photo=p;
    return out;
  }
  if (kind==='vehicles'){
    const out = {number:s(item.number,40), type:s(item.type,30)||'Truck', driverId:s(item.driverId,40),
      mulkiya:s(item.mulkiya,20), insurance:s(item.insurance,20), service:s(item.service,20),
      serviceKm:Number(item.serviceKm||0)};
    const a=doc(item.mulkiyaDoc); if(a!==undefined) out.mulkiyaDoc=a;
    const b2=doc(item.insuranceDoc); if(b2!==undefined) out.insuranceDoc=b2;
    return out;
  }
  if (kind==='leaves') return {personId: ctx.me.role==='Driver'?ctx.me.id:s(item.personId,40), date:s(item.date,20)};
  return {};
}

/* ---------------- Excel (SpreadsheetML, opens in Excel) ---------------- */
function xls(sheets){
  const esc = v => String(v??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  let out = '<?xml version="1.0"?><?mso-application progid="Excel.Sheet"?>' +
    '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">';
  for (const [name, rows] of sheets){
    out += `<Worksheet ss:Name="${esc(name).slice(0,31)}"><Table>`;
    for (const r of rows) out += '<Row>' + r.map(c =>
      `<Cell><Data ss:Type="${typeof c==='number'?'Number':'String'}">${esc(c)}</Data></Cell>`).join('') + '</Row>';
    out += '</Table></Worksheet>';
  }
  return out + '</Workbook>';
}
function report(db, ctx, type, month, date){
  if (ctx.me.role==='Driver') throw err('No reports for Driver',403);
  const cid = ctx.company.id;
  const name = id => db.staff.find(s=>s.id===id)?.name || '';
  const inPeriod = d => type==='daily' ? (!date || d===date) : (!month || (d||'').startsWith(month));
  const trips = db.trips.filter(t=>t.companyId===cid && inPeriod(t.date));
  const exps = db.expenses.filter(e=>e.companyId===cid && inPeriod(e.date));
  const staff = db.staff.filter(s=>s.companyId===cid);
  const vehicles = db.vehicles.filter(v=>v.companyId===cid);
  const sheets = [];
  if (type==='salary'){
    sheets.push(['Salary Slip', [['Name','Role','Salary','Fine','Advance','Balance'],
      ...staff.map(s=>{ const fine=exps.filter(e=>e.type==='fine'&&e.personId===s.id).reduce((a,e)=>a+Math.max(0,e.amount-(e.paidAmount||0)),0);
        const adv=exps.filter(e=>e.type==='advance'&&e.personId===s.id).reduce((a,e)=>a+e.amount,0);
        return [s.name,s.role,s.salary,fine,adv,s.salary-fine-adv]; })]]);
  } else {
    sheets.push(['Trips', [['Date','Driver','From','To','Customer','Rate','Paid'],
      ...trips.map(t=>[t.date,name(t.driverId),t.from,t.to,t.customer||'',t.rate??'Rate pending',t.paid?'Paid':'Pending'])]]);
    sheets.push(['Expenses', [['Date','Type','Person','Amount','Note'],
      ...exps.map(e=>[e.date,e.type,name(e.personId),e.amount,e.note||''])]]);
    sheets.push(['Staff', [['Name','Role','Salary','Passport','Visa','Licence'],
      ...staff.map(s=>[s.name,s.role,s.salary,s.passport,s.visa,s.licence])]]);
    sheets.push(['Vehicles', [['Number','Type','Driver','Mulkiya','Insurance','Service'],
      ...vehicles.map(v=>[v.number,v.type,name(v.driverId),v.mulkiya,v.insurance,v.service])]]);
    const alerts=[['Item','Name','Expiry','Days left']];
    const days=d=>d?Math.ceil((new Date(d)-Date.now())/86400000):'';
    staff.forEach(s=>['passport','visa','licence'].forEach(k=>{ if(s[k]&&days(s[k])<=60) alerts.push([k,s.name,s[k],days(s[k])]); }));
    vehicles.forEach(v=>['mulkiya','insurance','service'].forEach(k=>{ if(v[k]&&days(v[k])<=60) alerts.push([k,v.number,v[k],days(v[k])]); }));
    sheets.push(['Expiry Alerts', alerts]);
  }
  return xls(sheets);
}

/* ---------------- http ---------------- */
const MIME={'.html':'text/html','.js':'text/javascript','.css':'text/css','.png':'image/png','.svg':'image/svg+xml','.ico':'image/x-icon'};
function sendJson(res, code, obj){ res.writeHead(code,{'Content-Type':'application/json'}); res.end(JSON.stringify(obj)); }
function readBody(req){ return new Promise((resolve,reject)=>{ let size=0; const chunks=[];
  req.on('data',c=>{ size+=c.length; if(size>8_000_000){ reject(err('File too large (max ~2MB document)',413)); req.destroy(); } chunks.push(c); });
  req.on('end',()=>{ try{ resolve(chunks.length?JSON.parse(Buffer.concat(chunks).toString()):{}); }catch(e){ reject(err('Bad request',400)); } });
  req.on('error',reject); }); }

const server = http.createServer((req,res)=>{
  const url = new URL(req.url, 'http://x');
  if (url.pathname==='/healthz'){ res.writeHead(200); return res.end('ok'); }
  if (url.pathname.startsWith('/api/')){
    withDb(async ()=>{
      const db = await loadDb();
      try {
        const action = url.pathname.slice(5);
        if (action==='status'){ return sendJson(res,200,{setup:db.companies.length>0, persistent:!!process.env.DATABASE_URL}); }
        const ctx = auth(db, req);
        const open = ['setup','register','login'].includes(action);
        if (!open && !ctx) return sendJson(res,401,{error:'Please login'});
        if (action==='report'){
          const body = await readBody(req);
          const data = report(db, ctx, body.type, body.month, body.date);
          res.writeHead(200,{'Content-Type':'application/vnd.ms-excel',
            'Content-Disposition':`attachment; filename="FleetAccount-${body.type||'report'}-${body.type==='daily'?(body.date||body.month||'today'):(body.month||'all')}.xls"`});
          return res.end(data);
        }
        if (!ACTIONS[action]) return sendJson(res,404,{error:'Not found'});
        const body = req.method==='POST' ? await readBody(req) : {};
        const result = await ACTIONS[action](db, body, req, res, ctx);
        await saveDb(db);
        sendJson(res,200,result);
      } catch(e){ sendJson(res, e.code||500, {error:e.message||'Server error'}); }
    }).catch(e=>{ try{sendJson(res,500,{error:'Server error'});}catch(_){} console.error(e); });
    return;
  }
  /* static */
  let file = url.pathname==='/' ? 'index.html' : url.pathname.slice(1);
  if (!/^[a-zA-Z0-9._-]+$/.test(file)) file='index.html';
  const fp = path.join(__dirname,'public',file);
  fs.readFile(fp,(e,data)=>{
    if (e){
      if (path.extname(fp) && path.extname(fp) !== '.html') {
        res.writeHead(404,{'Content-Type':'text/plain'}); return res.end('Not found');
      }
      fs.readFile(path.join(__dirname,'public','index.html'),(e2,d2)=>{
        res.writeHead(e2?404:200,{'Content-Type':'text/html'}); res.end(d2||'Not found'); }); return; }
    res.writeHead(200,{'Content-Type':MIME[path.extname(fp)]||'application/octet-stream',
      'Cache-Control':'no-cache'}); res.end(data);
  });
});
initDb().then(()=>server.listen(PORT,()=>console.log('FleetAccount listening on',PORT)))
  .catch(e=>{ console.error('DB init failed',e); process.exit(1); });
