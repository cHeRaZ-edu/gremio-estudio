// Abre el juego de verdad (vite + chromium), pasa la intro a clics y dice si se ven los pasillos.
// uso: node estudio/probar-juego.mjs REPO CAPTURA.png   -> imprime un JSON { ok, problemas, avisos, datos }
// Usa el vite y el playwright que ya tiene el repo del juego.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs/promises';
import net from 'node:net';
import { comandoVite } from './vite.js';
import path from 'node:path';

const repo = path.resolve(process.argv[2] || '.');
const captura = path.resolve(process.argv[3] || 'captura.png');
const EXIGE_INTRO = process.env.GREMIO_EXIGE_INTRO === '1';
const MIRA_INTRO = !!process.env.GREMIO_EXIGE_INTRO;   // vacio: el juego no tiene intro con imagenes
const RUTA = (process.env.GREMIO_RUTA || '/').replace(/^\//, '');   // vacio: el juego; piezas/x/: una pieza aislada
const PANTALLA = process.env.GREMIO_ESCENA === 'pantalla';           // intro, menu...: no lleva canvas a fuerza
const MAX_INTRO_MS = Number(process.env.GREMIO_MAX_INTRO_MS || 75000);
const leyendo = [];
const problemas = [], avisos = [], datos = {};
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
const anotar = (lista, t) => { const s = String(t).slice(0, 700); if (lista.length < 8 && !lista.includes(s)) lista.push(s); };
const IGNORAR = /favicon|pointer ?lock|AudioContext|GPU stall/i;   // ruido normal sin pantalla ni usuario

// corre antes que el juego: cuenta cuadros, permite pausar el dibujo y copiar el canvas justo al dibujarse
function preparar() {
  const raf = window.requestAnimationFrame.bind(window);
  const S = window.__prueba = { camara: null, cuadros: 0, ms: 0, pausa: false, espera: [], pedir: false, foto: null };
  window.requestAnimationFrame = (cb) => {
    if (S.pausa) { S.espera.push(cb); return 0; }
    return raf((t) => {
      if (S.pausa) { S.espera.push(cb); return; }
      const a = performance.now();
      try { cb(t); } finally {
        S.cuadros++; S.ms = Math.round(performance.now() - a);
        if (S.pedir) {
          const c = [...document.querySelectorAll('canvas')].sort((x, y) => y.width * y.height - x.width * x.height)[0];
          if (c) { try { S.foto = c.toDataURL('image/png').split(',')[1]; } catch { /* sin foto */ } S.pedir = false; S.pausa = true; }
        }
      }
    });
  };
}

// espia la camara real de three.js (sin depender del codigo del juego) y simula el candado del mouse
function prepararMovimiento() {
  const S = window.__prueba;
  const espia = new EventTarget();
  espia.addEventListener('observe', (ev) => {
    const r = ev.detail;
    if (!r?.isWebGLRenderer) return;
    const original = r.render;
    r.render = function (escena, cam) {
      const x = original.apply(this, arguments);
      if (cam?.isPerspectiveCamera) { const m = cam.matrixWorld.elements; S.camara = { x: m[12], z: m[14], fx: -m[8], fz: -m[10], n: (S.camara?.n || 0) + 1 };
        // historial: la ultima vista de cada cuadro, que es la que llega al monitor
        const h = (S.hist ||= []), t = document.timeline.currentTime, v = [m[12], m[13], m[14], -m[8], -m[9], -m[10]];
        if (h.length && h.at(-1).t === t) h.at(-1).v = v; else h.push({ t, v });
        if (h.length > 90) h.shift();
      }
      return x;
    };
  });
  window.__THREE_DEVTOOLS__ = espia;
  let candado = null;
  Object.defineProperty(document, 'pointerLockElement', { configurable: true, get: () => candado });
  Element.prototype.requestPointerLock = function () { candado = this; setTimeout(() => document.dispatchEvent(new Event('pointerlockchange')), 0); return Promise.resolve(); };
}

// parpadeo: la vista salta entre dos lugares (A, B, A, B...) porque dos partes del codigo mueven la camara
async function probarParpadeo(p, problemas, datos) {
  const medir = async (tecla) => {
    await p.evaluate(() => { window.__prueba.hist = []; });
    if (tecla) await p.keyboard.down(tecla);
    const t0 = Date.now();
    while (Date.now() - t0 < 8000 && await p.evaluate(() => (window.__prueba.hist || []).length) < 45) await dormir(100);
    if (tecla) await p.keyboard.up(tecla);
    const v = (await p.evaluate(() => window.__prueba.hist || [])).map((x) => x.v);
    const dist = (a, b, i) => Math.hypot(a[i] - b[i], a[i + 1] - b[i + 1], a[i + 2] - b[i + 2]);
    let saltos = 0, mayor = 0, giros = 0;
    for (let i = 0; i + 2 < v.length; i++) {
      const lugar = dist(v[i], v[i + 1], 0), mira = dist(v[i], v[i + 1], 3);
      if (lugar > 0.02 && dist(v[i], v[i + 2], 0) < lugar * 0.4) { saltos++; mayor = Math.max(mayor, lugar); }
      else if (mira > 0.01 && dist(v[i], v[i + 2], 3) < mira * 0.4) giros++;
    }
    const n = Math.max(1, v.length - 2);
    return v.length < 10 ? '' : saltos / n > 0.2 ? `la camara salta ${mayor.toFixed(2)} m de ida y vuelta entre un cuadro y el siguiente` : giros / n > 0.2 ? 'la camara cambia de direccion de ida y vuelta entre un cuadro y el siguiente' : '';
  };
  const quieto = await medir(null), andando = quieto ? '' : await medir('KeyW');
  datos.parpadeo = quieto || andando || 'no';
  if (quieto || andando) problemas.push(`parpadeo con el mouse capturado${quieto ? '' : ' y W presionada'}: ${quieto || andando}. Se ve doble o vibrando. Algo mas mueve la camara ademas del jugador: busca dos ciclos de dibujo o dos lineas que escriban camera.position o camera.rotation (por ejemplo una camara automatica copiada de otra pieza) y deja solo una`);
}

// camina con cada tecla y compara el desplazamiento contra la direccion a la que mira la camara
async function probarMovimiento(p, problemas, datos) {
  const cam = () => p.evaluate(() => window.__prueba.camara);
  if (!await cam()) { problemas.push('movimiento: no se encontro una PerspectiveCamera de three.js dibujando la escena'); return; }
  const teclas = { KeyW: ['W', 1, 0, 'adelante'], KeyS: ['S', -1, 0, 'atras'], KeyA: ['A', 0, -1, 'izquierda'], KeyD: ['D', 0, 1, 'derecha'] };
  const caminar = async (code) => {
    const a = await cam(); let b = a;
    await p.keyboard.down(code);
    const t0 = Date.now();
    while (Date.now() - t0 < 8000 && b.n - a.n < 40 && Math.hypot(b.x - a.x, b.z - a.z) < 0.35) { await dormir(30); b = await cam(); }
    await p.keyboard.up(code);
    const l = Math.hypot(a.fx, a.fz) || 1, fx = a.fx / l, fz = a.fz / l, dx = b.x - a.x, dz = b.z - a.z;
    const c0 = (await cam()).n, t1 = Date.now(); while ((await cam()).n < c0 + 3 && Date.now() - t1 < 4000) await dormir(30);
    return { ad: dx * fx + dz * fz, der: dx * -fz + dz * fx, total: Math.hypot(dx, dz) };
  };
  datos.movimiento = [];
  const vuelta = async (nombre) => {
    // en pares y repitiendo la primera: si una tecla topa con pared, la contraria hace espacio
    const mejor = {};
    for (const code of ['KeyW', 'KeyS', 'KeyW', 'KeyA', 'KeyD', 'KeyA']) {
      const m = await caminar(code), [, ad, der] = teclas[code];
      m.acierto = m.total > 0.1 ? (m.ad * ad + m.der * der) / m.total : -2;
      if (!mejor[code] || m.acierto > mejor[code].acierto) mejor[code] = m;
    }
    for (const [code, m] of Object.entries(mejor)) {
      const [letra, , , debe] = teclas[code];
      const partes = [];
      if (Math.abs(m.ad) > 0.1) partes.push(`${Math.abs(m.ad).toFixed(2)} m hacia ${m.ad > 0 ? 'adelante' : 'atras'}`);
      if (Math.abs(m.der) > 0.1) partes.push(`${Math.abs(m.der).toFixed(2)} m a la ${m.der > 0 ? 'derecha' : 'izquierda'}`);
      const real = partes.join(' y ') || 'no se movio';
      datos.movimiento.push(`${nombre}, ${letra}: ${real}`);
      if (m.acierto < 0.75) problemas.push(`movimiento (${nombre}): ${letra} debe ir hacia ${debe} de la camara, pero ${real}`);
    }
  };
  await vuelta('mirando al frente');
  const antes = await cam();
  for (let i = 0; i < 20; i++) await p.evaluate(() => (document.pointerLockElement || document.querySelector('canvas')).dispatchEvent(new MouseEvent('mousemove', { bubbles: true, movementX: 30, movementY: 0 })));
  await dormir(800);
  const d = await cam(); const giro = Math.abs(Math.atan2(antes.fx * d.fz - antes.fz * d.fx, antes.fx * d.fx + antes.fz * d.fz)) * 180 / Math.PI;
  datos.giro_con_mouse = `${Math.round(giro)} grados`;
  if (giro < 10) problemas.push('movimiento: al mover el mouse (movementX) la camara no gira');
  else await vuelta(`despues de girar ${Math.round(giro)} grados`);
}

// que hay en pantalla: canvas grande visible, imagen grande encima (intro) y texto
function mirar() {
  const W = innerWidth, H = innerHeight;
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const w = Math.min(r.right, W) - Math.max(r.left, 0), h = Math.min(r.bottom, H) - Math.max(r.top, 0);
    if (w <= 0 || h <= 0 || w * h < W * H * 0.3) return false;
    let op = 1;
    for (let e = el; e; e = e.parentElement) { const c = getComputedStyle(e); if (c.display === 'none' || c.visibility === 'hidden') return false; op *= Number(c.opacity); }
    return op > 0.05;
  };
  const todos = [...document.body.querySelectorAll('*')];
  return {
    canvas: todos.some((e) => e.tagName === 'CANVAS' && visible(e)),
    imagen: todos.some((e) => (e.tagName === 'IMG' || /url\(/.test(getComputedStyle(e).backgroundImage)) && visible(e)),
    texto: document.body.innerText.trim().replace(/\s+/g, ' ').slice(0, 200),
    game: typeof window.__game,
  };
}

const puerto = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
let vite, navegador, salidaVite = '';
const limite = setTimeout(() => { anotar(problemas, 'la prueba no termino en 6 minutos: el juego se queda congelado (posible ciclo infinito al arrancar)'); fin(); }, 360000);

let cerrando = false;
async function fin() {
  if (cerrando) return; cerrando = true;
  clearTimeout(limite);
  vite?.kill('SIGKILL');
  await Promise.race([navegador?.close().catch(() => {}), dormir(5000)]);
  process.stdout.write(JSON.stringify({ ok: !problemas.length, problemas, avisos, datos }) + '\n', () => process.exit(0));
}

try {
  // playwright: el del repo o, si no trae, el de otro proyecto del estudio
  let ruta;
  for (const r of [repo, ...(process.env.GREMIO_REPOS || '').split(path.delimiter).filter(Boolean)]) {
    try { ruta = createRequire(path.join(r, 'package.json')).resolve('playwright'); break; } catch { /* siguiente */ }
  }
  if (!ruta) throw new Error('ningun proyecto tiene playwright instalado');
  const mod = await import(pathToFileURL(ruta).href);
  const chromium = mod.chromium || mod.default.chromium;
  const cmd = comandoVite(repo, '127.0.0.1', puerto);
  if (!cmd) throw new Error('el proyecto no tiene vite instalado (node_modules)');
  vite = spawn(process.execPath, cmd, { cwd: repo });
  vite.stdout.on('data', (d) => { salidaVite += d; });
  vite.stderr.on('data', (d) => { salidaVite += d; });
  const url = `http://127.0.0.1:${puerto}/`;
  let arriba = false;
  for (let i = 0; i < 60 && !arriba && vite.exitCode === null; i++) { arriba = await fetch(url).then(() => true, () => false); if (!arriba) await dormir(500); }
  if (!arriba) throw new Error(`vite no arranco: ${salidaVite.slice(-500)}`);

  navegador = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const p = await navegador.newPage({ viewport: { width: 480, height: 270 } });
  p.setDefaultTimeout(60000);
  await p.addInitScript(preparar);
  const MUEVE = process.env.GREMIO_MOVIMIENTO === 'primera_persona', ES3D = MUEVE || process.env.GREMIO_ESCENA === '3d';
  if (ES3D) await p.addInitScript(prepararMovimiento);
  p.on('pageerror', (e) => {
    const donde = (e.stack || '').split('\n').filter((l) => /\/src\//.test(l)).slice(0, 3).join(' ').replaceAll(url, '');
    const t = `error de JavaScript: ${e.message} ${donde}`;
    anotar(IGNORAR.test(t) ? avisos : problemas, t);
  });
  p.on('console', (m) => {
    if (m.type() !== 'error' || /Failed to load resource/.test(m.text())) return;
    anotar(IGNORAR.test(m.text()) ? avisos : problemas, `console.error: ${m.text()}`);
  });
  if (RUTA) p.on('request', (r) => { if (/^\/src\/(main|app)\.js$/.test(new URL(r.url()).pathname)) anotar(problemas, 'la pieza carga src/main.js o src/app.js (el juego completo): debe funcionar sola'); });
  p.on('response', (r) => {
    // vite contesta index.html (200) cuando un archivo no existe: hay que delatarlo
    if (/\.(md|txt|json|png|jpe?g|webp)$/i.test(new URL(r.url()).pathname) && /text\/html/.test(r.headers()['content-type'] || '')) anotar(!EXIGE_INTRO && /intro/.test(r.url()) ? avisos : problemas, `el archivo ${new URL(r.url()).pathname} NO existe (vite devolvio index.html en su lugar)`);
    if (r.status() < 400 || IGNORAR.test(r.url())) return;
    // vite explica el motivo en el cuerpo del 500 (import que no existe, error de sintaxis...): eso es lo que sirve
    const donde = r.url().replace(url, '/');
    leyendo.push(Promise.race([fetch(r.url()).then((x) => x.text()), dormir(5000).then(() => '')]).catch(() => '').then((t) => {
      let motivo = (t.match(/"message"\s*:\s*("(?:[^"\\]|\\.)*")/) || [])[1];
      try { motivo = motivo && JSON.parse(motivo); } catch { /* tal cual */ }
      motivo = (motivo || (/<html/i.test(t) ? '' : t)).replaceAll(repo + '/', '').replace(/\x1b\[[0-9;]*m/g, '').split('\n').slice(0, 6).join(' ').slice(0, 450);
      anotar(problemas, `${donde} no carga (HTTP ${r.status()})${motivo ? `: ${motivo}` : ''}`);
    }));
  });

  datos.se_abrio = `/${RUTA}`;
  await p.goto(url + RUTA, { waitUntil: 'load' });
  const inicio = Date.now();
  const linea = [];
  const ver = async () => {
    const x = await p.evaluate(mirar);
    const s = `${Math.round((Date.now() - inicio) / 1000)}s: ${[x.imagen && 'imagen grande', x.canvas && 'canvas', x.texto && `texto "${x.texto.slice(0, 50)}"`].filter(Boolean).join(' + ') || 'nada'}`;
    if (linea.length < 12 && linea.at(-1)?.split(': ')[1] !== s.split(': ')[1]) linea.push(s);
    datos.vio_intro ||= x.imagen;
    return x;
  };
  datos.vio_intro = false;
  let v;
  for (let i = 0; i < 12; i++) { v = await ver(); await dormir(300); }   // mirar seguido desde el inicio, sin tocar nada
  // un clic cada segundo y medio, como un jugador que salta las tarjetas
  while (!PANTALLA && (v.imagen || !v.canvas) && Date.now() - inicio < MAX_INTRO_MS) {
    await p.mouse.click(240, 135);
    await dormir(1500);
    v = await ver();
  }
  if (!PANTALLA && !v.imagen) { await p.mouse.click(240, 135); await dormir(4000); v = await ver(); }
  datos.que_se_vio = linea;
  await Promise.all(leyendo);
  Object.assign(datos, { canvas_visible: v.canvas, intro_encima: v.imagen, texto_en_pantalla: v.texto, window_game: v.game });
  if (!PANTALLA && !v.canvas) anotar(problemas, 'despues de la intro no hay ningun <canvas> visible: el juego 3D no arranco');
  if (!PANTALLA && v.imagen) anotar(problemas, 'la intro (o una imagen grande) sigue tapando la pantalla: nunca se quita para dejar ver el juego');
  if (MIRA_INTRO && !datos.vio_intro) anotar(EXIGE_INTRO ? problemas : avisos, 'no aparecio la intro con imagenes al abrir el juego: debe conservarse');

  // pausar el dibujo antes de la captura: sin GPU un juego pesado nunca deja tomarla
  await p.evaluate(() => { window.__prueba.pedir = true; });
  if (v.canvas) await p.waitForFunction(() => window.__prueba.foto, null, { timeout: 40000, polling: 300 }).catch(() => {});
  const S = await p.evaluate(() => { window.__prueba.pausa = true; const { cuadros, ms, foto } = window.__prueba; return { cuadros, ms, foto }; });
  datos.cuadros_dibujados = S.cuadros; datos.ms_por_cuadro = S.ms;
  if (v.canvas && !S.cuadros) anotar(problemas, 'el canvas existe pero no se dibujo ni un cuadro: falta el ciclo con requestAnimationFrame');
  if (PANTALLA) await p.evaluate(() => { window.__prueba.pausa = false; });
  const png = await p.screenshot({ timeout: 20000 }).catch((e) => { if (S.foto) return Buffer.from(S.foto, 'base64'); throw e; });
  await fs.mkdir(path.dirname(captura), { recursive: true });
  await fs.writeFile(captura, png);
  const aux = await navegador.newPage();
  const px = await aux.evaluate(async (b64) => {
    const im = new Image(); im.src = `data:image/png;base64,${b64}`; await im.decode();
    const c = document.createElement('canvas'); c.width = 160; c.height = 90;
    const g = c.getContext('2d'); g.drawImage(im, 0, 0, 160, 90);
    const d = g.getImageData(0, 0, 160, 90).data;
    let s = 0, s2 = 0, r = 0, ve = 0, a = 0; const n = d.length / 4;
    for (let i = 0; i < d.length; i += 4) { const l = 0.3 * d[i] + 0.59 * d[i + 1] + 0.11 * d[i + 2]; s += l; s2 += l * l; r += d[i]; ve += d[i + 1]; a += d[i + 2]; }
    return { brillo: Math.round(s / n), contraste: Math.round(Math.sqrt(Math.max(0, s2 / n - (s / n) ** 2)) * 10) / 10, color_promedio: [r, ve, a].map((x) => Math.round(x / n)) };
  }, png.toString('base64'));
  Object.assign(datos, px);
  if (px.contraste < 5) anotar(problemas, `la pantalla es de un solo color (promedio rgb ${px.color_promedio.join(',')}): no se ve el juego. Si es 3D y el color es el de una pared, el jugador aparece pegado a un muro o dentro de el; si no, revisa camara, luces, tamano del canvas, que se llame a render en cada cuadro y que los objetos se agreguen a la escena`);
  else if (px.brillo < 12) anotar(problemas, `la pantalla esta casi negra (brillo ${px.brillo} de 255): faltan luces o la camara esta dentro de una pared`);

  // al final, para que la captura sea la vista con la que arranca el juego
  if (ES3D && v.canvas && !problemas.length) {
    await p.evaluate(() => { const S = window.__prueba; S.pausa = false; for (const cb of S.espera.splice(0)) window.requestAnimationFrame(cb); });
    await dormir(500);
    if (await p.evaluate(() => !!window.__prueba.camara)) await probarParpadeo(p, problemas, datos);
    if (MUEVE && !problemas.length) await probarMovimiento(p, problemas, datos);
  }
} catch (e) { anotar(problemas, `la prueba fallo: ${e.message}`); }
await fin();
