// Estudio del gremio: pagina + API. Tu y yo orquestamos; los modelos hacen las partes.
// Sin dependencias: node estudio/server.js
import http from 'node:http';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { correrEncargo, correrTexto, correrPlan, correrImagen } from './runner.js';

const sh = promisify(execFile);
const AQUI = path.dirname(fileURLToPath(import.meta.url));
const RAIZ = path.resolve(AQUI, '..');
// datos (encargos y sellos) pueden vivir en otro repo, p. ej. guild-model-pool
const GREMIO = path.resolve(process.env.GREMIO_DIR || RAIZ);
const PUERTO = Number(process.env.PORT || 8095);
const DIR_ENCARGOS = path.join(GREMIO, 'encargos');
const DIR_SELLOS = path.join(GREMIO, 'sellos');
const DIR_LOGS = path.join(AQUI, 'logs');

// que tipo de trabajo hace cada oficio
const TIPO = { programador: 'codigo', modelador: 'codigo', qa: 'codigo', guionista: 'texto', sonidista: 'texto', productor: 'plan', ilustrador: 'imagen' };
const tipoDe = (e) => TIPO[e.oficio] || 'codigo';
const TALLER_PARA = { codigo: 'llm', texto: 'llm', plan: 'llm', imagen: 'a1111' };

const leerJSON = async (p, defecto) => { try { return JSON.parse(await fs.readFile(p, 'utf8')); } catch { return defecto; } };
const escribirJSON = async (p, d) => { await fs.mkdir(path.dirname(p), { recursive: true }); await fs.writeFile(p, JSON.stringify(d, null, 2) + '\n'); };

const talleres = async () => (await leerJSON(path.join(RAIZ, 'config', 'talleres.json'), [])).map((t) => ({ tipo: 'llm', ...t }));
const proyectos = () => leerJSON(path.join(RAIZ, 'config', 'proyectos.json'), {});
const modelos = () => leerJSON(path.join(RAIZ, 'config', 'modelos.json'), []);

async function todosLosEncargos() {
  const out = [];
  let dirs = [];
  try { dirs = await fs.readdir(DIR_ENCARGOS, { withFileTypes: true }); } catch { return out; }
  for (const d of dirs.filter((x) => x.isDirectory())) {
    for (const f of await fs.readdir(path.join(DIR_ENCARGOS, d.name))) {
      if (!f.endsWith('.json')) continue;
      const e = await leerJSON(path.join(DIR_ENCARGOS, d.name, f), null);
      if (e?.id) out.push({ ...e, tipo: tipoDe(e) });
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}
const rutaEncargo = (e) => path.join(DIR_ENCARGOS, e.proyecto, `${e.id}.json`);
async function buscarEncargo(id) { return (await todosLosEncargos()).find((e) => e.id === id); }
async function guardarEncargo(e) { const { tipo, ...resto } = e; await escribirJSON(rutaEncargo(e), resto); }

// ---- estado en memoria ----
const ocupados = new Map();   // gpu -> encargoId  (talleres que comparten GPU no corren a la vez)
const cancelar = new Set();
const clientes = new Set();
const gpuDe = (t) => t.gpu || t.id;

function emitir(evento) {
  const linea = `data: ${JSON.stringify(evento)}\n\n`;
  for (const c of clientes) c.write(linea);
}

// pregunta al taller si esta vivo y, si es llm, que modelo tiene cargado
async function sondear(t) {
  try {
    const headers = {};
    if (t.apiKeyEnv && process.env[t.apiKeyEnv]) headers.Authorization = `Bearer ${process.env[t.apiKeyEnv]}`;
    const url = t.tipo === 'a1111' ? `${t.url}/sdapi/v1/options` : `${t.url}/models`;
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(2500) });
    if (!r.ok) return { enLinea: false, cargado: null };
    const j = await r.json().catch(() => ({}));
    let cargado = null;
    if (t.tipo === 'a1111') cargado = j.sd_model_checkpoint || null;
    else {
      const ids = [...(j.data || []).map((m) => m.id), ...(j.models || []).map((m) => m.name || m.model)].filter(Boolean);
      cargado = ids[0] ? path.basename(String(ids[0])) : null;
    }
    return { enLinea: true, cargado };
  } catch { return { enLinea: false, cargado: null }; }
}

const coincide = (m, cargado) => !!(cargado && m.gguf && cargado.includes(path.basename(m.gguf)));

async function estado() {
  const ts = await talleres();
  const ms = await modelos();
  const sondeos = await Promise.all(ts.map(sondear));
  return {
    talleres: ts.map((t, i) => ({
      id: t.id, tipo: t.tipo, ctx: t.ctx, nota: t.nota || '', gpu: gpuDe(t),
      enLinea: sondeos[i].enLinea, cargado: sondeos[i].cargado, puedeCambiar: !!t.cargar,
      ocupadoCon: ocupados.get(gpuDe(t)) || null, acciones: (t.acciones || []).map((a) => a.nombre),
      modelos: ms.filter((m) => m.taller === t.id).map((m) => ({ ...m, cargado: coincide(m, sondeos[i].cargado) })),
      modeloFijo: t.modelo || null,
    })),
    proyectos: Object.keys(await proyectos()),
    encargos: await todosLosEncargos(),
  };
}

async function nuevoId(proyecto) {
  const existentes = (await todosLosEncargos()).filter((e) => e.proyecto === proyecto);
  const n = existentes.reduce((m, e) => Math.max(m, Number(e.id.split('-').pop()) || 0), -1) + 1;
  return `${proyecto}-${String(n).padStart(4, '0')}`;
}

async function crearEncargo(body, extra = {}) {
  const ps = await proyectos();
  if (!ps[body.proyecto]) throw new Error(`proyecto desconocido: ${body.proyecto}`);
  const deps = Array.isArray(body.depende_de) ? body.depende_de
    : String(body.depende_de || '').split(/[\s,]+/).filter(Boolean);
  const e = {
    id: await nuevoId(body.proyecto),
    proyecto: body.proyecto,
    oficio: body.oficio || 'programador',
    titulo: (body.titulo || '').trim() || 'sin titulo',
    detalle: (body.detalle || '').trim(),
    prioridad: Number(body.prioridad || 2),
    depende_de: deps,
    estado: 'pendiente',
    asignado: null,
    intentos: 0,
    max_intentos: 3,
    params: body.cantidad ? { cantidad: Number(body.cantidad) } : {},
    ...extra,
  };
  await guardarEncargo(e);
  return e;
}

async function commitear(repo, autor, mensaje) {
  // nunca commitear dependencias ni builds (exclusion local, no toca el repo)
  const excl = path.join(repo, '.git', 'info', 'exclude');
  const actual = await fs.readFile(excl, 'utf8').catch(() => '');
  const faltan = ['node_modules/', 'dist/', 'tools/shots/'].filter((x) => !actual.split('\n').includes(x));
  if (faltan.length) await fs.appendFile(excl, (actual.endsWith('\n') || !actual ? '' : '\n') + faltan.join('\n') + '\n');
  await sh('git', ['add', '-A'], { cwd: repo });
  const a = ['-c', `user.name=${autor}`, '-c', `user.email=${autor.replace(/[^\w.-]/g, '_')}@gremio.local`];
  await sh('git', [...a, 'commit', '-m', mensaje], { cwd: repo });
  return (await sh('git', ['rev-parse', '--short', 'HEAD'], { cwd: repo })).stdout.trim();
}

// cambia el modelo de un taller (si sabe hacerlo) y espera a que este listo
async function prepararModelo(t, m, log) {
  if (!m || !m.gguf) return;
  const antes = await sondear(t);
  if (coincide(m, antes.cargado)) return;
  if (!t.cargar) throw new Error(`${t.id} tiene cargado ${antes.cargado || '?'} y no sabe cambiar de modelo (falta "cargar" en talleres.json)`);
  const cmd = t.cargar.replaceAll('{gguf}', m.gguf).replaceAll('{flags}', m.flags || '');
  log({ tipo: 'modelo-cambio', texto: `cambiando ${t.id}: ${antes.cargado || '?'} -> ${path.basename(m.gguf)}` });
  await sh('bash', ['-lc', cmd], { timeout: 120000 });
  const limite = Date.now() + (t.cargaMin || 6) * 60000;
  while (Date.now() < limite) {
    await new Promise((r) => setTimeout(r, 5000));
    const s = await sondear(t);
    if (s.enLinea && coincide(m, s.cargado)) { log({ tipo: 'modelo-cambio', texto: `${m.id} listo en ${t.id}` }); return; }
  }
  throw new Error(`el modelo ${m.id} no quedo listo en ${t.cargaMin || 6} min`);
}

async function correr(id, tallerId, modeloId, maxPasos) {
  const e = await buscarEncargo(id);
  if (!e) throw new Error('encargo no encontrado');
  if (e.estado === 'borrador') throw new Error('es un borrador: apruebalo primero');
  const todos = await todosLosEncargos();
  const faltan = (e.depende_de || []).filter((d) => todos.find((x) => x.id === d)?.estado !== 'listo');
  if (faltan.length) throw new Error(`espera a que esten listos: ${faltan.join(', ')}`);
  const t = (await talleres()).find((x) => x.id === tallerId);
  if (!t) throw new Error('taller no encontrado');
  if (t.tipo !== TALLER_PARA[e.tipo]) throw new Error(`un encargo de ${e.tipo} no corre en un taller ${t.tipo}`);
  const g = gpuDe(t);
  if (ocupados.has(g)) throw new Error(`la GPU de ${t.id} esta ocupada con ${ocupados.get(g)}`);
  const repo = (await proyectos())[e.proyecto]?.repo;
  if (!repo) throw new Error(`proyecto sin repo configurado: ${e.proyecto}`);
  const m = modeloId ? (await modelos()).find((x) => x.id === modeloId && x.taller === t.id) : null;
  let nombre = m?.id || t.modelo;
  if (!nombre) nombre = (await sondear(t)).cargado?.replace(/\.(gguf|safetensors|ckpt)$/i, '').replace(/\s*\[.*\]$/, '') || t.id;
  const tallerUso = { ...t, modelo: nombre, ctx: m?.ctx || t.ctx };

  ocupados.set(g, e.id);
  Object.assign(e, { estado: 'en_curso', asignado: t.id, modelo: tallerUso.modelo, intentos: (e.intentos || 0) + 1 });
  await guardarEncargo(e);
  await fs.mkdir(DIR_LOGS, { recursive: true });
  const archivoLog = path.join(DIR_LOGS, `${e.id}.jsonl`);
  await fs.writeFile(archivoLog, '');
  const inicio = Date.now();
  let cola = Promise.resolve();
  const log = (ev) => {
    const full = { encargo: e.id, taller: t.id, t: new Date().toISOString(), ...ev };
    cola = cola.then(() => fs.appendFile(archivoLog, JSON.stringify(full) + '\n')).catch(() => {});
    emitir(full);
  };
  log({ tipo: 'inicio', texto: `${t.id} (${tallerUso.modelo}) toma ${e.id} [${e.tipo}]: ${e.titulo}` });
  emitir({ tipo: 'refrescar' });

  (async () => {
    let r;
    const cancelado = () => cancelar.has(e.id);
    try {
      if (t.antes) { log({ tipo: 'modelo-cambio', texto: `antes: ${t.antes}` }); await sh('bash', ['-lc', t.antes], { timeout: 180000 }); }
      if (t.tipo === 'llm') await prepararModelo(t, m, log);
      if (e.tipo === 'codigo') r = await correrEncargo({ encargo: e, taller: tallerUso, repo, maxPasos: Number(maxPasos) || 40, log, cancelado });
      else if (e.tipo === 'texto') r = await correrTexto({ encargo: e, taller: tallerUso, repo, log });
      else if (e.tipo === 'plan') r = await correrPlan({ encargo: e, taller: tallerUso, repo, log, existentes: todos.filter((x) => x.proyecto === e.proyecto) });
      else if (e.tipo === 'imagen') r = await correrImagen({ encargo: e, taller: tallerUso, repo, log, cancelado });
    } catch (err) {
      r = { ok: false, motivo: err.message, pasos: 0, tokens: 0 };
      log({ tipo: 'error', texto: err.message });
    }

    if (t.despues) {
      try { log({ tipo: 'modelo-cambio', texto: `despues: ${t.despues}` }); await sh('bash', ['-lc', t.despues], { timeout: 180000 }); }
      catch (err) { log({ tipo: 'error', texto: `despues: ${(err.stderr || err.message).slice(0, 200)}` }); }
    }

    // productor: sus propuestas entran como borradores
    if (r.ok && r.propuestas) {
      const creados = [];
      for (const p of r.propuestas) {
        const deps = (p.depende_de || []).map((i) => creados[i]).filter(Boolean);
        const nuevo = await crearEncargo({ proyecto: e.proyecto, oficio: p.oficio, titulo: p.titulo, detalle: p.detalle, depende_de: deps },
          { estado: 'borrador', planeado_por: e.id });
        creados.push(nuevo.id);
        log({ tipo: 'borrador', texto: `${nuevo.id} (${nuevo.oficio}) ${nuevo.titulo}` });
      }
    }

    // sellos de cada asset junto al archivo
    if (r.ok && r.assets) {
      for (const ruta of r.assets) {
        const extra = r.detalleAssets?.find((a) => a.ruta === ruta) || {};
        await escribirJSON(path.join(repo, `${ruta}.sello.json`), {
          encargo: e.id, miembro: tallerUso.modelo, taller: t.id, oficio: e.oficio, metodo: e.tipo,
          prompt: extra.prompt || null, seed: extra.seed ?? null, estado: 'propuesto', fecha: new Date().toISOString(),
        });
      }
    }

    let commit = null;
    if (r.ok && !r.propuestas) {
      try {
        commit = await commitear(repo, tallerUso.modelo, `[${e.oficio}] ${e.id}: ${e.titulo}`);
        log({ tipo: 'commit', texto: `commit ${commit} firmado por ${tallerUso.modelo}` });
      } catch (err) {
        log({ tipo: 'error', texto: `commit: ${(err.stderr || err.message).slice(0, 300)}` });
      }
      // si el encargo genero un screenshot, mostrarlo en la bitacora
      for (const f of ['tools/shots/main.png']) {
        const st = await fs.stat(path.join(repo, f)).catch(() => null);
        if (st && st.mtimeMs >= inicio) log({ tipo: 'asset', ruta: f, clase: 'imagen', texto: 'screenshot del encargo' });
      }
    }

    await escribirJSON(path.join(DIR_SELLOS, `${e.id}.sello.json`), {
      encargo: e.id, miembro: tallerUso.modelo, taller: t.id, oficio: e.oficio, metodo: `runner-gremio/${e.tipo}`,
      ok: r.ok, motivo: r.motivo || null, resumen: r.resumen || null, commit, assets: r.assets || [],
      pasos: r.pasos, tokens: r.tokens, costo_usd: 0,
      duracion_s: Math.round((Date.now() - inicio) / 1000), fecha: new Date().toISOString(),
    });
    const actual = (await buscarEncargo(e.id)) || e;
    actual.estado = r.ok ? (r.propuestas ? 'listo' : 'revision') : (cancelado() ? 'pendiente' : 'fallido');
    await guardarEncargo(actual);
    cancelar.delete(e.id);
    ocupados.delete(g);
    log({ tipo: 'terminado', ok: r.ok, texto: r.ok ? `${r.resumen || 'listo'} (${r.pasos} pasos)` : `fallo: ${r.motivo}` });
    emitir({ tipo: 'refrescar' });
  })();
  return e;
}

// ---- assets del proyecto (galeria) ----
async function repoDe(proyecto) {
  const repo = (await proyectos())[proyecto]?.repo;
  if (!repo) throw new Error('proyecto desconocido');
  return repo;
}
function rutaSegura(repo, rel) {
  const abs = path.resolve(repo, rel);
  if (!abs.startsWith(repo + path.sep)) throw new Error('ruta fuera del repo');
  return abs;
}
async function listarAssets(proyecto) {
  const repo = await repoDe(proyecto);
  const out = [];
  for (const clase of ['img', 'texto']) {
    const dir = path.join(repo, 'assets', clase);
    let archivos = [];
    try { archivos = await fs.readdir(dir); } catch { continue; }
    for (const f of archivos.filter((x) => !x.endsWith('.sello.json')).sort()) {
      const ruta = `assets/${clase}/${f}`;
      const sello = await leerJSON(path.join(repo, `${ruta}.sello.json`), {});
      out.push({ ruta, clase: clase === 'img' ? 'imagen' : 'texto', sello });
    }
  }
  return out;
}
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.md': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8' };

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

    const mAssets = p.match(/^\/api\/assets\/([\w-]+)$/);
    if (mAssets && req.method === 'GET') return json(res, 200, await listarAssets(mAssets[1]));
    if (mAssets && req.method === 'POST') {
      const b = await cuerpo(req);
      const repo = await repoDe(mAssets[1]);
      const rs = rutaSegura(repo, `${b.ruta}.sello.json`);
      const sello = await leerJSON(rs, {});
      sello.estado = b.estado;
      await escribirJSON(rs, sello);
      return json(res, 200, sello);
    }
    const mArch = p.match(/^\/api\/archivo\/([\w-]+)$/);
    if (mArch && req.method === 'GET') {
      const abs = rutaSegura(await repoDe(mArch[1]), url.searchParams.get('ruta') || '');
      await fs.access(abs);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      return createReadStream(abs).pipe(res);
    }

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
      if (req.method === 'POST' && accion === 'correr') { const b = await cuerpo(req); return json(res, 200, await correr(id, b.taller, b.modelo, b.maxPasos)); }
      if (req.method === 'POST' && accion === 'cancelar') { cancelar.add(id); return json(res, 200, { ok: true }); }
      if (req.method === 'POST' && (accion === 'estado' || accion === 'editar')) {
        const b = await cuerpo(req);
        const e = await buscarEncargo(id);
        if (!e) return json(res, 404, { error: 'no encontrado' });
        if (accion === 'estado') e.estado = b.estado;
        else for (const k of ['titulo', 'detalle', 'oficio']) if (typeof b[k] === 'string') e[k] = b[k];
        await guardarEncargo(e);
        emitir({ tipo: 'refrescar' });
        return json(res, 200, e);
      }
    }
    json(res, 404, { error: 'no encontrado' });
  } catch (err) {
    json(res, 400, { error: err.message });
  }
}).listen(PUERTO, '0.0.0.0', () => console.log(`estudio del gremio en http://0.0.0.0:${PUERTO} · datos en ${GREMIO}`));
