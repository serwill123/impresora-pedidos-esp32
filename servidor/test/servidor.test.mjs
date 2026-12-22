import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 18080, U = `http://127.0.0.1:${PORT}`;
const dir = mkdtempSync(join(tmpdir(), 'impresora-'));
const placa = { 'x-bridge-key': 'placa' }, web = { authorization: 'Bearer web' };
let proc;

async function arrancar() {
  proc = spawn(process.execPath, [new URL('../server.mjs', import.meta.url).pathname.replace(/^\/([A-Z]:)/i, '$1')], {
    env: { ...process.env, PORT, DATA_DIR: dir, PIN: 'pin', BRIDGE_KEY: 'placa', API_KEY: 'web', LEASE_MS: '1000', NEGOCIO: 'Bar Demo' }, stdio: 'ignore' });
  for (let i = 0; i < 50; i++) { try { await fetch(U + '/status'); return; } catch { await new Promise(r => setTimeout(r, 100)); } }
  throw new Error('El servidor no arranca');
}
const parar = () => new Promise(r => { proc.once('exit', r); proc.kill(); });
const pedir = (numero, h = web) => fetch(U + '/api/v1/pedidos', { method: 'POST', headers: h, body: JSON.stringify({ numero, mesa: '5', platos: [{ nombre: 'Jamón', cantidad: 2, precio: 9.5 }], total: 19 }) });
const recoger = (wait = 1) => fetch(`${U}/next?wait=${wait}&imp=1`, { headers: placa });
const hecho = (id, ok = 1) => fetch(`${U}/done/${id}?ok=${ok}`, { method: 'POST', headers: placa });
const estado = async n => (await (await fetch(`${U}/api/v1/pedidos/${n}`, { headers: web })).json()).estado;

before(arrancar);
after(async () => { await parar(); rmSync(dir, { recursive: true, force: true }); });

test('un pedido llega a la placa y se confirma', async () => {
  assert.equal((await pedir('A1')).status, 200);
  const r = await recoger(), bytes = Buffer.from(await r.arrayBuffer());
  assert.equal(r.status, 200);
  assert.ok(bytes.includes('Pedido N. A1') && bytes.includes('MESA 5') && bytes.includes('BAR DEMO'));
  assert.ok(bytes.includes(Buffer.from([0x4a, 0x61, 0x6d, 0xa2, 0x6e])), 'la ó va en CP858');
  assert.equal(await estado('A1'), 'pendiente');
  await hecho(r.headers.get('x-job-id'));
  assert.equal(await estado('A1'), 'impreso');
});

test('el mismo número dos veces da un solo ticket', async () => {
  assert.equal((await (await pedir('A2')).json()).duplicado, false);
  assert.equal((await (await pedir('A2')).json()).duplicado, true);
  const r = await recoger(); await r.arrayBuffer(); await hecho(r.headers.get('x-job-id'));
  assert.equal((await recoger()).status, 204);
});

test('sin clave correcta no entra nada', async () => {
  assert.equal((await pedir('A3', { authorization: 'Bearer mala' })).status, 401);
  assert.equal((await fetch(U + '/next')).status, 401);
});

test('la placa recibe el pedido al momento si ya estaba esperando', async () => {
  const espera = recoger(10); await new Promise(r => setTimeout(r, 300));
  const t = Date.now(); await pedir('A4');
  const r = await espera; await r.arrayBuffer();
  assert.ok(Date.now() - t < 1000);
  await hecho(r.headers.get('x-job-id'));
});

test('sin papel no se entrega el pedido: espera en la cola', async () => {
  await pedir('A5');
  assert.equal((await fetch(U + '/next?wait=1&imp=2', { headers: placa })).status, 204);
  assert.equal((await (await fetch(U + '/status')).json()).papel, false);
  const r = await recoger(); await r.arrayBuffer(); await hecho(r.headers.get('x-job-id'));
});

test('si la placa no confirma, el pedido vuelve a la cola', async () => {
  await pedir('A6');
  const a = await recoger(); await a.arrayBuffer();
  const b = await recoger(20); await b.arrayBuffer();
  assert.equal(b.headers.get('x-job-id'), a.headers.get('x-job-id'));
  await hecho(b.headers.get('x-job-id'));
});

test('los pedidos sobreviven a un reinicio del servidor', async () => {
  await pedir('A7'); await new Promise(r => setTimeout(r, 500));
  await parar(); await arrancar();
  const r = await recoger();
  assert.ok(Buffer.from(await r.arrayBuffer()).includes('Pedido N. A7'));
  await hecho(r.headers.get('x-job-id'));
});
