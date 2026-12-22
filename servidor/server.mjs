// Servidor: recibe los pedidos, los guarda en una cola y se los da a la placa cuando pregunta.
import http from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';

const DEMO = readFileSync(new URL('./demo.html', import.meta.url));
const NEGOCIO = process.env.NEGOCIO || 'Bar Demo';
const CIUDAD = process.env.CIUDAD || '';
const CARTA = { clasica: ['Clásica', 9.5], especial: ['Especial', 11], bacon: ['Bacon', 11.5], nachos: ['Nachos', 8] };
let pedidoNum = 100;
let copias = 1;   // copias de cada pedido (van en un solo trabajo, con corte entre ellas). Se cambia con POST /copias?n=1
let cols = 48;   // letras por linea: 48 = papel de 80 mm (algunas 42), 32 = papel de 58 mm. Se cambia en caliente con POST /ancho?cols=32

const PIN = process.env.PIN || '';
const BRIDGE_KEY = process.env.BRIDGE_KEY || '';
const PORT = Number(process.env.PORT || 8080);
const API_KEY = process.env.API_KEY || '';   // clave para la web del bar (entrada /api/v1/pedidos)
if (!PIN || !BRIDGE_KEY) { console.error('Faltan PIN o BRIDGE_KEY'); process.exit(1); }

const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };

// Trabajos: id -> { id, bytes(Buffer), at, state: pendiente|enviado|impreso|error, label, sentAt, tries }
// Se guardan en disco (en producción, un volumen persistente) para no perder nada si el servidor se reinicia.
const DATA_DIR = process.env.DATA_DIR || './datos';
const STATE = DATA_DIR + '/estado.json';
const LEASE_MS = Number(process.env.LEASE_MS || 120000);     // si la placa no confirma en 2 min, el ticket vuelve a la cola
const KEEP_MS = 3 * 86400000; // los tickets terminados se borran a los 3 dias
const jobs = new Map();
let waiters = [];            // puentes esperando en long-poll
let saveT = null;
function save() {
  if (saveT) return;
  saveT = setTimeout(() => {
    saveT = null;
    try {
      mkdirSync(DATA_DIR, { recursive: true });
      const out = { pedidoNum, cols, copias, jobs: [...jobs.values()].map(j => ({ ...j, bytes: j.bytes.toString('base64') })) };
      writeFileSync(STATE + '.tmp', JSON.stringify(out)); renameSync(STATE + '.tmp', STATE);
    } catch (e) { console.error('No pude guardar el estado:', e.message); }
  }, 200);
}
function load() {
  try {
    if (!existsSync(STATE)) return;
    const d = JSON.parse(readFileSync(STATE, 'utf8'));
    pedidoNum = d.pedidoNum || pedidoNum;
    cols = d.cols || cols;
    copias = d.copias || copias;
    for (const j of d.jobs || []) jobs.set(j.id, { ...j, bytes: Buffer.from(j.bytes, 'base64'), state: j.state === 'enviado' ? 'pendiente' : j.state });
    console.log('Estado cargado:', jobs.size, 'tickets,', pending().length, 'pendientes');
  } catch (e) { console.error('No pude leer el estado:', e.message); }
}
const pending = () => [...jobs.values()].filter(j => j.state === 'pendiente').sort((a, b) => a.at - b.at);
function housekeeping() {
  const now = Date.now(); let ch = false;
  for (const j of jobs.values()) {
    if (j.state === 'enviado' && now - j.sentAt > LEASE_MS) { j.state = 'pendiente'; ch = true; console.log('Sin confirmar, vuelve a la cola:', j.label); }
    if ((j.state === 'impreso' || j.state === 'error') && now - j.at > KEEP_MS) { jobs.delete(j.id); ch = true; }
  }
  if (ch) { save(); flush(); }
}
function flush() { while (waiters.length) { const p = pending(); if (!p.length) return; waiters.shift()(p[0]); } }
let lastBridge = 0;
let bridge = { imp: 1, v: 0 };   // imp: 0 sin impresora, 1 lista, 2 sin papel
const FW_DIR = new URL('./fw/', import.meta.url);
let fails = 0;

const CP858 = {'á':0xA0,'í':0xA1,'ó':0xA2,'ú':0xA3,'ñ':0xA4,'Ñ':0xA5,'é':0x82,'è':0x8A,'à':0x85,'ü':0x81,'ç':0x87,'Á':0xB5,'É':0x90,'Í':0xD6,'Ó':0xE0,'Ú':0xE9,'¿':0xA8,'¡':0xAD,'€':0xD5,'ª':0xA6,'º':0xA7};
const enc = s => Buffer.from([...s].map(c => c.charCodeAt(0) < 128 ? c.charCodeAt(0) : (CP858[c] ?? 0x3F)));

function ticket({ title, text, big }) {
  const p = [Buffer.from([0x1B,0x40, 0x1B,0x74,0x13])];
  if (title) p.push(Buffer.from([0x1B,0x61,1, 0x1B,0x45,1, 0x1D,0x21,0x11]), enc(title + '\n'), Buffer.from([0x1D,0x21,0, 0x1B,0x45,0, 0x1B,0x61,0]));
  p.push(Buffer.from([0x1D,0x21, big ? 0x01 : 0x00]), enc(text + '\n'), Buffer.from([0x1D,0x21,0]));
  const d = new Date().toLocaleString('es-ES', { timeZone: 'Europe/Madrid' });
  p.push(Buffer.from([0x1B,0x61,1]), enc('\n' + d + '\n'), Buffer.from([0x1B,0x61,0, 0x1B,0x64,4, 0x1D,0x56,0x42,0x00]));
  return Buffer.concat(p);
}

const eur = x => x.toFixed(2).replace('.', ',');
const fila = (a, b) => a + ' '.repeat(Math.max(1, cols - a.length - b.length)) + b;
const C = (...b) => Buffer.from(b);
function ticketPedido({ num, modo, nombre, tel, notas, lineas, total }) {
  const sep = '-'.repeat(cols) + '\n';
  const d = new Date().toLocaleString('es-ES', { timeZone: 'Europe/Madrid', dateStyle: 'short', timeStyle: 'short' });
  const p = [C(0x1B,0x40, 0x1B,0x74,0x13)];
  p.push(C(0x1B,0x61,1, 0x1B,0x45,1, 0x1D,0x21,0x11), enc(NEGOCIO.toUpperCase() + '\n'), C(0x1D,0x21,0, 0x1B,0x45,0), enc(CIUDAD ? CIUDAD + '\n' : ''), C(0x1B,0x61,0));
  p.push(enc(sep + 'Pedido N. ' + num + '\n' + d + '\n' + sep));
  if (modo) p.push(C(0x1B,0x45,1, 0x1D,0x21,0x01), enc(modo.toUpperCase() + '\n'), C(0x1D,0x21,0, 0x1B,0x45,0));
  if (modo || nombre || tel) p.push(enc((nombre ? nombre + '\n' : '') + (tel ? tel + '\n' : '') + sep));
  p.push(C(0x1B,0x45,1), enc(lineas.map(l => fila(l.q + ' x ' + l.n, eur(l.t))).join('\n') + '\n'), C(0x1B,0x45,0));
  p.push(enc(sep), C(0x1B,0x45,1), enc(fila('TOTAL', eur(total) + ' EUR') + '\n'), C(0x1B,0x45,0), enc(''));
  if (notas) p.push(enc(sep + 'NOTAS: ' + notas + '\n'));
  p.push(enc(sep), C(0x1B,0x61,1), enc('Gracias\n'), C(0x1B,0x61,0, 0x1B,0x64,4, 0x1D,0x56,0x42,0x00));
  return Buffer.concat(p);
}
// Ticket para pedidos que llegan de la web del bar
function ticketApi({ numero, mesa, platos, total }) {
  const sep = '-'.repeat(cols) + '\n';
  const d = new Date().toLocaleString('es-ES', { timeZone: 'Europe/Madrid', dateStyle: 'short', timeStyle: 'short' });
  const p = [C(0x1B,0x40, 0x1B,0x74,0x13)];
  p.push(C(0x1B,0x61,1, 0x1B,0x45,1, 0x1D,0x21,0x11), enc(NEGOCIO.toUpperCase() + '\n'), C(0x1D,0x21,0, 0x1B,0x45,0), enc(CIUDAD ? CIUDAD + '\n' : ''), C(0x1B,0x61,0));
  p.push(enc(sep + 'Pedido N. ' + numero + '\n' + d + '\n' + sep));
  if (mesa) p.push(C(0x1B,0x45,1, 0x1D,0x21,0x11), enc((/^para llevar$/i.test(mesa) ? 'PARA LLEVAR' : 'MESA ' + mesa) + '\n'), C(0x1D,0x21,0, 0x1B,0x45,0), enc(sep));
  for (const l of platos) {
    p.push(C(0x1B,0x45,1), enc(l.precio != null ? fila(l.cantidad + ' x ' + l.nombre, eur(l.cantidad * l.precio)) : l.cantidad + ' x ' + l.nombre), enc('\n'), C(0x1B,0x45,0));
    if (l.notas) p.push(enc('   > ' + l.notas + '\n'));
  }
  if (total != null) p.push(enc(sep), C(0x1B,0x45,1), enc(fila('TOTAL', eur(total) + ' EUR') + '\n'), C(0x1B,0x45,0));
  p.push(enc(sep), C(0x1B,0x61,1), enc('Gracias\n'), C(0x1B,0x61,0, 0x1B,0x64,4, 0x1D,0x56,0x42,0x00));
  return Buffer.concat(p);
}
let apiHits = [];
const conCopias = b => Buffer.concat(Array(copias).fill(b));
function encolar(bytes, label = 'texto', ext = '') {
  const job = { id: randomUUID(), bytes, at: Date.now(), state: 'pendiente', label, sentAt: 0, tries: 0, ext };
  jobs.set(job.id, job); save(); flush();
  return job.id;
}

const page = `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Imprimir ticket</title>
<style>body{font:18px system-ui;margin:0;padding:20px;max-width:480px;margin:auto}h1{font-size:22px}
input,textarea,button{width:100%;box-sizing:border-box;font:inherit;padding:14px;margin:8px 0;border:1px solid #bbb;border-radius:10px}
button{background:#111;color:#fff;border:0;font-weight:700}label{display:block;margin:6px 0}label input{width:auto;margin-right:8px}
#msg,#st{margin-top:12px;font-weight:600}</style>
<h1>🖨️ Imprimir ticket</h1><div id="st">…</div>
<input id="pin" type="password" placeholder="PIN" autocomplete="off">
<input id="title" placeholder="Título (opcional)">
<textarea id="text" rows="7" placeholder="Escribe aquí lo que quieres imprimir"></textarea>
<label><input type="checkbox" id="big"> Letra grande</label>
<button id="go">Imprimir</button><div id="msg"></div>
<script>
const $=id=>document.getElementById(id);
$('pin').value=localStorage.pin||'';
async function st(){try{const j=await (await fetch('/status')).json();$('st').textContent=j.online?'🟢 Impresora conectada':'🔴 Impresora desconectada '}catch{}}
st();setInterval(st,10000);
$('go').onclick=async()=>{$('msg').textContent='Enviando…';
try{const r=await fetch('/print',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({pin:$('pin').value,title:$('title').value,text:$('text').value,big:$('big').checked})});
const j=await r.json();if(!r.ok){$('msg').textContent='❌ '+j.error;return}
localStorage.pin=$('pin').value;$('msg').textContent='⏳ En cola, esperando a la impresora…';
for(let i=0;i<40;i++){await new Promise(r=>setTimeout(r,1500));const s=await (await fetch('/job/'+j.id)).json();
if(s.state==='impreso'){$('msg').textContent='✅ Impreso';return}if(s.state==='error'){$('msg').textContent='❌ La impresora dio error';return}}
$('msg').textContent='⏳ Sigue en cola: saldrá cuando la impresora se conecte';}catch(e){$('msg').textContent='❌ '+e.message}}
</script></html>`;

const json = (res, code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
const readBody = async req => { let b = ''; for await (const c of req) { b += c; if (b.length > 20000) throw new Error('Demasiado largo'); } return b; };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(page); }
    if (req.method === 'GET' && url.pathname === '/status') {
      const on = Date.now() - lastBridge < 45000;
      return json(res, 200, { online: on && bridge.imp === 1, placa: on, impresora: on && bridge.imp !== 0, papel: !(on && bridge.imp === 2), queued: pending().length });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/job/')) return json(res, 200, { state: jobs.get(url.pathname.slice(5))?.state || 'desconocido', online: Date.now() - lastBridge < 45000 && bridge.imp === 1 });

    if (req.method === 'GET' && url.pathname === '/demo') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); return res.end(DEMO); }
    if (req.method === 'POST' && url.pathname === '/order') {
      if (fails > 10) return json(res, 429, { error: 'Demasiados intentos, espera un minuto' });
      const j = JSON.parse(await readBody(req));
      if (!same(j.pin ?? '', PIN)) { fails++; setTimeout(() => fails--, 60000); return json(res, 401, { error: 'Código incorrecto' }); }
      const lineas = (Array.isArray(j.items) ? j.items : []).filter(i => CARTA[i.id]).map(i => { const q = Math.min(20, Math.max(0, Math.floor(Number(i.q) || 0))); return { n: CARTA[i.id][0], q, t: q * CARTA[i.id][1] }; }).filter(l => l.q > 0);
      if (!lineas.length) return json(res, 400, { error: 'El pedido está vacío' });
      if (pending().length >= 100) return json(res, 429, { error: 'Hay demasiados tickets en cola' });
      const num = ++pedidoNum;
      const clean = (v, n) => String(v || '').replace(/[\r\n]+/g, ' ').trim().slice(0, n);
      const id = encolar(conCopias(ticketPedido({ num, modo: j.modo === 'En el local' ? 'En el local' : j.modo === 'Recoger' ? 'Recoger' : '', nombre: clean(j.nombre, 30), tel: clean(j.tel, 20), notas: clean(j.notas, 200), lineas, total: lineas.reduce((a, l) => a + l.t, 0) })), 'Pedido ' + num + ': ' + lineas.map(l => l.q + ' ' + l.n).join(', '));
      return json(res, 200, { ok: true, id, num });
    }

    if (req.method === 'POST' && url.pathname === '/print') {
      if (fails > 10) return json(res, 429, { error: 'Demasiados intentos, espera un minuto' });
      const j = JSON.parse(await readBody(req));
      if (!same(j.pin ?? '', PIN)) { fails++; setTimeout(() => fails--, 60000); return json(res, 401, { error: 'PIN incorrecto' }); }
      const text = String(j.text || '').slice(0, 2000), title = String(j.title || '').slice(0, 60);
      if (!text.trim() && !title.trim()) return json(res, 400, { error: 'Escribe algo' });
      if (pending().length >= 100) return json(res, 429, { error: 'Hay demasiados tickets en cola' });
      const id = encolar(ticket({ title, text, big: !!j.big }), 'Texto: ' + (title || text).slice(0, 30));
      return json(res, 200, { ok: true, id });
    }


    // --- Entrada para la web del bar ---
    if (url.pathname.startsWith('/api/v1/')) {
      const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const claveOk = API_KEY && same(tok, API_KEY);
      res.on('finish', () => console.log('API', req.method, url.pathname, res.statusCode));
      if (!claveOk) return json(res, 401, { error: 'Clave incorrecta' });
      const online = Date.now() - lastBridge < 45000;
      if (req.method === 'GET' && url.pathname === '/api/v1/impresora') return json(res, 200, { conectada: online && bridge.imp !== 0, papel: !(online && bridge.imp === 2), lista: online && bridge.imp === 1, en_cola: pending().length });
      if (req.method === 'GET' && url.pathname.startsWith('/api/v1/pedidos/')) {
        const n = decodeURIComponent(url.pathname.slice(16));
        const j = [...jobs.values()].find(x => x.ext === n);
        if (!j) return json(res, 404, { error: 'No existe ese pedido' });
        return json(res, 200, { numero: n, estado: j.state === 'enviado' ? 'pendiente' : j.state });
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/pedidos') {
        const now = Date.now(); apiHits = apiHits.filter(t => now - t < 60000);
        if (apiHits.length >= 60) return json(res, 429, { error: 'Demasiados pedidos en un minuto' });
        apiHits.push(now);
        let j; try { j = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: 'JSON no válido' }); }
        const clean = (v, n) => String(v ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, n);
        const numero = clean(j.numero, 20);
        if (!numero) return json(res, 400, { error: 'Falta "numero"' });
        const prev = [...jobs.values()].find(x => x.ext === numero);
        if (prev) return json(res, 200, { recibido: true, numero, duplicado: true, estado: prev.state === 'enviado' ? 'pendiente' : prev.state });
        if (!Array.isArray(j.platos) || !j.platos.length) return json(res, 400, { error: 'Falta "platos"' });
        const platos = [];
        for (const x of j.platos.slice(0, 50)) {
          const nombre = clean(x?.nombre, 40), cantidad = Math.floor(Number(x?.cantidad));
          if (!nombre || !(cantidad >= 1 && cantidad <= 99)) return json(res, 400, { error: 'Cada plato necesita "nombre" y "cantidad" (1-99)' });
          const precio = x.precio == null || x.precio === '' ? null : Number(x.precio);
          if (precio != null && !(precio >= 0 && precio < 10000)) return json(res, 400, { error: 'Precio no válido en ' + nombre });
          platos.push({ nombre, cantidad, precio, notas: clean(x.notas, 120) });
        }
        const total = j.total == null || j.total === '' ? null : Number(j.total);
        if (total != null && !(total >= 0 && total < 100000)) return json(res, 400, { error: '"total" no válido' });
        if (pending().length >= 100) return json(res, 503, { error: 'Hay demasiados tickets en cola, reintenta luego' });
        encolar(conCopias(ticketApi({ numero, mesa: clean(j.mesa, 20), platos, total })), 'Web ' + numero + ': ' + platos.map(l => l.cantidad + ' ' + l.nombre).join(', '), numero);
        return json(res, 200, { recibido: true, numero, duplicado: false, estado: 'pendiente' });
      }
      return json(res, 404, { error: 'No existe' });
    }

    // --- Puente (la placa ESP32) ---
    if (req.method === 'POST' && url.pathname === '/copias') {
      if (!same(req.headers['x-bridge-key'] ?? '', BRIDGE_KEY)) return json(res, 401, { error: 'no' });
      const n = Number(url.searchParams.get('n'));
      if (![1, 2, 3].includes(n)) return json(res, 400, { error: 'n debe ser 1, 2 o 3' });
      copias = n; save();
      return json(res, 200, { ok: true, copias });
    }
    if (req.method === 'POST' && url.pathname === '/ancho') {
      if (!same(req.headers['x-bridge-key'] ?? '', BRIDGE_KEY)) return json(res, 401, { error: 'no' });
      const n = Number(url.searchParams.get('cols'));
      if (![32, 42, 48].includes(n)) return json(res, 400, { error: 'cols debe ser 32, 42 o 48' });
      cols = n; save();
      return json(res, 200, { ok: true, cols });
    }
    if (url.pathname === '/recent') {
      if (!same(req.headers['x-bridge-key'] ?? '', BRIDGE_KEY)) return json(res, 401, { error: 'no' });
      return json(res, 200, [...jobs.values()].sort((a, b) => a.at - b.at).slice(-30).map(r => ({ hora: new Date(r.at).toLocaleString('es-ES', { timeZone: 'Europe/Madrid' }), que: r.label, estado: r.state, intentos: r.tries })));
    }
    if (url.pathname === '/fw/version' || url.pathname === '/fw/bin') {
      if (!same(req.headers['x-bridge-key'] ?? '', BRIDGE_KEY)) return json(res, 401, { error: 'no' });
      try {
        if (url.pathname === '/fw/version') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end(readFileSync(new URL('version.txt', FW_DIR), 'utf8').trim()); }
        const bin = readFileSync(new URL('firmware.bin', FW_DIR));
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bin.length }); return res.end(bin);
      } catch { res.writeHead(404); return res.end(); }
    }
    if (url.pathname === '/next' || url.pathname.startsWith('/done/')) {
      if (!same(req.headers['x-bridge-key'] ?? '', BRIDGE_KEY)) return json(res, 401, { error: 'no' });
      lastBridge = Date.now();
      if (url.pathname.startsWith('/done/')) {
        const j = jobs.get(url.pathname.slice(6));
        if (j && j.state !== 'impreso') {
          if (url.searchParams.get('ok') === '0') j.state = j.tries >= 5 ? 'error' : 'pendiente';   // fallo al imprimir: se reintenta
          else j.state = 'impreso';
          save(); flush();
        }
        return json(res, 200, { ok: true });
      }
      if (url.searchParams.has('imp')) bridge = { imp: Number(url.searchParams.get('imp')), v: Number(url.searchParams.get('v') || 0) };
      if (url.searchParams.has('imp') && bridge.imp !== 1) {
        const wait = Math.min(Number(url.searchParams.get('wait') || 10), 25) * 1000;
        const t = setTimeout(() => { lastBridge = Date.now(); res.writeHead(204); res.end(); }, wait);
        res.on('close', () => clearTimeout(t));
        return;
      }
      const give = job => { job.state = 'enviado'; job.sentAt = Date.now(); job.tries++; save(); res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': job.bytes.length, 'x-job-id': job.id }); res.end(job.bytes); };
      const p = pending();
      if (p.length) return give(p[0]);
      const wait = Math.min(Number(url.searchParams.get('wait') || 25), 25) * 1000;
      let done = false;
      const w = job => { done = true; clearTimeout(t); lastBridge = Date.now(); give(job); };
      const t = setTimeout(() => { done = true; waiters = waiters.filter(x => x !== w); lastBridge = Date.now(); res.writeHead(204); res.end(); }, wait);
      res.on('close', () => { if (!done) { done = true; clearTimeout(t); waiters = waiters.filter(x => x !== w); } });
      waiters.push(w);
      return;
    }
    res.writeHead(404); res.end();
  } catch (e) { json(res, 400, { error: e.message }); }
}).listen(PORT, '0.0.0.0', () => console.log('Servidor listo en ' + PORT));
load();
setInterval(housekeeping, 10000);
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { try { mkdirSync(DATA_DIR, { recursive: true }); const out = { pedidoNum, cols, copias, jobs: [...jobs.values()].map(j => ({ ...j, bytes: j.bytes.toString('base64') })) }; writeFileSync(STATE, JSON.stringify(out)); } catch {} process.exit(0); });
