// Gremio — estudio de mesas. Tu y yo orquestamos con un plan; el despachador reparte solo el computo.
// Sin dependencias: node estudio/server.js
import http from 'node:http';
import fs from 'node:fs/promises';
import { createReadStream, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { correrEncargo, chat, extraerJSON } from './runner.js';
import { comandoVite } from './vite.js';
import { listarProyectos, crearProyecto, hacerId } from './proyectos.js';

const sh = promisify(execFile);
const AQUI = path.dirname(fileURLToPath(import.meta.url));
const RAIZ = path.resolve(AQUI, '..');
const PUERTO = Number(process.env.PORT || 8095);
const TICK_S = Number(process.env.GREMIO_TICK || 15);
const GPU_OCUPADA = Number(process.env.GREMIO_GPU_OCUPADA || 25);   // % de uso ajeno a partir del cual se espera
const REPOSO_MIN = Number(process.env.GREMIO_REPOSO_MIN || 10);   // sin trabajo -> se suelta la maquina

const leerJSON = async (p, defecto) => { try { return JSON.parse(await fs.readFile(p, 'utf8')); } catch { return defecto; } };
const escribirJSON = async (p, d) => { await fs.mkdir(path.dirname(p), { recursive: true }); await fs.writeFile(p, JSON.stringify(d, null, 2) + '\n'); };
const ahora = () => new Date().toISOString();
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;   // comillas para shell

const talleresCfg = () => leerJSON(path.join(RAIZ, 'config', 'talleres.json'), []);
const BASE_PROYECTOS = path.resolve(process.env.GREMIO_PROYECTOS || path.join(RAIZ, '..', 'proyectos'));
const proyectosCfg = async () => ({ ...await listarProyectos(BASE_PROYECTOS), ...await leerJSON(path.join(RAIZ, 'config', 'proyectos.json'), {}) });
const ARCH_ESTUDIO = path.join(AQUI, 'estado.json');

// ---------------- estado global y por proyecto ----------------
async function estudio() { return leerJSON(ARCH_ESTUDIO, { fabrica: false, talleres: {} }); }
async function guardarEstudio(e) { await escribirJSON(ARCH_ESTUDIO, e); }

async function proyecto(pid) {
  const cfg = (await proyectosCfg())[pid];
  if (!cfg) throw new Error(`proyecto desconocido: ${pid}`);
  const raiz = path.resolve(cfg.raiz);
  const plan = await leerJSON(path.resolve(RAIZ, cfg.plan), null);
  if (!plan) throw new Error(`no pude leer el plan ${cfg.plan}`);
  const arch = path.join(raiz, '.gremio', 'estado.json');
  const st = await leerJSON(arch, { mesas: {}, encargos: {}, extras: {} });
  const mesas = plan.mesas.map((m) => ({
    ...m,
    tipo: m.tipo || 'texto',
    carpeta: m.carpeta || m.id,
    encargos: [...(m.encargos || []), ...((st.extras || {})[m.id] || [])].map((e) => {
      const clave = `${m.id}/${e.id}`, orden = st.encargos?.[clave]?.despues_de;      // el orden que Edu cambio en el tablero manda
      return { ...e, clave, ...(orden ? { despues_de: orden } : {}) };
    }),
  }));
  return { pid, cfg, raiz, repo: cfg.repo ? path.resolve(cfg.repo) : null, plan, mesas, st, arch, guardar: () => escribirJSON(arch, st) };
}
// todos los cambios al estado de un proyecto pasan en fila: leer -> cambiar -> guardar, uno a la vez
const filas = new Map();
function mutar(pid, fn) {
  const previa = filas.get(pid) || Promise.resolve();
  const esta = previa.catch(() => {}).then(async () => { const P = await proyecto(pid); const r = await fn(P); await P.guardar(); return r; });
  filas.set(pid, esta.catch(() => {}));
  return esta;
}
// ---------------- piezas: cada encargo es una prueba aislada que Edu abre y aprueba antes de unir ----------------
const piezaDe = (e) => e.pieza || hacerId(e.titulo) || e.id;
const rutaPieza = (m, e) => (m.modo === 'piezas' ? `/piezas/${piezaDe(e)}/` : '/');
const pideAprobar = (m) => m.modo === 'piezas' || !!m.aprobar;
// de que encargos de la misma mesa depende: los que diga o, si la mesa se aprueba, todos los anteriores
const depsEnc = (m, e) => e.despues_de || (pideAprobar(m) ? m.encargos.slice(0, m.encargos.indexOf(e)).map((x) => x.id) : []);
const estMesa = (P, m) => (P.st.mesas[m.id] ||= { estado: 'activa' });
const estEnc = (P, e) => (P.st.encargos[e.clave] ||= { estado: 'pendiente', intentos: [] });

// ---------------- talleres: lab-modelos de cada maquina ----------------
const cacheLab = new Map();
async function getJSON(url, ms = 4000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}
async function infoLab(t, fresco = false) {
  const c = cacheLab.get(t.id);
  if (c && !fresco && Date.now() - c.t < 45000) return c.v;
  let v;
  try {
    const [e, g] = await Promise.all([getJSON(`${t.lab}/api/estado`), getJSON(`${t.lab}/api/gen/estado`).catch(() => ({}))]);
    v = {
      enLinea: true,
      labCorriendo: !!(e.lab?.corriendo || g.estado?.corriendo || e.lab?.gen_corriendo),
      ranking: e.ranking || [], locales: e.locales || [],
      gen: (g.resultados || []).filter((x) => x.tipo === 'imagen'), enDisco: g.en_disco || {},
      gpu: e.gpu || null,
    };
  } catch (err) { v = { enLinea: false, error: err.message, ranking: [], locales: [], gen: [], enDisco: {} }; }
  cacheLab.set(t.id, { t: Date.now(), v });
  return v;
}

// puntaje de un modelo de texto para una mesa: promedio ponderado de las suites del lab
function puntajeLLM(r, criterio) {
  const pesos = Object.entries(criterio || {});
  if (!pesos.length) return r.prom || 0;
  let s = 0, w = 0;
  for (const [suite, peso] of pesos) { s += (r.suites?.[suite] ?? 0) * peso; w += peso; }
  return w ? s / w : 0;
}

async function candidatos(mesa) {
  const est = await estudio();
  const out = [];
  for (const t of await talleresCfg()) {
    if (est.talleres[t.id]?.habilitado === false) continue;
    const L = await infoLab(t);
    if (!L.enLinea) continue;
    if (mesa.tipo === 'imagen') {
      for (const g of L.gen) {
        if (!L.enDisco[g.id] || g.puntaje == null) continue;
        if (mesa.modelos && !mesa.modelos.includes(g.id)) continue;
        out.push({ taller: t.id, modelo: g.id, nombre: g.nombre || g.id, puntaje: g.puntaje, velocidad: g.seg_prom ? `${g.seg_prom}s/img` : '?' });
      }
    } else {
      const mejor = new Map();
      for (const r of L.ranking) {
        if (!r.prom) continue;
        const local = L.locales.find((l) => l.nombre === r.modelo || l.nombre === `${r.modelo}.gguf`);
        if (!local) continue;
        if (mesa.modelos && !mesa.modelos.some((x) => r.modelo.toLowerCase().includes(x.toLowerCase()))) continue;
        const p = puntajeLLM(r, mesa.criterio);
        if (p <= 0) continue;                 // no probado en lo que importa a esta mesa
        const prev = mejor.get(r.modelo);
        if (!prev || p > prev.puntaje) mejor.set(r.modelo, { taller: t.id, modelo: r.modelo, rel: local.rel, nombre: r.modelo.replace(/\.gguf$/, ''), puntaje: Math.round(p * 10) / 10, velocidad: r.tg128 && r.tg128 !== '?' ? `${r.tg128} t/s` : '?', gb: local.gb });
      }
      out.push(...mejor.values());
    }
  }
  out.sort((a, b) => b.puntaje - a.puntaje);
  return out.slice(0, mesa.max_candidatos || 3);
}

async function remoto(t, cmd, timeoutMs = 600000) {
  const linea = t.remoto ? `${t.remoto} ${q(cmd)}` : cmd;
  return sh('bash', ['-lc', linea], { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
}

// ---------------- despachador ----------------
const ocupados = new Map();     // tallerId -> { clave, desde }
const descanso = new Map();     // tallerId -> hasta cuando no intentar (no pudo cargar un modelo)
const DESCANSO_S = Number(process.env.GREMIO_DESCANSO || 120);
const repos = new Set();        // repos con un encargo de codigo corriendo
const sesiones = new Map();     // tallerId -> { modelo (rel) | null, ultimoUso }
const clientes = new Set();
function emitir(ev) { const l = `data: ${JSON.stringify(ev)}\n\n`; for (const c of clientes) c.write(l); }

// la GPU trabaja en algo que no es del gremio (chat, OpenCode, otro programa)
const enUsoAjeno = (t, L) => !ocupados.has(t.id) && L.enLinea && Number(L.gpu?.uso) > GPU_OCUPADA;

const llaveCand = (c) => `${c.taller}|${c.modelo}`;

// ---------------- interruptor de lab-modelos ----------------
// Apagado: se detiene lo que este probando y su vuelta automatica no vuelve a tocar (ciclo.sh compara contra .ultimo_ciclo).
// El panel del lab sigue vivo: de ahi salen las calificaciones y el uso de GPU. No necesita permisos nuevos en las maquinas.
const NUNCA = 4102444800;      // 1 ene 2100
const labAplicado = new Map(); // tallerId -> cuando se le mando el apagado
async function apagarLab(t) {
  const d = t.lab_dir || '~/lab';
  labAplicado.set(t.id, Date.now());
  try {
    // detener puede tardar minutos (el lab cierra su modelo y regresa el servicio): se deja corriendo alla y solo se
    // esperan unos segundos por si sudo se niega. sostenerLab revisa despues que de verdad haya parado
    const aviso = `${d}/.gremio_apagar.log`;
    await remoto(t, `echo ${NUNCA} > ${d}/.ultimo_ciclo || exit 1; nohup sh -c "sudo -n systemctl stop lab-modelos; sudo -n systemctl stop lab-generativos" > ${aviso} 2>&1 < /dev/null & sleep 4; if grep -iE "password|not allowed|contrase|permitid" ${aviso} >&2; then exit 1; fi`, 40000);
    return null;
  } catch (err) { labAplicado.set(t.id, Date.now()); return `${t.id}: ${err.killed ? 'no contesto a tiempo' : (err.stderr || err.message).trim().split('\n').pop().slice(0, 200)}`; }
  finally { cacheLab.delete(t.id); }
}
async function prenderLab(t) {
  try { await remoto(t, `date +%s > ${t.lab_dir || '~/lab'}/.ultimo_ciclo`, 20000); return null; }
  catch (err) { return `${t.id}: ${(err.stderr || err.message).trim().split('\n').pop().slice(0, 200)}`; }
}
// mientras este apagado: aplicarlo a la maquina que vuelva a prenderse y detener el lab si algo lo arranco
let sosteniendo = false;
async function sostenerLab() {
  if (sosteniendo) return;
  sosteniendo = true;
  try {
    const est = await estudio();
    if (!est.labApagado) {      // se encendio con una maquina apagada: quitarle el congelado cuando vuelva
      for (const id of est.labPorPrender || []) {
        const t = (await talleresCfg()).find((x) => x.id === id);
        if (t && (!(await infoLab(t)).enLinea || await prenderLab(t))) continue;
        const e2 = await estudio(); e2.labPorPrender = (e2.labPorPrender || []).filter((x) => x !== id); await guardarEstudio(e2);
      }
      return;
    }
    for (const t of await talleresCfg()) {
      const L = await infoLab(t);
      if (!L.enLinea) { labAplicado.delete(t.id); continue; }
      const ult = labAplicado.get(t.id);
      if (ult && (!L.labCorriendo || Date.now() - ult < 60000)) continue;
      const mal = await apagarLab(t);
      emitir({ tipo: mal ? 'error' : 'taller', taller: t.id, texto: mal ? `no pude apagar el lab · ${mal}` : 'lab-modelos apagado' });
      emitir({ tipo: 'refrescar' });
    }
  } finally { sosteniendo = false; }
}

let despachando = false;
let preparado = false;          // hasta que recuperar() deje las maquinas sueltas no se reparte nada
async function despachar() {
  if (despachando || !preparado) return;
  await sostenerLab().catch((err) => console.error('lab:', err.message));
  despachando = true;
  try { await despacharUnaVez(); } finally { despachando = false; }
}

async function despacharUnaVez() {
  const est = await estudio();
  if (!est.fabrica) return;
  const ts = (await talleresCfg()).filter((t) => est.talleres[t.id]?.habilitado !== false);
  const libres = [];
  for (const t of ts) {
    if (ocupados.has(t.id) || (descanso.get(t.id) || 0) > Date.now()) continue;
    const L = await infoLab(t, true);
    if (L.enLinea && !L.labCorriendo && !enUsoAjeno(t, L)) libres.push(t);
  }

  await rescatarPendientes();

  // trabajo listo para correr: siguiente encargo pendiente de cada mesa activa
  const listos = [];
  for (const pid of Object.keys(await proyectosCfg())) {
    try { await mutar(pid, async (P) => {
    for (const m of P.mesas) {
      if (P.st.pausado) break;
      const sm = estMesa(P, m);
      if (sm.estado === 'terminada' && m.encargos.some((e) => estEnc(P, e).estado === 'pendiente')) sm.estado = 'activa';   // el plan trae encargos nuevos
      if (sm.estado !== 'activa') continue;
      if ((m.despues_de || []).some((d) => P.st.mesas[d]?.estado !== 'terminada')) continue;
      const vivos = m.encargos.filter((e) => ['pendiente', 'corriendo'].includes(estEnc(P, e).estado));
      const puestos = vivos.filter((e) => depsEnc(m, e).every((d) => P.st.encargos[`${m.id}/${d}`]?.estado === 'hecho'));
      let pend = puestos[0];
      // piezas independientes: si la primera espera una maquina ocupada, adelantar otra que si pueda correr ya
      if (pend && m.modo === 'piezas' && !vivos.some((e) => estEnc(P, e).estado === 'corriendo')) {
        const cs = await candidatos(m);
        const puede = (e) => {
          const ya = new Set(estEnc(P, e).intentos.map((i) => i.llave));
          const quedan = cs.filter((c) => !ya.has(llaveCand(c)));
          return quedan.some((c) => libres.some((t) => t.id === c.taller) && c.puntaje >= quedan[0].puntaje - (m.tolerancia ?? 15));
        };
        pend = puestos.find(puede) || pend;
      }
      if (!pend && (vivos.length || m.encargos.some((e) => estEnc(P, e).estado === 'por_aprobar'))) continue;   // falta que Edu apruebe
      if (!pend) { if (m.encargos.length) { sm.estado = 'terminada'; sm.motivo = null; emitir({ tipo: 'refrescar' }); } continue; }
      const se = estEnc(P, pend);
      if (se.estado === 'corriendo') continue;
      if (m.tipo === 'codigo' && P.repo && repos.has(P.repo)) continue;
      const cands = await candidatos(m);
      const probados = new Set(se.intentos.map((i) => i.llave));
      const sig = cands.find((c) => !probados.has(llaveCand(c)));
      sm.espera = null;
      if (!sig) {
        // una maquina apagada que aun no lo intenta no es una falla: se espera a que vuelva
        const apagadas = [];
        for (const t of ts) if (!(await infoLab(t)).enLinea && !se.intentos.some((i) => i.taller === t.id)) apagadas.push(t.id);
        if (apagadas.length) { sm.espera = `espera a que vuelva: ${apagadas.join(', ')} (apagada o sin conexion)`; continue; }
        const ultimo = se.intentos.at(-1)?.motivo || (cands.length ? 'fallaron todos los candidatos' : 'no hay candidatos en linea para esta mesa');
        se.estado = 'fallido';
        Object.assign(sm, { estado: 'suspendida', motivo: `${pend.id}: ${ultimo}`, desde: ahora() });
        emitir({ tipo: 'mesa', proyecto: pid, mesa: m.id, texto: `mesa suspendida: ${sm.motivo}` });
        continue;
      }
      listos.push({ P, m, e: pend, c: sig, cands, probados, ultima: sm.ultimaVez || '' });
    }
    }); } catch (err) { console.error(`despachar ${pid}:`, err.message); }
  }

  // opciones de cada trabajo: su mejor candidato o uno alterno casi igual de bueno en otra maquina libre
  const opciones = (x, t) => {
    if (x.m.tipo === 'codigo' && x.P.repo && repos.has(x.P.repo)) return null;
    if (x.c.taller === t.id) return { c: x.c, alterno: false };
    const tol = x.m.tolerancia ?? 15;
    const alt = x.cands.find((c) => c.taller === t.id && !x.probados.has(llaveCand(c)) && c.puntaje >= x.c.puntaje - tol);
    return alt ? { c: alt, alterno: true } : null;
  };
  const asignar = (t, soloExclusivos) => {
    const mios = [];
    for (const x of listos) {
      const o = opciones(x, t);
      if (!o) continue;
      if (soloExclusivos && libres.some((u) => u !== t && !ocupados.has(u.id) && opciones(x, u))) continue;
      mios.push({ x, ...o });
    }
    if (!mios.length) return;
    const cargado = sesiones.get(t.id)?.modelo;
    // primero su mejor candidato; luego lo que usa el modelo ya cargado; luego la mesa que mas tiempo lleva esperando
    mios.sort((a, b) => (a.alterno - b.alterno) || ((!!b.c.rel && b.c.rel === cargado) - (!!a.c.rel && a.c.rel === cargado)) || a.x.ultima.localeCompare(b.x.ultima));
    const { x, c } = mios[0];
    listos.splice(listos.indexOf(x), 1);
    if (x.m.tipo === 'codigo' && x.P.repo) repos.add(x.P.repo);
    ocupados.set(t.id, { clave: `${x.m.id}/${x.e.id}`, proyecto: x.P.pid, desde: ahora(), modelo: c.nombre });
    correr(t, x.P.pid, x.m.id, x.e.id, c).catch((err) => console.error('correr:', err));
  };
  // 1) cada maquina toma primero lo que SOLO ella puede hacer; 2) luego se reparte lo demas
  for (const t of libres) if (!ocupados.has(t.id)) asignar(t, true);
  for (const t of libres) if (!ocupados.has(t.id)) asignar(t, false);

  // maquinas en reposo: regresar su servicio normal
  for (const t of ts) {
    const s = sesiones.get(t.id);
    if (s && !ocupados.has(t.id) && Date.now() - s.ultimoUso > REPOSO_MIN * 60000) await soltar(t);
  }
}

// piezas que fallaron pero dejaron avance guardado: se vuelven a probar sin modelo ni GPU, una sola vez por intento
async function rescatarPendientes() {
  for (const pid of Object.keys(await proyectosCfg())) {
    const P = await proyecto(pid).catch(() => null);
    if (!P?.repo || P.st.pausado || repos.has(P.repo)) continue;
    for (const m of P.mesas.filter((x) => x.modo === 'piezas' && ['activa', 'suspendida'].includes(estMesa(P, x).estado))) {
      const e = m.encargos.find((x) => { const s = estEnc(P, x); return ['pendiente', 'fallido'].includes(s.estado) && s.intentos.length > (s.rescatado || 0) && !s.notas?.length; });
      if (!e) continue;
      repos.add(P.repo);
      rescatar(pid, m, e).catch((err) => console.error('rescatar:', err.message)).finally(() => { repos.delete(P.repo); emitir({ tipo: 'refrescar' }); setTimeout(() => despachar().catch(() => {}), 1000); });
      break;
    }
  }
}
async function rescatar(pid, m, e) {
  const antes = await mutar(pid, async (P) => { const s = estEnc(P, e); const a = s.estado; s.estado = 'corriendo'; s.rescatado = s.intentos.length; return a; });
  emitir({ tipo: 'refrescar' });
  const P = await proyecto(pid);
  const modelo = P.st.encargos[e.clave].intentos.at(-1).modelo;
  const arch = path.join(P.raiz, '.gremio', 'logs', `${m.id}__${e.id}.jsonl`);
  let cola = Promise.resolve();
  const log = (ev) => { const full = { proyecto: pid, mesa: m.id, encargo: e.id, t: ahora(), ...ev }; cola = cola.then(() => fs.appendFile(arch, JSON.stringify(full) + '\n')).catch(() => {}); emitir(full); };
  let r = { ok: false };
  try { await fs.mkdir(path.dirname(arch), { recursive: true }); await fs.mkdir(path.join(P.raiz, m.carpeta), { recursive: true }); r = await trabajoCodigo({ modelo }, P, m, e, log, true); }
  catch (err) { log({ tipo: 'error', texto: `rescate: ${err.message.slice(0, 200)}` }); }
  await mutar(pid, async (P2) => {
    const s = estEnc(P2, e);
    if (!r.ok) { s.estado = antes; return; }
    s.estado = 'por_aprobar';
    s.resultado = { archivos: r.archivos || [], resumen: r.resumen, modelo, commit: r.commit || null };
    const sm = estMesa(P2, m);
    Object.assign(sm, { estado: 'activa', motivo: null, ultimo: { encargo: e.id, titulo: e.titulo, ...s.resultado, fecha: ahora() } });
  });
  log({ tipo: 'terminado', ok: r.ok, texto: r.ok ? r.resumen : 'el avance guardado todavia no pasa la prueba: sigue un modelo' });
}

async function soltar(t) {
  try { await remoto(t, `${t.lab_dir || '~/lab'}/gremio-llm soltar`, 120000); emitir({ tipo: 'taller', taller: t.id, texto: 'maquina soltada (servicio normal de regreso)' }); }
  catch (err) { emitir({ tipo: 'taller', taller: t.id, texto: `no pude soltar: ${(err.stderr || err.message).slice(0, 200)}` }); }
  sesiones.delete(t.id);
  cacheLab.delete(t.id);
}

function resumenAssets(P) {
  // assets que otras mesas ya hicieron, para que el programador sepa que puede usar
  const lineas = [];
  for (const m of P.mesas) for (const e of m.encargos) {
    const se = P.st.encargos[e.clave];
    if (se?.estado === 'hecho' && se.resultado?.archivos?.length) lineas.push(`- ${m.nombre || m.id} / ${e.titulo}: ${se.resultado.archivos.join(', ')}`);
  }
  return lineas.join('\n');
}

async function correr(t, pid, mesaId, encId, cand) {
  const { m, e } = await mutar(pid, async (P) => {
    const m = P.mesas.find((x) => x.id === mesaId);
    const e = m.encargos.find((x) => x.id === encId);
    estEnc(P, e).estado = 'corriendo';
    Object.assign(estMesa(P, m), { ultimaVez: ahora() });
    return { m, e: { ...e, notas: estEnc(P, e).notas || [] } };
  });
  const P = await proyecto(pid);      // solo lectura (rutas, plan) durante el trabajo

  const dirLog = path.join(P.raiz, '.gremio', 'logs');
  await fs.mkdir(dirLog, { recursive: true });
  const archLog = path.join(dirLog, `${mesaId}__${encId}.jsonl`);
  let cola = Promise.resolve();
  const log = (ev) => {
    const full = { proyecto: pid, mesa: mesaId, encargo: encId, taller: t.id, t: ahora(), ...ev };
    cola = cola.then(() => fs.appendFile(archLog, JSON.stringify(full) + '\n')).catch(() => {});
    emitir(full);
  };
  log({ tipo: 'inicio', texto: `${cand.nombre} @ ${t.id} toma ${m.nombre || m.id} / ${e.titulo} (puntaje ${cand.puntaje})` });
  emitir({ tipo: 'refrescar' });

  const inicio = Date.now();
  let r;
  try {
    const destino = path.join(P.raiz, m.carpeta);
    await fs.mkdir(destino, { recursive: true });
    if (m.tipo === 'imagen') r = await trabajoImagen(t, P, m, e, cand, destino, log);
    else {
      const s = sesiones.get(t.id);
      if (s?.modelo !== cand.rel) {
        log({ tipo: 'modelo', texto: `cargando ${cand.rel} en ${t.id}...` });
        sesiones.delete(t.id);
        try { await remoto(t, `${t.lab_dir || '~/lab'}/gremio-llm usar ${q(cand.rel)} ${Number(t.ctx) || 32768}`); }
        catch (err) {
          if (/no cargo/.test(err.stderr || '')) {      // decir el motivo que dio llama-server, no solo "no cargo"
            const { stdout } = await remoto(t, `tail -n 200 ${t.lab_dir || '~/lab'}/logs/gremio_srv.log | grep -iE "error|fail|unable|out of memory|cannot|couldn" | tail -n 3; nvidia-smi --query-gpu=memory.used,memory.total --format=csv,noheader 2>/dev/null; true`, 20000).catch(() => ({ stdout: '' }));
            const e2 = new Error(`no cargo el modelo en ${t.id}: ${stdout.trim().split('\n').join(' | ').slice(-500) || 'sin detalle en el log'}`);
            e2.carga = true; throw e2;
          }
          throw err;
        }
        log({ tipo: 'modelo', texto: `${cand.nombre} listo` });
      }
      sesiones.set(t.id, { modelo: cand.rel, ultimoUso: Date.now() });
      const taller = { url: t.llm, modelo: cand.nombre, ctx: m.ctx || t.ctx || 32768, timeoutMin: t.timeoutMin || 30 };
      if (m.tipo === 'codigo') r = await trabajoCodigo(taller, P, m, e, log);
      else if (m.tipo === 'plan') r = await trabajoPlan(taller, P, m, e, log);
      else r = await trabajoTexto(taller, P, m, e, destino, log);
    }
  } catch (err) {
    r = { ok: false, motivo: (err.stderr || err.message || String(err)).toString().trim().split('\n').slice(-2).join(' ').slice(0, err.carga ? 560 : 300), carga: !!err.carga };
    if (err.code === 3 || /lab esta ocupado/.test(r.motivo)) r.ocupado = true;   // la maquina estaba ocupada: no es culpa del modelo
    log({ tipo: 'error', texto: r.motivo });
  }
  if (!r.ok && /lab esta ocupado/.test(r.motivo || '')) r.ocupado = true;
  if (!r.ok && !r.ocupado && !(await infoLab(t, true)).enLinea) {      // se apago a medio trabajo: tampoco cuenta como intento
    r.ocupado = true; sesiones.delete(t.id);
    log({ tipo: 'error', texto: `${t.id} se desconecto a medio encargo: se repite cuando vuelva` });
  }

  await mutar(pid, async (P2) => {
    const se2 = estEnc(P2, { clave: `${mesaId}/${encId}` });
    if (r.carga) {      // no es culpa del modelo: la maquina descansa y se repite; a la tercera si cuenta
      const n = (se2.cargas ||= {})[llaveCand(cand)] = (se2.cargas[llaveCand(cand)] || 0) + 1;
      if (n < 3) { r.ocupado = true; descanso.set(t.id, Date.now() + DESCANSO_S * 1000); } else delete se2.cargas[llaveCand(cand)];
    }
    if (!r.ocupado) se2.intentos.push({ llave: llaveCand(cand), taller: t.id, modelo: cand.nombre, ok: r.ok, motivo: r.motivo || null, fecha: ahora(), seg: Math.round((Date.now() - inicio) / 1000) });
    if (r.ok) {
      se2.estado = pideAprobar(m) ? 'por_aprobar' : 'hecho';
      se2.resultado = { archivos: r.archivos || [], resumen: r.resumen || '', modelo: cand.nombre, taller: t.id, commit: r.commit || null };
      Object.assign(estMesa(P2, m), { ultimo: { encargo: encId, titulo: e.titulo, ...se2.resultado, fecha: ahora() } });
    } else {
      se2.rescatado = se2.intentos.length;   // el modelo ya hizo su ultima revision: no hace falta otra
      se2.estado = 'pendiente';      // el despachador prueba el siguiente candidato o suspende la mesa
    }
  });
  if (m.tipo === 'codigo' && P.repo) repos.delete(P.repo);
  ocupados.delete(t.id);
  const s = sesiones.get(t.id); if (s) s.ultimoUso = Date.now();
  log({ tipo: 'terminado', ok: r.ok, texto: r.ok ? (r.resumen || 'hecho') : `fallo con ${cand.nombre}: ${r.motivo}` });
  emitir({ tipo: 'refrescar' });
  setTimeout(() => despachar().catch(() => {}), 1000);
}

// ---------------- tipos de trabajo ----------------
async function leerDesign(P) {
  const ruta = P.plan.design ? path.resolve(P.repo || P.raiz, P.plan.design) : null;
  return ruta ? fs.readFile(ruta, 'utf8').catch(() => '') : '';
}

async function trabajoTexto(taller, P, m, e, destino, log) {
  const design = await leerDesign(P);
  const previos = m.encargos.filter((x) => P.st.encargos[x.clave]?.estado === 'hecho').map((x) => x.titulo).join(', ');
  const { texto, tokens } = await chat(taller, [
    { role: 'system', content: [
      `Eres la mesa "${m.nombre || m.id}" del gremio, proyecto "${P.pid}". ${m.objetivo || ''}`,
      'Escribe en espanol. Responde SOLO con el contenido pedido en Markdown, sin explicar lo que haces.',
      previos ? `Esta mesa ya hizo: ${previos}. Mantente coherente con eso.` : '',
      '', '## DESIGN.md', design,
    ].join('\n') },
    { role: 'user', content: `${e.titulo}\n\n${e.detalle}` },
  ]);
  log({ tipo: 'contexto', tokens, ctx: taller.ctx });
  if (!texto || texto.length < 20) return { ok: false, motivo: 'el modelo no devolvio texto util' };
  const nombre = `${e.id}.md`;
  await fs.writeFile(path.join(destino, nombre), texto + '\n');
  await escribirJSON(path.join(destino, `${nombre}.sello.json`), { mesa: m.id, encargo: e.id, miembro: taller.modelo, fecha: ahora() });
  const rel = path.join(m.carpeta, nombre);
  log({ tipo: 'asset', clase: 'texto', ruta: rel, texto: texto.slice(0, 1200) });
  return { ok: true, archivos: [rel], resumen: `texto en ${rel}` };
}

async function trabajoImagen(t, P, m, e, cand, destino, log) {
  const cantidad = Math.min(Math.max(Number(e.cantidad || m.cantidad || 2), 1), 6);
  const prompt = [m.estilo, e.detalle].filter(Boolean).join(', ');
  const archivos = [];
  let ultimoError = '';
  for (let n = 1; n <= cantidad; n++) {
    log({ tipo: 'paso', paso: n, maxPasos: cantidad });
    const cmd = `python3 ${t.lab_dir || '~/lab'}/gremio-imagen.py --modelo ${q(cand.modelo)} --prompt ${q(prompt)}` +
      (m.negativo ? ` --negativo ${q(m.negativo)}` : '') + ` --ancho ${m.ancho || 768} --alto ${m.alto || 768}`;
    let res;
    try { res = JSON.parse((await remoto(t, cmd, 30 * 60000)).stdout.trim().split('\n').pop()); }
    catch (err) { const o = (err.stdout || '').trim().split('\n').pop(); try { res = JSON.parse(o); } catch { res = { ok: false, error: (err.stderr || err.message).slice(0, 200) }; } }
    if (!res.ok) { ultimoError = res.error; log({ tipo: 'error', texto: res.error }); if (/ocupado/.test(res.error || '')) break; continue; }
    const nombre = `${e.id}-${Date.now().toString(36)}-${n}.png`;
    await fs.writeFile(path.join(destino, nombre), Buffer.from(res.png, 'base64'));
    await escribirJSON(path.join(destino, `${nombre}.sello.json`), { mesa: m.id, encargo: e.id, miembro: cand.modelo, prompt, seed: res.seed, segundos: res.segundos, config: res.config, fecha: ahora() });
    const rel = path.join(m.carpeta, nombre);
    archivos.push(rel);
    log({ tipo: 'asset', clase: 'imagen', ruta: rel, texto: `seed ${res.seed} · ${res.segundos}s` });
  }
  // el llama-server del gremio (si habia) se apago para liberar VRAM
  const s = sesiones.get(t.id); if (s) { s.modelo = null; s.ultimoUso = Date.now(); }
  if (!archivos.length) return { ok: false, motivo: ultimoError || 'no se genero ninguna imagen' };
  return { ok: true, archivos, resumen: `${archivos.length} imagenes en ${m.carpeta}` };
}

// abre el juego en un navegador y resume el resultado para el modelo
async function probarJuego(repo, captura, { exigeIntro, movimiento, choques, ruta, escena }) {
  let d;
  try {
    const { stdout } = await sh(process.execPath, [path.join(AQUI, 'probar-juego.mjs'), repo, captura], { timeout: 390000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GREMIO_EXIGE_INTRO: exigeIntro === undefined ? '' : exigeIntro ? '1' : '0', GREMIO_MOVIMIENTO: movimiento || '', GREMIO_CHOQUES: choques ? '1' : '', GREMIO_RUTA: ruta || '/', GREMIO_ESCENA: escena || '', GREMIO_REPOS: Object.values(await proyectosCfg()).map((c) => c.repo).filter(Boolean).join(path.delimiter) } });
    d = JSON.parse(stdout.trim().split('\n').pop());
  } catch (err) { d = { ok: false, problemas: [`no se pudo probar: ${(err.stderr || err.message).slice(-400)}`], avisos: [], datos: {} }; }
  const texto = [d.ok ? 'OK: el juego abre y se ve algo en pantalla.' : 'FALLA:', ...d.problemas.map((x) => `- ${x}`), ...d.avisos.map((x) => `aviso: ${x}`), `datos: ${JSON.stringify(d.datos)}`].join('\n');
  return { ok: d.ok, problemas: d.problemas, texto };
}

// una pieza solo toca lo suyo; al unir no se tocan las piezas ya aprobadas
async function archivosAjenos(repo, m, pieza) {
  const { stdout } = await sh('git', ['status', '--porcelain', '-uall', '-z', '--no-renames'], { cwd: repo });
  const tocados = stdout.split('\0').filter(Boolean).map((l) => l.slice(3)).filter((r) => !/^(node_modules|dist|tools\/shots)\//.test(r));
  if (m.modo === 'piezas') return tocados.filter((r) => !(r.startsWith(`piezas/${pieza}/`) || r === `src/piezas/${pieza}.js` || r.startsWith(`src/piezas/${pieza}/`) || r.startsWith('public/')));
  return tocados.filter((r) => /^(src\/)?piezas\//.test(r));
}

// guarda en el stash el avance de cada pieza por separado (solo sus archivos) y lo demas aparte
async function guardarAvances(P, m, modelo, resto) {
  const op = { cwd: P.repo };
  const { stdout } = await sh('git', ['status', '--porcelain', '-uall', '-z', '--no-renames'], op);
  const tocados = stdout.split('\0').filter(Boolean).map((l) => l.slice(3));
  if (m.modo === 'piezas') for (const x of m.encargos) {
    const id = piezaDe(x);
    const suyos = tocados.filter((r) => r.startsWith(`piezas/${id}/`) || r === `src/piezas/${id}.js` || r.startsWith(`src/piezas/${id}/`));
    if (suyos.length) await sh('git', ['stash', 'push', '-u', '-m', `gremio: fallo ${m.id}/${x.id} con ${modelo}`, '--', ...suyos], op);
  }
  if ((await sh('git', ['status', '--porcelain'], op)).stdout.trim()) await sh('git', ['stash', 'push', '-u', '-m', resto], op);
}

const VER = { '3d': 'un entorno 3D minimo. Si la pieza es de moverse o chocar, con piso cuadriculado y cajas de colores como referencia. Si es de como se ve algo (texturas, cuartos, luces, utileria), SOLO eso con su aspecto final: sin cajas de colores, sin alambres ni ayudas de depuracion, que tapan lo que hay que revisar', '2d': 'un canvas 2D minimo con cuadricula de referencia', pantalla: 'solo esa pantalla, sin juego detras' };
function reglasPieza(m, e, P) {
  const id = piezaDe(e);
  const listas = m.encargos.filter((x) => x.id !== e.id && P.st.encargos[x.clave]?.estado === 'hecho').map((x) => `src/piezas/${piezaDe(x)}.js`);
  return [
    '## Como se trabaja: PIEZA AISLADA',
    `Esto NO se integra al juego todavia. Haces una pieza llamada "${id}" que Edu va a abrir y probar sola:`,
    `- src/piezas/${id}.js: la logica reutilizable, exportada, sin crear pantallas ni arrancar nada al importarse. Recibe por parametro lo que necesite.`,
    `- piezas/${id}/index.html y piezas/${id}/main.js: la prueba. Muestra ${VER[e.escena] || 'lo minimo para probarla (3D si es de 3D, 2D si es de 2D)'}, y NADA mas del juego: ni intro, ni menus, ni otras partes. En index.html usa rutas relativas (./main.js).`,
    '- En una esquina pon un texto chico: que se prueba, que teclas usar y los valores en vivo que sirvan para saber si esta bien.',
    `- Solo puedes tocar esos archivos y public/. No importes ni cambies src/main.js. Puedes leer el codigo que ya existe para reusar ideas.`,
    listas.length ? `- Piezas ya aprobadas que puedes importar pero NO cambiar: ${listas.join(', ')}` : '',
    `- Rutas exactas: desde piezas/${id}/main.js importa con '../../src/piezas/${id}.js' (dos niveles arriba). Lo que esta en public/ se pide desde la raiz y sin "public": '/textures/x.png'.`,
    `- probar_juego abre directamente /piezas/${id}/, no el juego. No hace falta vite.config.js ni cambiar el index.html de la raiz.`,
  ].filter(Boolean).join('\n');
}

async function trabajoCodigo(taller, P, m, e, log, soloRescate = false) {
  if (!P.repo) return { ok: false, motivo: 'el proyecto no tiene repo de codigo' };
  const pieza = piezaDe(e);
  const detalle = [e.detalle, m.modo === 'piezas' ? reglasPieza(m, e, P) : '',
    e.notas?.length ? `## Edu ya lo probo y lo regreso\nLo que hiciste antes sigue en el repo. Corrige esto, lo ultimo es lo mas reciente:\n${e.notas.map((n) => `- ${n}`).join('\n')}` : ''].filter(Boolean).join('\n\n');
  const encargo = { id: `${m.id}/${e.id}`, oficio: m.nombre || m.id, proyecto: P.pid, titulo: e.titulo, detalle };
  const esGit = existsSync(path.join(P.repo, '.git'));
  // partir siempre de un repo limpio: lo que haya quedado suelto se guarda aparte
  if (esGit && (await sh('git', ['status', '--porcelain'], { cwd: P.repo })).stdout.trim()) {
    await guardarAvances(P, m, 'un intento interrumpido', `gremio: restos antes de ${m.id}/${e.id}`).catch((err) => log({ tipo: 'error', texto: `stash: ${err.message.slice(0, 200)}` }));
    log({ tipo: 'modelo', texto: 'habia cambios sueltos en el repo: guardados en git stash' });
  }
  // mesas con "prueba": "juego": no basta compilar, el juego debe abrir y verse
  const rutaCaptura = path.join(m.carpeta, `${e.id}-${Date.now().toString(36)}.png`);
  const probar = m.prueba !== 'juego' && m.modo !== 'piezas' ? null : async () => {
    const malo = (t) => ({ ok: false, problemas: [t], texto: `FALLA:\n- ${t}` });
    if (m.modo === 'piezas' && !existsSync(path.join(P.repo, 'piezas', pieza, 'index.html'))) return malo(`todavia no existe piezas/${pieza}/index.html`);
    if (esGit && pideAprobar(m)) {
      const ajenos = await archivosAjenos(P.repo, m, pieza);
      if (ajenos.length) return malo(`cambiaste archivos que no te tocan: ${ajenos.slice(0, 8).join(', ')}. Dejalos como estaban (git show HEAD:ruta te da el original)`);
    }
    return probarJuego(P.repo, path.join(P.raiz, rutaCaptura), { exigeIntro: e.exige_intro, movimiento: e.movimiento ?? m.movimiento, choques: e.choques ?? m.choques, ruta: rutaPieza(m, e), escena: e.escena });
  };
  const revisarCheck = async () => {
    const pkg = await leerJSON(path.join(P.repo, 'package.json'), {});
    if (!pkg.scripts?.check) return null;
    log({ tipo: 'modelo', texto: 'verificando con npm run check...' });
    try { await sh('bash', ['-lc', 'npm run check'], { cwd: P.repo, timeout: 300000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, CI: '1', NO_COLOR: '1' } }); log({ tipo: 'modelo', texto: 'npm run check paso' }); return null; }
    catch (err) { return ((err.stdout || '') + (err.stderr || '')).trim().split('\n').slice(-6).join(' | ').slice(0, 300) || 'error'; }
  };
  // si un intento anterior de esta pieza fallo, seguir desde ahi en vez de empezar de cero
  const marca = `gremio: fallo ${m.id}/${e.id} con `;
  const guardados = async () => (await sh('git', ['stash', 'list', '--format=%gd%x09%gs'], { cwd: P.repo })).stdout.split('\n').filter((l) => l.includes(marca)).map((l) => l.split('\t')[0]);
  let r = null;
  if (esGit && m.modo === 'piezas') {
    // se prueban del mas nuevo al mas viejo; lo aplicado se puede quitar porque sigue guardado en el stash
    const suyos = [`piezas/${pieza}`, `src/piezas/${pieza}`, `src/piezas/${pieza}.js`];
    const poner = async (g) => {
      await sh('git', ['reset', '--hard', '-q'], { cwd: P.repo });
      await sh('git', ['clean', '-fdq', '--', ...suyos], { cwd: P.repo });
      await sh('git', ['stash', 'apply', g], { cwd: P.repo });
    };
    const lista = (await guardados()).slice(0, 3);
    let primera = null;
    try {
      for (const g of lista) {
        await poner(g);
        log({ tipo: 'modelo', texto: 'se recupero el avance de un intento anterior; probandolo...' });
        const pr = await probar();
        log({ tipo: 'herramienta', nombre: 'probar_juego', resumen: pr.ok ? 'el avance ya funciona' : 'el avance todavia falla', salida: pr.texto.slice(0, 600) });
        primera ||= pr;
        if (e.notas?.length) break;
        if (pr.ok && !(await revisarCheck())) { r = { ok: true, resumen: 'un intento anterior ya funcionaba: se rescato' }; break; }
      }
      if (!r && lista.length) {
        if (lista.length > 1 && !e.notas?.length) await poner(lista[0]);
        encargo.detalle += `\n\n## Ya hay avance\nOtro intento dejo archivos de esta pieza en el repo. Leelos y sigue desde ahi. La prueba dice:\n${primera.texto.slice(0, 1500)}`;
      }
    } catch (err) {
      await sh('git', ['reset', '--hard', '-q'], { cwd: P.repo }).catch(() => {});
      log({ tipo: 'error', texto: `no se pudo recuperar el avance: ${(err.stderr || err.message).slice(0, 200)}` });
    }
  }
  if (!r && soloRescate) {      // sin modelo: dejar limpio, el avance sigue en el stash
    await sh('git', ['reset', '--hard', '-q'], { cwd: P.repo });
    await sh('git', ['clean', '-fdq', '--', `piezas/${pieza}`, `src/piezas/${pieza}`, `src/piezas/${pieza}.js`], { cwd: P.repo });
    return { ok: false };
  }
  if (!r) {
    r = await correrEncargo({ probar, encargo, taller, repo: P.repo, raiz: P.raiz, assets: resumenAssets(P), maxPasos: e.max_pasos || m.max_pasos || 40, log, cancelado: () => false });
    // el modelo dice que termino: comprobarlo nosotros
    const malo = r.ok && await revisarCheck();
    if (malo) { r = { ok: false, motivo: `dijo que termino pero npm run check fallo: ${malo}` }; log({ tipo: 'error', texto: r.motivo }); }
  }
  if (r.ok && probar) {
    r.archivos = [rutaCaptura];
    log({ tipo: 'asset', clase: 'imagen', ruta: rutaCaptura, texto: 'captura del juego despues de la intro' });
  }
  // si fallo, sus cambios no deben colarse en el commit de otro encargo
  if (!r.ok && esGit && (await sh('git', ['status', '--porcelain'], { cwd: P.repo })).stdout.trim()) {
    await guardarAvances(P, m, taller.modelo, m.modo === 'piezas' ? `gremio: restos de ${m.id}/${e.id}` : `gremio: fallo ${m.id}/${e.id} con ${taller.modelo}`).catch((err) => log({ tipo: 'error', texto: `stash: ${err.message.slice(0, 200)}` }));
    log({ tipo: 'modelo', texto: 'cambios del intento fallido guardados en git stash (el repo queda limpio)' });
  }
  if (r.ok && esGit) {
    try {
      const excl = path.join(P.repo, '.git', 'info', 'exclude');
      const act = await fs.readFile(excl, 'utf8').catch(() => '');
      const faltan = ['node_modules/', 'dist/', 'tools/shots/'].filter((x) => !act.split('\n').includes(x));
      if (faltan.length) await fs.appendFile(excl, (act && !act.endsWith('\n') ? '\n' : '') + faltan.join('\n') + '\n');
      await sh('git', ['add', '-A'], { cwd: P.repo });
      const a = ['-c', `user.name=${taller.modelo}`, '-c', `user.email=${taller.modelo.replace(/[^\w.-]/g, '_')}@gremio.local`];
      await sh('git', [...a, 'commit', '-m', `[${m.id}] ${e.titulo}`], { cwd: P.repo });
      r.commit = (await sh('git', ['rev-parse', '--short', 'HEAD'], { cwd: P.repo })).stdout.trim();
      for (const g of (await guardados()).reverse()) await sh('git', ['stash', 'drop', g], { cwd: P.repo }).catch(() => {});   // sus intentos fallidos ya no hacen falta
      log({ tipo: 'commit', texto: `commit ${r.commit} firmado por ${taller.modelo}` });
    } catch (err) { log({ tipo: 'error', texto: `commit: ${(err.stderr || err.message).slice(0, 200)}` }); }
  }
  return r;
}

// productor: agrega encargos a las otras mesas (automatico, sin aprobacion)
async function trabajoPlan(taller, P, m, e, log) {
  const design = await leerDesign(P);
  const mesas = P.mesas.filter((x) => x.id !== m.id && !x.cerrada).map((x) => `- ${x.id} (${x.tipo}): ${x.objetivo || x.nombre || ''} · ya tiene: ${x.encargos.map((y) => y.titulo).join('; ') || 'nada'}`).join('\n');
  const { texto, tokens } = await chat(taller, [
    { role: 'system', content: [
      `Eres el productor del gremio para "${P.pid}". Repartes trabajo nuevo entre las mesas existentes.`,
      'Cada encargo debe ser chico (un modelo local lo termina en menos de 30 pasos), concreto y verificable.',
      'Para mesas de imagen, el detalle es la descripcion visual (se usa como prompt, en ingles).',
      'Responde SOLO una lista JSON: [{"mesa":"id","titulo":"...","detalle":"...","escena":"3d|2d|pantalla (solo en mesas de piezas)"}]',
      '', '## Mesas', mesas, '', '## DESIGN.md', design,
    ].join('\n') },
    { role: 'user', content: `${e.titulo}\n\n${e.detalle}` },
  ], 0.4);
  log({ tipo: 'contexto', tokens, ctx: taller.ctx });
  let lista;
  try { lista = extraerJSON(texto); } catch (err) { return { ok: false, motivo: err.message }; }
  const validas = new Set(P.mesas.filter((x) => !x.cerrada).map((x) => x.id));
  const n = await mutar(P.pid, async (P2) => {
    let n = 0;
    for (const it of lista.slice(0, 20)) {
      if (!validas.has(it.mesa) || it.mesa === m.id || !it.titulo || !it.detalle) continue;
      const id = `p${Date.now().toString(36)}${n}`;
      ((P2.st.extras ||= {})[it.mesa] ||= []).push({ id, titulo: it.titulo, detalle: it.detalle, ...(VER[it.escena] ? { escena: it.escena } : {}), de: `${m.id}/${e.id}` });
      const sm = estMesa(P2, P2.mesas.find((x) => x.id === it.mesa));
      if (sm.estado === 'terminada') sm.estado = 'activa';
      n++;
      log({ tipo: 'asset', clase: 'texto', texto: `+ ${it.mesa}: ${it.titulo}` });
    }
    return n;
  });
  if (!n) return { ok: false, motivo: 'no propuso encargos validos' };
  return { ok: true, resumen: `${n} encargos repartidos` };
}

// ---------------- jugar: un servidor de vite a la vez, abierto a la red local ----------------
const PUERTO_JUEGO = Number(process.env.GREMIO_PUERTO_JUEGO || 5180);
let juego = null;
async function jugar(pid) {
  const P = await proyecto(pid);
  if (juego?.pid === pid && juego.hijo.exitCode === null && juego.hijo.signalCode === null) return PUERTO_JUEGO;
  if (juego && juego.hijo.exitCode === null && juego.hijo.signalCode === null) await new Promise((r) => { juego.hijo.once('exit', r); juego.hijo.kill('SIGKILL'); });
  const vite = P.repo && comandoVite(P.repo, '0.0.0.0', PUERTO_JUEGO);
  if (!vite) throw new Error('este proyecto no tiene un juego web instalado');
  const hijo = spawn(process.execPath, vite, { cwd: P.repo, stdio: 'ignore' });
  hijo.on('error', () => {});
  juego = { pid, hijo };
  for (let i = 0; i < 40 && hijo.exitCode === null; i++) {
    if (await fetch(`http://127.0.0.1:${PUERTO_JUEGO}/`).then(() => true, () => false)) return PUERTO_JUEGO;
    await new Promise((r) => setTimeout(r, 250));
  }
  hijo.kill('SIGKILL');
  throw new Error(`no se pudo abrir el juego en el puerto ${PUERTO_JUEGO}`);
}
process.on('exit', () => juego?.hijo.kill('SIGKILL'));
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => process.exit(0));

// ---------------- vista ----------------
async function vista() {
  const est = await estudio();
  const ts = await talleresCfg();
  const talleres = await Promise.all(ts.map(async (t) => {
    const L = await infoLab(t);
    return { id: t.id, nota: t.nota || '', enLinea: L.enLinea, labCorriendo: !!L.labCorriendo, enUso: enUsoAjeno(t, L), gpu: L.gpu,
      habilitado: est.talleres[t.id]?.habilitado !== false, ocupado: ocupados.get(t.id) || null,
      sesion: sesiones.has(t.id) ? { modelo: sesiones.get(t.id).modelo } : null };
  }));
  const proyectos = [];
  for (const pid of Object.keys(await proyectosCfg())) {
    let P; try { P = await proyecto(pid); } catch (err) { proyectos.push({ id: pid, error: err.message, mesas: [] }); continue; }
    const mesas = [];
    for (const m of P.mesas) {
      const sm = P.st.mesas[m.id] || { estado: 'activa' };
      const ests = m.encargos.map((e) => P.st.encargos[e.clave]?.estado || 'pendiente');
      const enCurso = [...ocupados.values()].find((o) => o.proyecto === pid && o.clave.startsWith(`${m.id}/`));
      const bloqueada = (m.despues_de || []).filter((d) => P.st.mesas[d]?.estado !== 'terminada');
      const porAprobar = m.encargos.filter((e) => P.st.encargos[e.clave]?.estado === 'por_aprobar');
      mesas.push({ id: m.id, nombre: m.nombre || m.id, tipo: m.tipo, objetivo: m.objetivo || '', carpeta: m.carpeta,
        estado: enCurso ? 'trabajando' : porAprobar.length && sm.estado === 'activa' ? 'por-aprobar' : (sm.estado === 'activa' && (bloqueada.length || sm.espera) ? 'esperando' : sm.estado),
        porAprobar: porAprobar.map((e) => ({ id: e.id, titulo: e.titulo, ruta: rutaPieza(m, e) })),
        motivo: sm.motivo || (bloqueada.length ? `espera a: ${bloqueada.join(', ')}` : (!enCurso && sm.estado === 'activa' && sm.espera) || null),
        progreso: { hechos: ests.filter((x) => x === 'hecho').length, total: ests.length, fallidos: ests.filter((x) => x === 'fallido').length },
        actual: enCurso || null, ultimo: sm.ultimo || null, candidatos: await candidatos(m) });
    }
    proyectos.push({ id: pid, nombre: P.plan.nombre || pid, pausado: !!P.st.pausado, repo: P.repo, mesas });
  }
  return { fabrica: est.fabrica, labApagado: !!est.labApagado, talleres, proyectos, tick: TICK_S };
}

async function detalleMesa(pid, mid) {
  const P = await proyecto(pid);
  const m = P.mesas.find((x) => x.id === mid);
  if (!m) throw new Error('mesa no encontrada');
  return { ...m, estado: P.st.mesas[m.id] || { estado: 'activa' }, candidatos: await candidatos(m),
    encargos: m.encargos.map((e) => ({ ...e, ruta: m.tipo === 'codigo' ? rutaPieza(m, e) : null, probable: m.modo !== 'piezas' || (!!P.repo && existsSync(path.join(P.repo, 'piezas', piezaDe(e), 'index.html'))), espera: depsEnc(m, e).filter((d) => P.st.encargos[`${m.id}/${d}`]?.estado !== 'hecho'), ...(P.st.encargos[e.clave] || { estado: 'pendiente', intentos: [] }) })) };
}

// ---------------- HTTP ----------------
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.md': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8' };
function json(res, code, d) { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(d)); }
async function cuerpo(req) { let s = ''; for await (const c of req) s += c; return s ? JSON.parse(s) : {}; }

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const M = req.method;
  let k;
  try {
    if (M === 'GET' && (p === '/' || p === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(await fs.readFile(path.join(AQUI, 'public', 'index.html')));
    }
    if (M === 'GET' && p === '/api/estado') return json(res, 200, await vista());
    if (M === 'GET' && p === '/api/eventos') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': hola\n\n'); clientes.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 20000);
      req.on('close', () => { clearInterval(ping); clientes.delete(res); });
      return;
    }
    if (M === 'POST' && p === '/api/fabrica') {
      const b = await cuerpo(req); const est = await estudio();
      est.fabrica = !!b.encendida; await guardarEstudio(est);
      emitir({ tipo: 'fabrica', texto: est.fabrica ? 'fabrica encendida' : 'fabrica apagada' }); emitir({ tipo: 'refrescar' });
      if (est.fabrica) despachar().catch(() => {});
      else for (const t of await talleresCfg()) if (sesiones.has(t.id) && !ocupados.has(t.id)) await soltar(t);
      return json(res, 200, { fabrica: est.fabrica });
    }
    if ((k = p.match(/^\/api\/talleres\/([\w-]+)(\/soltar)?$/)) && M === 'POST') {
      const t = (await talleresCfg()).find((x) => x.id === k[1]);
      if (!t) return json(res, 404, { error: 'taller no encontrado' });
      if (k[2]) { if (ocupados.has(t.id)) return json(res, 400, { error: 'esta trabajando' }); await soltar(t); return json(res, 200, { ok: true }); }
      const b = await cuerpo(req); const est = await estudio();
      (est.talleres[t.id] ||= {}).habilitado = !!b.habilitado; await guardarEstudio(est);
      emitir({ tipo: 'refrescar' }); return json(res, 200, est.talleres[t.id]);
    }
    if ((k = p.match(/^\/api\/mesas\/([\w-]+)\/([\w-]+)$/))) {
      if (M === 'GET') return json(res, 200, await detalleMesa(k[1], k[2]));
      if (M === 'POST') {
        const b = await cuerpo(req);
        const sm = await mutar(k[1], async (P) => {
          const m = P.mesas.find((x) => x.id === k[2]); if (!m) throw new Error('mesa no encontrada');
          const sm = estMesa(P, m);
          if (b.estado === 'activa') {            // reanudar: los fallidos vuelven a intentarse desde el primer candidato
            for (const e of m.encargos) { const se = P.st.encargos[e.clave]; if (se?.estado === 'fallido') { se.estado = 'pendiente'; se.intentos = []; } }
            Object.assign(sm, { estado: 'activa', motivo: null });
          } else if (b.estado === 'pausada') Object.assign(sm, { estado: 'pausada' });
          return sm;
        });
        emitir({ tipo: 'refrescar' });
        if (b.estado === 'activa') despachar().catch(() => {});
        return json(res, 200, sm);
      }
    }
    if ((k = p.match(/^\/api\/mesas\/([\w-]+)\/([\w-]+)\/encargos$/)) && M === 'POST') {
      const b = await cuerpo(req);
      if (!b.titulo || !b.detalle) return json(res, 400, { error: 'falta titulo o detalle' });
      const e = { id: `u${Date.now().toString(36)}`, titulo: b.titulo, detalle: b.detalle, ...(VER[b.escena] ? { escena: b.escena } : {}), ...(b.cantidad ? { cantidad: Number(b.cantidad) } : {}) };
      await mutar(k[1], async (P) => {
        const m = P.mesas.find((x) => x.id === k[2]); if (!m) throw new Error('mesa no encontrada');
        ((P.st.extras ||= {})[m.id] ||= []).push(e);
        const sm = estMesa(P, m); if (sm.estado === 'terminada') sm.estado = 'activa';
      });
      emitir({ tipo: 'refrescar' }); despachar().catch(() => {});
      return json(res, 200, e);
    }
    if ((k = p.match(/^\/api\/encargos\/([\w-]+)\/([\w-]+)\/([\w-]+)\/rehacer$/)) && M === 'POST') {
      await mutar(k[1], async (P) => {
        const se = P.st.encargos[`${k[2]}/${k[3]}`];
        if (se && se.estado !== 'corriendo') { se.estado = 'pendiente'; se.intentos = []; }
        const m = P.mesas.find((x) => x.id === k[2]); const sm = m && estMesa(P, m);
        if (sm && sm.estado === 'terminada') sm.estado = 'activa';
      });
      emitir({ tipo: 'refrescar' }); despachar().catch(() => {});
      return json(res, 200, { ok: true });
    }
    if ((k = p.match(/^\/api\/encargos\/([\w-]+)\/([\w-]+)\/([\w-]+)\/espera$/)) && M === 'POST') {
      const b = await cuerpo(req);
      await mutar(k[1], async (P) => {
        const m = P.mesas.find((x) => x.id === k[2]); const e = m?.encargos.find((x) => x.id === k[3]);
        if (!e || estEnc(P, e).estado !== 'pendiente') throw new Error('solo se cambia el orden de un encargo pendiente');
        const a = [...new Set(b.a || [])].filter((id) => id !== e.id && m.encargos.some((x) => x.id === id));
        const orden = new Map(m.encargos.map((x) => [x.id, x === e ? a : [...depsEnc(m, x)]]));
        // si el otro solo esperaba a este por haberse agregado despues, deja de esperarlo: asi se invierte el orden
        for (const id of a) {
          const x = m.encargos.find((y) => y.id === id);
          if (orden.get(id).includes(e.id) && !x.despues_de) { orden.set(id, orden.get(id).filter((y) => y !== e.id)); estEnc(P, x).despues_de = orden.get(id); }
        }
        const llega = (id, vistos = new Set()) => (orden.get(id) || []).some((d) => d === e.id || (!vistos.has(d) && llega(d, vistos.add(d))));
        if (a.some((id) => llega(id))) throw new Error('asi se esperarian uno al otro y nunca empezarian');
        estEnc(P, e).despues_de = a;
      });
      emitir({ tipo: 'refrescar' }); despachar().catch(() => {});
      return json(res, 200, { ok: true });
    }
    if ((k = p.match(/^\/api\/encargos\/([\w-]+)\/([\w-]+)\/([\w-]+)\/(aprobar|regresar)$/)) && M === 'POST') {
      const b = await cuerpo(req);
      const nota = String(b.nota || '').trim().slice(0, 3000);
      if (k[4] === 'regresar' && nota.length < 5) return json(res, 400, { error: 'di que esta mal, para que el modelo lo corrija' });
      await mutar(k[1], async (P) => {
        const se = P.st.encargos[`${k[2]}/${k[3]}`];
        if (!se || !['por_aprobar', 'hecho'].includes(se.estado)) throw new Error('ese encargo no esta esperando tu revision');
        if (k[4] === 'aprobar') se.estado = 'hecho';
        else { (se.notas ||= []).push(nota); se.estado = 'pendiente'; se.intentos = []; }
        const m = P.mesas.find((x) => x.id === k[2]); const sm = m && estMesa(P, m);
        if (sm?.estado === 'terminada') sm.estado = 'activa';
      });
      emitir({ tipo: 'refrescar' }); despachar().catch(() => {});
      return json(res, 200, { ok: true });
    }
    if ((k = p.match(/^\/api\/log\/([\w-]+)\/([\w-]+)\/([\w-]+)$/)) && M === 'GET') {
      const P = await proyecto(k[1]);
      const txt = await fs.readFile(path.join(P.raiz, '.gremio', 'logs', `${k[2]}__${k[3]}.jsonl`), 'utf8').catch(() => '');
      return json(res, 200, txt.split('\n').filter(Boolean).map((l) => JSON.parse(l)));
    }
    if ((k = p.match(/^\/api\/archivo\/([\w-]+)$/)) && M === 'GET') {
      const P = await proyecto(k[1]);
      const abs = path.resolve(P.raiz, url.searchParams.get('ruta') || '');
      if (!abs.startsWith(P.raiz + path.sep)) return json(res, 400, { error: 'ruta fuera del proyecto' });
      await fs.access(abs);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream' });
      return createReadStream(abs).pipe(res);
    }
    if (M === 'POST' && p === '/api/lab') {
      const b = await cuerpo(req); const est = await estudio();
      const ts = await talleresCfg();
      const fuera = (await Promise.all(ts.map(async (t) => ((await infoLab(t, true)).enLinea ? null : t.id)))).filter(Boolean);
      est.labApagado = !b.encendido; est.labPorPrender = b.encendido ? fuera : []; await guardarEstudio(est);
      const errores = (await Promise.all(ts.map(async (t) => {
        if (fuera.includes(t.id)) { labAplicado.delete(t.id); return null; }   // apagada: sostenerLab lo aplica cuando vuelva
        return b.encendido ? prenderLab(t) : apagarLab(t);
      }))).filter(Boolean);
      if (b.encendido) labAplicado.clear();
      emitir({ tipo: 'fabrica', texto: b.encendido ? 'lab-modelos encendido: vuelve a su horario' : 'lab-modelos apagado' }); emitir({ tipo: 'refrescar' });
      despachar().catch(() => {});
      return errores.length ? json(res, 500, { error: errores.join(' · ') }) : json(res, 200, { labApagado: est.labApagado });
    }
    if (M === 'POST' && p === '/api/proyectos') {
      const b = await cuerpo(req);
      const r = await crearProyecto(BASE_PROYECTOS, b, await proyectosCfg());
      emitir({ tipo: 'fabrica', texto: `proyecto nuevo: ${r.id}` }); emitir({ tipo: 'refrescar' });
      despachar().catch(() => {});
      return json(res, 200, r);
    }
    if ((k = p.match(/^\/api\/proyectos\/([\w-]+)\/jugar$/)) && M === 'POST') return json(res, 200, { puerto: await jugar(k[1]) });
    if ((k = p.match(/^\/api\/proyectos\/([\w-]+)$/)) && M === 'POST') {
      const b = await cuerpo(req);
      await mutar(k[1], async (P) => { P.st.pausado = !!b.pausado; });
      emitir({ tipo: 'refrescar' }); despachar().catch(() => {});
      return json(res, 200, { pausado: !!b.pausado });
    }
    if (M === 'POST' && p === '/api/despachar') { await despachar(); return json(res, 200, { ok: true }); }
    json(res, 404, { error: 'no encontrado' });
  } catch (err) { json(res, 400, { error: err.message }); }
}).listen(PUERTO, '0.0.0.0', () => console.log(`gremio · estudio de mesas en http://0.0.0.0:${PUERTO}`));

async function recuperar() {
  for (const pid of Object.keys(await proyectosCfg())) {
    try {
      await mutar(pid, async (P) => {
        for (const [clave, se] of Object.entries(P.st.encargos)) if (se.estado === 'corriendo') { se.estado = 'pendiente'; console.log(`recuperado ${pid}/${clave}`); }
      });
    } catch (err) { console.error(`recuperar ${pid}:`, err.message); }
  }
  // un reinicio deja modelos cargados y el candado del lab tomado: soltarlos (si la fabrica sigue, los vuelve a tomar)
  // y esperar a que terminen: cargar un modelo mientras vuelve el servicio normal los hace pelear por la VRAM y el puerto
  await Promise.all((await talleresCfg()).map((t) => soltar(t).catch(() => {})));
}
recuperar().finally(() => { preparado = true; despachar().catch(() => {}); setInterval(() => despachar().catch((err) => console.error('despachar:', err.message)), TICK_S * 1000); });
