// Estudio del gremio: pagina + API para crear encargos y asignar cada uno a un taller (modelo).
// Sin dependencias: node estudio/server.js
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { correrEncargo } from './runner.js';

const sh = promisify(execFile);
const AQUI = path.dirname(fileURLToPath(import.meta.url));
const RAIZ = path.resolve(AQUI, '..');
// datos (encargos y sellos) pueden vivir en otro repo, p. ej. guild-model-pool
const GREMIO = path.resolve(process.env.GREMIO_DIR || RAIZ);
const PUERTO = Number(process.env.PORT || 8095);
const DIR_ENCARGOS = path.join(GREMIO, 'encargos');
const DIR_SELLOS = path.join(GREMIO, 'sellos');
const DIR_LOGS = path.join(AQUI, 'logs');

const leerJSON = async (p, defecto) => { try { return JSON.parse(await fs.readFile(p, 'utf8')); } catch { return defecto; } };
const escribirJSON = async (p, d) => { await fs.mkdir(path.dirname(p), { recursive: true }); await fs.writeFile(p, JSON.stringify(d, null, 2) + '\n'); };

const talleres = () => leerJSON(path.join(RAIZ, 'config', 'talleres.json'), []);
const proyectos = () => leerJSON(path.join(RAIZ, 'config', 'proyectos.json'), {});

async function todosLosEncargos() {
  const out = [];
  let dirs = [];
  try { dirs = await fs.readdir(DIR_ENCARGOS, { withFileTypes: true }); } catch { return out; }
  for (const d of dirs.filter((x) => x.isDirectory())) {
    for (const f of await fs.readdir(path.join(DIR_ENCARGOS, d.name))) {
      if (!f.endsWith('.json')) continue;
      const e = await leerJSON(path.join(DIR_ENCARGOS, d.name, f), null);
      if (e?.id) out.push(e);
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}
const rutaEncargo = (e) => path.join(DIR_ENCARGOS, e.proyecto, `${e.id}.json`);
async function buscarEncargo(id) { return (await todosLosEncargos()).find((e) => e.id === id); }

// ---- estado en memoria: trabajos en curso y clientes SSE ----
const ocupados = new Map();   // tallerId -> encargoId
const cancelar = new Set();   // encargoIds a cancelar
const clientes = new Set();

function emitir(evento) {
  const linea = `data: ${JSON.stringify(evento)}\n\n`;
  for (const c of clientes) c.write(linea);
}

async function enLinea(t) {
  try {
    const headers = {};
    if (t.apiKeyEnv && process.env[t.apiKeyEnv]) headers.Authorization = `Bearer ${process.env[t.apiKeyEnv]}`;
    const r = await fetch(`${t.url}/models`, { headers, signal: AbortSignal.timeout(2500) });
    return r.ok;
  } catch { return false; }
}

async function estado() {
  const ts = await talleres();
  const linea = await Promise.all(ts.map(enLinea));
  return {
    talleres: ts.map((t, i) => ({ id: t.id, modelo: t.modelo, ctx: t.ctx, nota: t.nota || '', enLinea: linea[i], ocupadoCon: ocupados.get(t.id) || null, acciones: (t.acciones || []).map((a) => a.nombre) })),
    proyectos: Object.keys(await proyectos()),
    encargos: await todosLosEncargos(),
  };
}

async function crearEncargo(body) {
  const ps = await proyectos();
  if (!ps[body.proyecto]) throw new Error(`proyecto desconocido: ${body.proyecto}`);
  const existentes = (await todosLosEncargos()).filter((e) => e.proyecto === body.proyecto);
  const n = existentes.reduce((m, e) => Math.max(m, Number(e.id.split('-').pop()) || 0), -1) + 1;
  const e = {
    id: `${body.proyecto}-${String(n).padStart(4, '0')}`,
    proyecto: body.proyecto,
    oficio: body.oficio || 'programador',
    titulo: (body.titulo || '').trim() || 'sin titulo',
    detalle: (body.detalle || '').trim(),
    prioridad: Number(body.prioridad || 2),
    depende_de: [],
    estado: 'pendiente',
    asignado: null,
    intentos: 0,
    max_intentos: 3,
    escalar_a: null,
  };
  await escribirJSON(rutaEncargo(e), e);
  return e;
}

async function correr(id, tallerId, maxPasos) {
  const e = await buscarEncargo(id);
  if (!e) throw new Error('encargo no encontrado');
  const t = (await talleres()).find((x) => x.id === tallerId);
  if (!t) throw new Error('taller no encontrado');
  if (ocupados.has(t.id)) throw new Error(`el taller ${t.id} esta ocupado con ${ocupados.get(t.id)}`);
  const repo = (await proyectos())[e.proyecto]?.repo;
  if (!repo) throw new Error(`proyecto sin repo configurado: ${e.proyecto}`);

  ocupados.set(t.id, e.id);
  Object.assign(e, { estado: 'en_curso', asignado: t.id, intentos: (e.intentos || 0) + 1 });
  await escribirJSON(rutaEncargo(e), e);
  await fs.mkdir(DIR_LOGS, { recursive: true });
  const archivoLog = path.join(DIR_LOGS, `${e.id}.jsonl`);
  await fs.writeFile(archivoLog, '');
  const inicio = Date.now();

  let cola = Promise.resolve(); // escrituras en orden
  const log = (ev) => {
    const full = { encargo: e.id, taller: t.id, t: new Date().toISOString(), ...ev };
    cola = cola.then(() => fs.appendFile(archivoLog, JSON.stringify(full) + '\n')).catch(() => {});
    emitir(full);
  };
  log({ tipo: 'inicio', texto: `${t.id} (${t.modelo}) toma ${e.id}: ${e.titulo}` });
  emitir({ tipo: 'refrescar' });

  (async () => {
    let r;
    try {
      r = await correrEncargo({ encargo: e, taller: t, repo, maxPasos: Number(maxPasos) || 40, log, cancelado: () => cancelar.has(e.id) });
    } catch (err) {
      r = { ok: false, motivo: err.message, pasos: 0, tokens: 0 };
      log({ tipo: 'error', texto: err.message });
    }
    let commit = null;
    if (r.ok) {
      try {
        // nunca commitear dependencias ni builds (exclusion local, no toca el repo)
        const excl = path.join(repo, '.git', 'info', 'exclude');
        const actual = await fs.readFile(excl, 'utf8').catch(() => '');
        const faltan = ['node_modules/', 'dist/', 'tools/shots/'].filter((x) => !actual.split('\n').includes(x));
        if (faltan.length) await fs.appendFile(excl, (actual.endsWith('\n') || !actual ? '' : '\n') + faltan.join('\n') + '\n');
        await sh('git', ['add', '-A'], { cwd: repo });
        const autor = ['-c', `user.name=${t.modelo}`, '-c', `user.email=${t.modelo}@gremio.local`];
        await sh('git', [...autor, 'commit', '-m', `[${e.oficio}] ${e.id}: ${e.titulo}`], { cwd: repo });
        commit = (await sh('git', ['rev-parse', '--short', 'HEAD'], { cwd: repo })).stdout.trim();
        log({ tipo: 'commit', texto: `commit ${commit} firmado por ${t.modelo}` });
      } catch (err) {
        log({ tipo: 'error', texto: `commit: ${(err.stderr || err.message).slice(0, 300)}` });
      }
    }
    const sello = {
      encargo: e.id, miembro: t.modelo, taller: t.id, oficio: e.oficio, metodo: 'runner-gremio',
      ok: r.ok, motivo: r.motivo || null, resumen: r.resumen || null, commit,
      pasos: r.pasos, tokens: r.tokens, costo_usd: 0,
      duracion_s: Math.round((Date.now() - inicio) / 1000), fecha: new Date().toISOString(),
    };
    await escribirJSON(path.join(DIR_SELLOS, `${e.id}.sello.json`), sello);
    const actual = (await buscarEncargo(e.id)) || e;
    Object.assign(actual, { estado: r.ok ? 'revision' : (cancelar.has(e.id) ? 'pendiente' : 'fallido') });
    await escribirJSON(rutaEncargo(actual), actual);
    cancelar.delete(e.id);
    ocupados.delete(t.id);
    log({ tipo: 'terminado', ok: r.ok, texto: r.ok ? `listo para revision (${r.pasos} pasos)` : `fallo: ${r.motivo}` });
    emitir({ tipo: 'refrescar' });
  })();
  return e;
}

// ---- HTTP ----
function json(res, code, data) { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); }
async function cuerpo(req) { let s = ''; for await (const c of req) s += c; return s ? JSON.parse(s) : {}; }

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(await fs.readFile(path.join(AQUI, 'public', 'index.html')));
    }
    if (req.method === 'GET' && p === '/api/estado') return json(res, 200, await estado());
    if (req.method === 'GET' && p === '/api/eventos') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': hola\n\n');
      clientes.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 20000);
      req.on('close', () => { clearInterval(ping); clientes.delete(res); });
      return;
    }
    if (req.method === 'POST' && p === '/api/encargos') return json(res, 200, await crearEncargo(await cuerpo(req)));

    const ma = p.match(/^\/api\/talleres\/([\w-]+)\/accion$/);
    if (ma && req.method === 'POST') {
      const b = await cuerpo(req);
      const t = (await talleres()).find((x) => x.id === ma[1]);
      const a = t?.acciones?.find((x) => x.nombre === b.nombre);
      if (!a) return json(res, 404, { error: 'accion no encontrada' });
      emitir({ tipo: 'accion', taller: t.id, t: new Date().toISOString(), texto: `${a.nombre}: ${a.cmd}` });
      try {
        const r = await sh('bash', ['-lc', a.cmd], { timeout: 60000 });
        const salida = (r.stdout + r.stderr).trim().slice(0, 1000);
        emitir({ tipo: 'accion', taller: t.id, t: new Date().toISOString(), texto: `ok ${a.nombre}${salida ? ': ' + salida : ''}` });
        return json(res, 200, { ok: true, salida });
      } catch (err) {
        const salida = ((err.stdout || '') + (err.stderr || err.message)).trim().slice(0, 1000);
        emitir({ tipo: 'accion', taller: t.id, t: new Date().toISOString(), texto: `fallo ${a.nombre}: ${salida}` });
        return json(res, 200, { ok: false, salida });
      }
    }

    const m = p.match(/^\/api\/encargos\/([\w-]+)\/(\w+)$/);
    if (m) {
      const [, id, accion] = m;
      if (req.method === 'GET' && accion === 'log') {
        const txt = await fs.readFile(path.join(DIR_LOGS, `${id}.jsonl`), 'utf8').catch(() => '');
        return json(res, 200, txt.split('\n').filter(Boolean).map((l) => JSON.parse(l)));
      }
      if (req.method === 'POST' && accion === 'correr') { const b = await cuerpo(req); return json(res, 200, await correr(id, b.taller, b.maxPasos)); }
      if (req.method === 'POST' && accion === 'cancelar') { cancelar.add(id); return json(res, 200, { ok: true }); }
      if (req.method === 'POST' && accion === 'estado') {
        const b = await cuerpo(req);
        const e = await buscarEncargo(id);
        if (!e) return json(res, 404, { error: 'no encontrado' });
        e.estado = b.estado;
        await escribirJSON(rutaEncargo(e), e);
        emitir({ tipo: 'refrescar' });
        return json(res, 200, e);
      }
    }
    json(res, 404, { error: 'no encontrado' });
  } catch (err) {
    json(res, 400, { error: err.message });
  }
}).listen(PUERTO, '0.0.0.0', () => console.log(`estudio del gremio en http://0.0.0.0:${PUERTO} · datos en ${GREMIO}`));
