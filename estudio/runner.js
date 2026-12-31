// Runner propio del gremio: un loop de agente con herramientas limitadas,
// presupuesto de contexto y salida recortada para no reventar modelos chicos.
import { spawn } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_SALIDA = 4000; // caracteres por resultado de herramienta
const MAX_LECTURA = 14000; // al leer codigo: suficiente para no esconder la mitad del archivo
const MAX_RESPUESTA = 12000; // tokens por paso: corta razonamientos que no acaban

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
  if (/^(npx\s+(-\S+\s+)*)?vite(\s+(dev|serve|preview|--\S+).*)?$/.test(limpio.trim()) || /^npm\s+(run\s+)?(dev|start|preview|serve)\b/.test(limpio.trim())) return 'ese comando deja un servidor abierto y nunca termina. Para ver el juego usa probar_juego (ya levanta su propio servidor) o npm run shot';
  return null;
}

export function ejecutar(cmd, cwd, timeoutMs = 180000) {
  return new Promise((resolve) => {
    const hijo = spawn('bash', ['-lc', cmd], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' } });
    let salida = '';
    const add = (d) => { salida += d.toString(); if (salida.length > 200000) salida = salida.slice(-200000); };
    hijo.stdout.on('data', add);
    hijo.stderr.on('data', add);
    let listo = false;
    const matar = () => { try { process.kill(-hijo.pid, 'SIGKILL'); } catch { /* ya no existe */ } };   // con todo y sus hijos
    const fin = (code) => { if (listo) return; listo = true; clearTimeout(t); resolve({ code, salida: salida.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '') }); };
    const t = setTimeout(() => { salida += `\n[timeout ${timeoutMs / 1000}s]`; matar(); fin(124); }, timeoutMs);
    hijo.on('error', (e) => { salida += e.message; fin(127); });
    hijo.on('exit', (code) => setTimeout(() => { matar(); fin(code); }, 300));   // no esperar a procesos que se queden de fondo
    hijo.on('close', fin);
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
  { type: 'function', function: { name: 'leer', description: 'Lee un archivo del repo con numeros de linea. Si es largo, pide el resto con desde.', parameters: { type: 'object', properties: { ruta: { type: 'string' }, desde: { type: 'integer', description: 'primera linea, por defecto 1' }, hasta: { type: 'integer' } }, required: ['ruta'] } } },
  { type: 'function', function: { name: 'escribir', description: 'Crea o reemplaza un archivo completo del repo.', parameters: { type: 'object', properties: { ruta: { type: 'string' }, contenido: { type: 'string' } }, required: ['ruta', 'contenido'] } } },
  { type: 'function', function: { name: 'reemplazar', description: 'Cambia un pedazo de un archivo sin reescribirlo. buscar debe ser texto exacto (sin numeros de linea) y aparecer una sola vez. Preferida para corregir archivos que ya existen.', parameters: { type: 'object', properties: { ruta: { type: 'string' }, buscar: { type: 'string' }, poner: { type: 'string' } }, required: ['ruta', 'buscar', 'poner'] } } },
  { type: 'function', function: { name: 'ejecutar', description: 'Ejecuta UN comando en la raiz del repo (npm, npx, node, ls, cat, mkdir, mv, rm, cp, grep, git status/diff/log/add). Sin ; && | ni redirecciones.', parameters: { type: 'object', properties: { comando: { type: 'string' } }, required: ['comando'] } } },
  { type: 'function', function: { name: 'traer', description: 'Copia un asset aprobado del espacio de trabajo del proyecto (otras mesas) al repo. origen es relativo al espacio de trabajo (ej. arte/intro/bici-1.png); destino relativo al repo (ej. public/img/bici.png).', parameters: { type: 'object', properties: { origen: { type: 'string' }, destino: { type: 'string' } }, required: ['origen', 'destino'] } } },
  { type: 'function', function: { name: 'terminar', description: 'Marca el encargo como hecho. Llamalo solo cuando todo funcione.', parameters: { type: 'object', properties: { resumen: { type: 'string' } }, required: ['resumen'] } } },
];

const H_PROBAR = { type: 'function', function: { name: 'probar_juego', description: 'Abre el juego en un navegador, pasa la intro o el menu a clics y te dice los errores de JavaScript y si se ve el juego. En juegos de primera persona tambien camina con WASD, gira con el mouse y mide hacia donde se movio la camara. Usala al principio para saber que falla y despues de cada arreglo.', parameters: { type: 'object', properties: {} } } };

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

async function usarHerramienta(nombre, args, repo, raiz) {
  switch (nombre) {
    case 'traer': {
      if (!raiz) return 'ERROR: este proyecto no tiene espacio de trabajo';
      const desde = path.resolve(raiz, args.origen || '');
      if (!desde.startsWith(raiz + path.sep)) return 'ERROR: origen fuera del espacio de trabajo';
      const hacia = dentroDelRepo(repo, args.destino);
      await fs.mkdir(path.dirname(hacia), { recursive: true });
      await fs.copyFile(desde, hacia);
      return `ok: ${args.origen} -> ${args.destino}`;
    }
    case 'listar': return await listar(repo, args.ruta);
    case 'leer': {
      const crudo = await fs.readFile(dentroDelRepo(repo, args.ruta));
      if (crudo.subarray(0, 8000).includes(0)) return `ERROR: ${args.ruta} es un archivo binario (${Math.round(crudo.length / 1024)} KB), no se puede leer como texto. No lo intentes con cat ni head. Para saber como se ve el juego basta probar_juego.`;
      const lineas = crudo.toString('utf8').split('\n');
      const ini = Math.max(1, Number(args.desde) || 1), tope = Math.min(lineas.length, Number(args.hasta) || lineas.length);
      let out = '', n = ini;
      for (; n <= tope; n++) { const l = `${n}| ${lineas[n - 1].slice(0, 1000)}\n`; if (out && out.length + l.length > MAX_LECTURA) break; out += l; }
      return out + (n <= tope ? `[sigue: el archivo tiene ${lineas.length} lineas, pide desde=${n}]` : `[fin, ${lineas.length} lineas]`);
    }
    case 'reemplazar': {
      const abs = dentroDelRepo(repo, args.ruta);
      const txt = await fs.readFile(abs, 'utf8');
      const veces = args.buscar ? txt.split(args.buscar).length - 1 : 0;
      if (veces !== 1) return `ERROR: "buscar" aparece ${veces} veces en ${args.ruta}, debe aparecer exactamente 1. Lee el archivo y copia el texto exacto con mas contexto.`;
      await fs.writeFile(abs, txt.replace(args.buscar, () => args.poner ?? ''));
      return `ok: ${args.ruta} cambiado`;
    }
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
      if (/\u0000|\ufffd{3}/.test(salida)) return `codigo de salida ${code}\n[la salida es binaria: se omite]`;
      return `codigo de salida ${code}\n${recortar(salida)}`;
    }
    default: return `herramienta desconocida: ${nombre}`;
  }
}

// libera contexto: acorta resultados y archivos escritos hace varios pasos (el modelo puede volver a leerlos)
export function compactar(mensajes, dejar = 8) {
  let libres = 0;
  for (const m of mensajes.slice(2, -dejar)) {
    if (m.role === 'tool' && m.content.length > 700) {
      const corto = m.content.slice(0, 250) + '\n[recortado para ahorrar contexto: vuelve a leerlo si lo necesitas]';
      libres += m.content.length - corto.length; m.content = corto;
    }
    for (const ll of m.tool_calls || []) {
      if ((ll.function?.arguments || '').length < 900) continue;
      try {
        const a = JSON.parse(ll.function.arguments);
        for (const k of ['contenido', 'buscar', 'poner']) if (typeof a[k] === 'string' && a[k].length > 300) a[k] = '[recortado: ya quedo en el archivo]';
        const corto = JSON.stringify(a); libres += ll.function.arguments.length - corto.length; ll.function.arguments = corto;
      } catch { /* se queda igual */ }
    }
  }
  return libres;
}

async function leerSiExiste(p) {
  try { return await fs.readFile(p, 'utf8'); } catch { return ''; }
}

// opciones: { encargo, taller, repo, maxPasos, log(evento), cancelado() }
export async function correrEncargo({ encargo, taller, repo, raiz, assets = '', maxPasos = 40, log, cancelado, probar = null }) {
  const agents = await leerSiExiste(path.join(repo, 'AGENTS.md'));
  const design = await leerSiExiste(path.join(repo, 'DESIGN.md'));
  const presupuesto = Math.floor((taller.ctx || 32768) * 0.8);

  const sistema = [
    `Eres un miembro del gremio con el oficio "${encargo.oficio}". Trabajas solo en el repo del proyecto "${encargo.proyecto}".`,
    'Reglas: haz SOLO lo que pide el encargo, nada de milestones futuros. Usa las herramientas una a la vez.',
    'Para archivos nuevos usa "escribir"; para corregir los que ya existen usa "reemplazar". Comprueba tu trabajo con "ejecutar". Cuando todo funcione llama a "terminar".',
    'No hagas commit ni push: el estudio hace el commit al terminar.',
    '', '## AGENTS.md', agents, '', '## DESIGN.md', design,
    ...(assets ? ['', '## Assets aprobados de otras mesas (usa la herramienta "traer" para copiarlos al repo)', assets] : []),
  ].join('\n');

  const mensajes = [
    { role: 'system', content: sistema },
    { role: 'user', content: `Encargo ${encargo.id}: ${encargo.titulo}\n\n${encargo.detalle}` },
  ];

  const headers = { 'Content-Type': 'application/json' };
  if (taller.apiKeyEnv && process.env[taller.apiKeyEnv]) headers.Authorization = `Bearer ${process.env[taller.apiKeyEnv]}`;

  const herramientas = probar ? [...HERRAMIENTAS, H_PROBAR] : HERRAMIENTAS;
  // sin contexto o sin pasos: si el juego ya pasa la prueba, el trabajo esta hecho aunque no haya dicho "terminar"
  const rendirse = async (motivo, pasos) => {
    if (probar) {
      const pr = await probar();
      log({ tipo: 'herramienta', nombre: 'probar_juego', resumen: `ultima revision: ${pr.ok ? 'si funciona' : 'todavia falla'}`, salida: pr.texto.slice(0, 600) });
      if (pr.ok) return { ok: true, resumen: `abre sin errores, pero el modelo no confirmo que cumpla lo que pediste (se detuvo por: ${motivo}). Revisalo con calma`, pasos, tokens };
    }
    return { ok: false, motivo, pasos, tokens };
  };
  // dar vueltas: misma falla 3 veces o 2 respuestas cortadas -> conversacion nueva. El avance vive en los archivos, no en el chat
  const MAX_FRESCOS = 3;
  let frescos = 0, iguales = 0, cortes = 0, ultimaFalla = '', ultimaPrueba = '', sinPensar = false;
  const hechos = [];
  const empezarFresco = (motivo) => {
    if (frescos >= MAX_FRESCOS) return false;
    frescos++; iguales = 0; cortes = 0; tokens = 0;
    mensajes.length = 1;
    mensajes.push({ role: 'user', content: [
      `Encargo ${encargo.id}: ${encargo.titulo}\n\n${encargo.detalle}`,
      '## Vas a medio camino',
      'Tus archivos siguen en el repo. Esta es una conversacion nueva porque la anterior estaba dando vueltas o se lleno: no repitas lo mismo, mira el problema desde otro lado.',
      hechos.length ? `Lo ultimo que hiciste: ${hechos.slice(-12).join('; ')}` : '',
      ultimaPrueba ? `La ultima prueba dijo:\n${ultimaPrueba}` : '',
      'Lee los archivos que toca la falla, haz UN cambio y usa probar_juego.',
    ].filter(Boolean).join('\n\n') });
    log({ tipo: 'modelo', texto: `conversacion nueva ${frescos}/${MAX_FRESCOS} (${motivo}); los archivos se conservan` });
    return true;
  };
  let tokens = 0;
  for (let paso = 1; paso <= maxPasos; paso++) {
    if (cancelado()) return { ok: false, motivo: 'cancelado', pasos: paso - 1, tokens };
    log({ tipo: 'paso', paso, maxPasos });

    let resp;
    try {
      const espera = (taller.timeoutMin || 30) * 60000;
      resp = await postJSON(`${taller.url}/chat/completions`, headers,
        { model: taller.modelo, messages: mensajes, tools: herramientas, tool_choice: 'auto', temperature: 0.3, max_tokens: MAX_RESPUESTA, ...(sinPensar ? { chat_template_kwargs: { enable_thinking: false } } : {}) }, espera);
    } catch (e) {
      log({ tipo: 'error', texto: `fallo al llamar al modelo: ${e.message}` });
      return { ok: false, motivo: e.message, pasos: paso, tokens };
    }

    sinPensar = false;
    tokens = resp.usage?.prompt_tokens ?? tokens;
    log({ tipo: 'contexto', tokens, presupuesto, ctx: taller.ctx });
    const msg = resp.choices?.[0]?.message || {};
    if (resp.choices?.[0]?.finish_reason === 'length') {
      log({ tipo: 'error', texto: `el modelo se extendio mas de ${MAX_RESPUESTA} tokens en un paso: se corta y sigue` });
      sinPensar = true;      // el siguiente paso contesta directo, sin razonamiento largo
      if (++cortes >= 2 && empezarFresco('dos respuestas cortadas')) continue;
      mensajes.push({ role: 'assistant', content: (msg.content || '').slice(0, 1000) || '(respuesta cortada)' });
      mensajes.push({ role: 'user', content: 'Tu respuesta fue demasiado larga y se corto. Deja de analizar: haz UNA accion concreta y chica con una herramienta.' });
      continue;
    }
    const llamadas = msg.tool_calls || [];
    mensajes.push({ role: 'assistant', content: msg.content || '', ...(llamadas.length ? { tool_calls: llamadas } : {}) });
    if (msg.content) log({ tipo: 'modelo', texto: msg.content.slice(0, 2000) });

    if (!llamadas.length) {
      mensajes.push({ role: 'user', content: 'Sigue trabajando con las herramientas. Si ya terminaste y todo funciona, llama a "terminar".' });
      continue;
    }

    let reiniciar = '';
    for (const ll of llamadas) {
      const nombre = ll.function?.name;
      let args = {};
      try { args = JSON.parse(ll.function?.arguments || '{}'); } catch {
        mensajes.push({ role: 'tool', tool_call_id: ll.id, content: 'ERROR: argumentos no son JSON valido' });
        log({ tipo: 'herramienta', nombre, resumen: 'JSON invalido' });
        continue;
      }
      if (probar && (nombre === 'probar_juego' || nombre === 'terminar')) {
        const pr = await probar();
        log({ tipo: 'herramienta', nombre: 'probar_juego', resumen: pr.ok ? 'el juego abre y se ve' : 'el juego todavia falla', salida: pr.texto.slice(0, 600) });
        const falla = pr.ok ? '' : (pr.problemas || []).join('|').replace(/[\d.]+/g, '#');
        iguales = falla && falla === ultimaFalla ? iguales + 1 : falla ? 1 : 0;
        if (falla !== ultimaFalla) cortes = 0;
        ultimaFalla = falla; ultimaPrueba = pr.texto.slice(0, 1800);
        if (iguales >= 3) reiniciar = 'la misma falla 3 veces';
        if (nombre === 'probar_juego' || !pr.ok) {      // terminar no cuenta mientras el juego no abra
          mensajes.push({ role: 'tool', tool_call_id: ll.id, content: (pr.ok ? 'ABRE Y NO TIENE ERRORES. Esta prueba no juzga si se parece a lo pedido: si el encargo trae otra forma de comprobarlo, usala. Si ya cumple, corre npm run check y llama a terminar; no revises de mas.\n' : '') + (nombre === 'terminar' ? 'NO ACEPTADO, el juego todavia falla. Corrigelo y vuelve a intentar.\n' : '') + recortar(pr.texto) });
          continue;
        }
      }
      if (nombre === 'terminar') {
        log({ tipo: 'fin', texto: args.resumen || '' });
        return { ok: true, resumen: args.resumen || '', pasos: paso, tokens };
      }
      if (nombre === 'ejecutar') log({ tipo: 'modelo', texto: `corriendo: ${args.comando}` });
      let resultado;
      try { resultado = await usarHerramienta(nombre, args, repo, raiz); } catch (e) { resultado = `ERROR: ${e.message}`; }
      const etiqueta = nombre === 'ejecutar' ? args.comando : nombre === 'traer' ? `${args.origen} -> ${args.destino}` : (args.ruta || '.');
      hechos.push(`${nombre} ${String(etiqueta).slice(0, 80)}`);
      log({ tipo: 'herramienta', nombre, resumen: etiqueta, salida: resultado.slice(0, 600) });
      mensajes.push({ role: 'tool', tool_call_id: ll.id, content: resultado });
    }

    if (reiniciar && empezarFresco(reiniciar)) continue;
    if (tokens > presupuesto * 0.7) {
      const libres = Math.round(compactar(mensajes) / 3.5);
      if (libres > 200) { log({ tipo: 'modelo', texto: `contexto en ${tokens}: se recorta lo viejo (~${libres} tokens menos)` }); tokens -= libres; }
    }
    if (tokens > presupuesto && empezarFresco('se lleno el contexto')) continue;
    if (tokens > presupuesto) {
      log({ tipo: 'error', texto: `contexto en ${tokens} de ${taller.ctx}: se detiene antes de reventar` });
      return rendirse('contexto agotado', paso);
    }
  }
  return rendirse(`sin terminar en ${maxPasos} pasos`, maxPasos);
}


// ---------- encargos que no son codigo ----------

function cabeceras(taller) {
  const h = { 'Content-Type': 'application/json' };
  if (taller.apiKeyEnv && process.env[taller.apiKeyEnv]) h.Authorization = `Bearer ${process.env[taller.apiKeyEnv]}`;
  return h;
}

export async function chat(taller, mensajes, temperatura = 0.7) {
  const resp = await postJSON(`${taller.url}/chat/completions`, cabeceras(taller),
    { model: taller.modelo, messages: mensajes, temperature: temperatura }, (taller.timeoutMin || 30) * 60000);
  const msg = resp.choices?.[0]?.message || {};
  // algunos modelos dejan el razonamiento aparte o entre <think>
  const texto = (msg.content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  return { texto, tokens: resp.usage?.prompt_tokens || 0 };
}

async function contextoProyecto(repo) {
  return {
    design: await leerSiExiste(path.join(repo, 'DESIGN.md')),
    agents: await leerSiExiste(path.join(repo, 'AGENTS.md')),
  };
}

// Guionista / sonidista: escribe un texto y lo guarda como asset
export async function correrTexto({ encargo, taller, repo, log }) {
  const { design } = await contextoProyecto(repo);
  log({ tipo: 'paso', paso: 1, maxPasos: 1 });
  const { texto, tokens } = await chat(taller, [
    { role: 'system', content: `Eres el ${encargo.oficio} del gremio para el proyecto "${encargo.proyecto}". Escribe en espanol. Responde SOLO con el contenido pedido en Markdown, sin explicaciones antes ni despues.\n\n## DESIGN.md\n${design}` },
    { role: 'user', content: `Encargo ${encargo.id}: ${encargo.titulo}\n\n${encargo.detalle}` },
  ]);
  log({ tipo: 'contexto', tokens, presupuesto: Math.floor((taller.ctx || 32768) * 0.8), ctx: taller.ctx });
  if (!texto) return { ok: false, motivo: 'el modelo no devolvio texto', pasos: 1, tokens };
  const ruta = `assets/texto/${encargo.id}.md`;
  await fs.mkdir(path.join(repo, 'assets/texto'), { recursive: true });
  await fs.writeFile(path.join(repo, ruta), texto + '\n');
  log({ tipo: 'asset', ruta, clase: 'texto', texto: texto.slice(0, 1500) });
  return { ok: true, resumen: `texto en ${ruta}`, pasos: 1, tokens, assets: [ruta] };
}

export function extraerJSON(texto) {
  const limpio = texto.replace(/```(?:json)?/g, '');
  const i = limpio.indexOf('['), f = limpio.lastIndexOf(']');
  if (i < 0 || f < i) throw new Error('no encontre una lista JSON en la respuesta');
  return JSON.parse(limpio.slice(i, f + 1));
}

// Productor: propone encargos (quedan como borradores para que Edu los apruebe)
export async function correrPlan({ encargo, taller, repo, log, existentes }) {
  const { design } = await contextoProyecto(repo);
  const lista = existentes.map((e) => `- ${e.id} [${e.estado}] (${e.oficio}) ${e.titulo}`).join('\n') || '(ninguno)';
  log({ tipo: 'paso', paso: 1, maxPasos: 1 });
  const { texto, tokens } = await chat(taller, [
    { role: 'system', content: [
      `Eres el productor del gremio para el proyecto "${encargo.proyecto}". Partes el trabajo en encargos chicos que un modelo local pueda terminar en menos de 30 pasos.`,
      'Oficios validos: programador, modelador, qa, guionista, ilustrador, sonidista.',
      'Cada encargo dice exactamente que hacer, que archivos tocar y que NO hacer, y como se verifica.',
      'Los assets (imagenes, textos) son encargos propios de ilustrador o guionista; el programador los usa despues en otro encargo.',
      'Responde SOLO con una lista JSON: [{"oficio":"...","titulo":"...","detalle":"...","depende_de":[indices de esta misma lista]}]',
      '', '## DESIGN.md', design, '', '## Encargos que ya existen', lista,
    ].join('\n') },
    { role: 'user', content: `Planea: ${encargo.titulo}\n\n${encargo.detalle}` },
  ], 0.4);
  log({ tipo: 'contexto', tokens, presupuesto: Math.floor((taller.ctx || 32768) * 0.8), ctx: taller.ctx });
  let propuestas;
  try { propuestas = extraerJSON(texto); } catch (e) {
    log({ tipo: 'modelo', texto: texto.slice(0, 2000) });
    return { ok: false, motivo: e.message, pasos: 1, tokens };
  }
  propuestas = propuestas.filter((p) => p && p.titulo && p.detalle).slice(0, 15);
  if (!propuestas.length) return { ok: false, motivo: 'la lista vino vacia', pasos: 1, tokens };
  return { ok: true, resumen: `${propuestas.length} encargos propuestos`, pasos: 1, tokens, propuestas };
}

// Ilustrador: genera imagenes con una API tipo Automatic1111/Forge (/sdapi/v1/txt2img)
export async function correrImagen({ encargo, taller, repo, log, cancelado }) {
  const cantidad = Math.min(Math.max(Number(encargo.params?.cantidad || 2), 1), 8);
  const prompt = [taller.prefijo, encargo.params?.prompt || encargo.detalle].filter(Boolean).join(', ');
  const base = {
    prompt, negative_prompt: [taller.negativo, encargo.params?.negativo].filter(Boolean).join(', '),
    width: taller.ancho || 896, height: taller.alto || 1152, steps: taller.pasos || 30,
    cfg_scale: taller.cfg || 5.5, sampler_name: taller.sampler || 'DPM++ 2M SDE', scheduler: taller.scheduler || 'Karras',
  };
  await fs.mkdir(path.join(repo, 'assets/img'), { recursive: true });
  const assets = [];
  for (let n = 1; n <= cantidad; n++) {
    if (cancelado()) break;
    log({ tipo: 'paso', paso: n, maxPasos: cantidad });
    const seed = Math.floor(Math.random() * 2 ** 31);
    const r = await postJSON(`${taller.url}/sdapi/v1/txt2img`, { 'Content-Type': 'application/json' }, { ...base, seed }, (taller.timeoutMin || 30) * 60000);
    const b64 = r.images?.[0];
    if (!b64) { log({ tipo: 'error', texto: 'la API no devolvio imagen' }); continue; }
    const ruta = `assets/img/${encargo.id}-i${encargo.intentos || 1}-${n}.png`; // cada intento con nombre propio
    await fs.writeFile(path.join(repo, ruta), Buffer.from(b64.replace(/^data:image\/\w+;base64,/, ''), 'base64'));
    assets.push({ ruta, prompt, seed });
    log({ tipo: 'asset', ruta, clase: 'imagen', texto: `seed ${seed}` });
  }
  if (!assets.length) return { ok: false, motivo: 'no se genero ninguna imagen', pasos: cantidad, tokens: 0 };
  return { ok: true, resumen: `${assets.length} imagenes en assets/img`, pasos: assets.length, tokens: 0, assets: assets.map((a) => a.ruta), detalleAssets: assets };
}
