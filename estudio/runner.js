// Runner propio del gremio: un loop de agente con herramientas limitadas,
// presupuesto de contexto y salida recortada para no reventar modelos chicos.
import { spawn } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_SALIDA = 4000; // caracteres por resultado de herramienta

const PERMITIDOS = new Set([
  'npm', 'npx', 'node', 'ls', 'cat', 'mkdir', 'mv', 'rm', 'cp', 'touch',
  'head', 'tail', 'grep', 'find', 'wc', 'git',
]);
const GIT_PERMITIDOS = new Set(['status', 'diff', 'log', 'show', 'add', 'mv', 'rm']);

function recortar(texto) {
  if (texto.length <= MAX_SALIDA) return texto;
  const mitad = MAX_SALIDA / 2;
  return texto.slice(0, mitad) + `\n... [${texto.length - MAX_SALIDA} caracteres omitidos] ...\n` + texto.slice(-mitad);
}

function dentroDelRepo(repo, rel) {
  const abs = path.resolve(repo, rel || '.');
  if (abs !== repo && !abs.startsWith(repo + path.sep)) throw new Error(`ruta fuera del repo: ${rel}`);
  return abs;
}

export function validarComando(cmd) {
  const limpio = cmd.replace(/2>&1/g, '');
  if (/[;&|`<>]|\$\(/.test(limpio)) return 'no se permiten ; && | > < ` ni $( ): un comando a la vez';
  const partes = limpio.trim().split(/\s+/);
  const prog = partes[0];
  if (!PERMITIDOS.has(prog)) return `comando no permitido: ${prog}. Permitidos: ${[...PERMITIDOS].join(', ')}`;
  if (prog === 'git' && !GIT_PERMITIDOS.has(partes[1])) return `git ${partes[1]} no permitido (el commit lo hace el estudio al terminar)`;
  for (const p of partes.slice(1)) {
    if (p.startsWith('/') || p.split('/').includes('..') || p.startsWith('~')) return `argumento fuera del repo: ${p}`;
  }
  return null;
}

function ejecutar(cmd, cwd, timeoutMs = 180000) {
  return new Promise((resolve) => {
    const hijo = spawn('bash', ['-lc', cmd], { cwd, env: { ...process.env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' } });
    let salida = '';
    const add = (d) => { salida += d.toString(); if (salida.length > 200000) salida = salida.slice(-200000); };
    hijo.stdout.on('data', add);
    hijo.stderr.on('data', add);
    const t = setTimeout(() => { hijo.kill('SIGKILL'); salida += `\n[timeout ${timeoutMs / 1000}s]`; }, timeoutMs);
    hijo.on('close', (code) => { clearTimeout(t); resolve({ code, salida: salida.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '') }); });
  });
}

// POST JSON sin el limite de 5 minutos de fetch: los modelos locales pueden tardar mucho en un paso
function postJSON(url, headers, cuerpo, timeoutMs) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const datos = Buffer.from(JSON.stringify(cuerpo));
    const req = lib.request(u, { method: 'POST', headers: { ...headers, 'Content-Length': datos.length } }, (res) => {
      let txt = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { txt += c; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error(`HTTP ${res.statusCode}: ${txt.slice(0, 400)}`));
        try { resolve(JSON.parse(txt)); } catch { reject(new Error('respuesta no es JSON: ' + txt.slice(0, 200))); }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`el modelo no respondio en ${Math.round(timeoutMs / 1000)} s`)));
    req.on('error', reject);
    req.end(datos);
  });
}

const HERRAMIENTAS = [
  { type: 'function', function: { name: 'listar', description: 'Lista archivos de una carpeta del repo (sin node_modules ni .git).', parameters: { type: 'object', properties: { ruta: { type: 'string', description: 'carpeta relativa al repo, por defecto .' } } } } },
  { type: 'function', function: { name: 'leer', description: 'Lee un archivo del repo.', parameters: { type: 'object', properties: { ruta: { type: 'string' } }, required: ['ruta'] } } },
  { type: 'function', function: { name: 'escribir', description: 'Crea o reemplaza un archivo completo del repo.', parameters: { type: 'object', properties: { ruta: { type: 'string' }, contenido: { type: 'string' } }, required: ['ruta', 'contenido'] } } },
  { type: 'function', function: { name: 'ejecutar', description: 'Ejecuta UN comando en la raiz del repo (npm, npx, node, ls, cat, mkdir, mv, rm, cp, grep, git status/diff/log/add). Sin ; && | ni redirecciones.', parameters: { type: 'object', properties: { comando: { type: 'string' } }, required: ['comando'] } } },
  { type: 'function', function: { name: 'terminar', description: 'Marca el encargo como hecho. Llamalo solo cuando todo funcione.', parameters: { type: 'object', properties: { resumen: { type: 'string' } }, required: ['resumen'] } } },
];

async function listar(repo, rel) {
  const base = dentroDelRepo(repo, rel);
  const out = [];
  async function walk(dir, prof) {
    if (prof > 4 || out.length > 300) return;
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const p = path.join(dir, e.name);
      out.push(path.relative(repo, p) + (e.isDirectory() ? '/' : ''));
      if (e.isDirectory()) await walk(p, prof + 1);
    }
  }
  await walk(base, 0);
  return out.join('\n') || '(vacio)';
}

async function usarHerramienta(nombre, args, repo) {
  switch (nombre) {
    case 'listar': return await listar(repo, args.ruta);
    case 'leer': return recortar(await fs.readFile(dentroDelRepo(repo, args.ruta), 'utf8'));
    case 'escribir': {
      const abs = dentroDelRepo(repo, args.ruta);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, args.contenido ?? '');
      return `ok: ${args.ruta} (${(args.contenido ?? '').length} caracteres)`;
    }
    case 'ejecutar': {
      const err = validarComando(args.comando || '');
      if (err) return `RECHAZADO: ${err}`;
      const { code, salida } = await ejecutar(args.comando, repo);
      return `codigo de salida ${code}\n${recortar(salida)}`;
    }
    default: return `herramienta desconocida: ${nombre}`;
  }
}

async function leerSiExiste(p) {
  try { return await fs.readFile(p, 'utf8'); } catch { return ''; }
}

// opciones: { encargo, taller, repo, maxPasos, log(evento), cancelado() }
export async function correrEncargo({ encargo, taller, repo, maxPasos = 40, log, cancelado }) {
  const agents = await leerSiExiste(path.join(repo, 'AGENTS.md'));
  const design = await leerSiExiste(path.join(repo, 'DESIGN.md'));
  const presupuesto = Math.floor((taller.ctx || 32768) * 0.8);

  const sistema = [
    `Eres un miembro del gremio con el oficio "${encargo.oficio}". Trabajas solo en el repo del proyecto "${encargo.proyecto}".`,
    'Reglas: haz SOLO lo que pide el encargo, nada de milestones futuros. Usa las herramientas una a la vez.',
    'Escribe archivos completos con "escribir". Comprueba tu trabajo con "ejecutar". Cuando todo funcione llama a "terminar".',
    'No hagas commit ni push: el estudio hace el commit al terminar.',
    '', '## AGENTS.md', agents, '', '## DESIGN.md', design,
  ].join('\n');

  const mensajes = [
    { role: 'system', content: sistema },
    { role: 'user', content: `Encargo ${encargo.id}: ${encargo.titulo}\n\n${encargo.detalle}` },
  ];

  const headers = { 'Content-Type': 'application/json' };
  if (taller.apiKeyEnv && process.env[taller.apiKeyEnv]) headers.Authorization = `Bearer ${process.env[taller.apiKeyEnv]}`;

  let tokens = 0;
  for (let paso = 1; paso <= maxPasos; paso++) {
    if (cancelado()) return { ok: false, motivo: 'cancelado', pasos: paso - 1, tokens };
    log({ tipo: 'paso', paso, maxPasos });

    let resp;
    try {
      const espera = (taller.timeoutMin || 30) * 60000;
      resp = await postJSON(`${taller.url}/chat/completions`, headers,
        { model: taller.modelo, messages: mensajes, tools: HERRAMIENTAS, tool_choice: 'auto', temperature: 0.3 }, espera);
    } catch (e) {
      log({ tipo: 'error', texto: `fallo al llamar al modelo: ${e.message}` });
      return { ok: false, motivo: e.message, pasos: paso, tokens };
    }

    tokens = resp.usage?.prompt_tokens ?? tokens;
    log({ tipo: 'contexto', tokens, presupuesto, ctx: taller.ctx });
    const msg = resp.choices?.[0]?.message || {};
    const llamadas = msg.tool_calls || [];
    mensajes.push({ role: 'assistant', content: msg.content || '', ...(llamadas.length ? { tool_calls: llamadas } : {}) });
    if (msg.content) log({ tipo: 'modelo', texto: msg.content.slice(0, 2000) });

    if (!llamadas.length) {
      mensajes.push({ role: 'user', content: 'Sigue trabajando con las herramientas. Si ya terminaste y todo funciona, llama a "terminar".' });
      continue;
    }

    for (const ll of llamadas) {
      const nombre = ll.function?.name;
      let args = {};
      try { args = JSON.parse(ll.function?.arguments || '{}'); } catch {
        mensajes.push({ role: 'tool', tool_call_id: ll.id, content: 'ERROR: argumentos no son JSON valido' });
        log({ tipo: 'herramienta', nombre, resumen: 'JSON invalido' });
        continue;
      }
      if (nombre === 'terminar') {
        log({ tipo: 'fin', texto: args.resumen || '' });
        return { ok: true, resumen: args.resumen || '', pasos: paso, tokens };
      }
      let resultado;
      try { resultado = await usarHerramienta(nombre, args, repo); } catch (e) { resultado = `ERROR: ${e.message}`; }
      const etiqueta = nombre === 'ejecutar' ? args.comando : (args.ruta || '.');
      log({ tipo: 'herramienta', nombre, resumen: etiqueta, salida: resultado.slice(0, 600) });
      mensajes.push({ role: 'tool', tool_call_id: ll.id, content: resultado });
    }

    if (tokens > presupuesto) {
      log({ tipo: 'error', texto: `contexto en ${tokens} de ${taller.ctx}: se detiene antes de reventar` });
      return { ok: false, motivo: 'contexto agotado', pasos: paso, tokens };
    }
  }
  return { ok: false, motivo: `sin terminar en ${maxPasos} pasos`, pasos: maxPasos, tokens };
}

export { ejecutar };
