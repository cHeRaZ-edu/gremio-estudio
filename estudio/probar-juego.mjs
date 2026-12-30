// Abre el juego de verdad (vite + chromium), pasa la intro a clics y dice si se ven los pasillos.
// uso: node estudio/probar-juego.mjs REPO CAPTURA.png   -> imprime un JSON { ok, problemas, avisos, datos }
// Usa el vite y el playwright que ya tiene el repo del juego.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';

const repo = path.resolve(process.argv[2] || '.');
const captura = path.resolve(process.argv[3] || 'captura.png');
const MAX_INTRO_MS = Number(process.env.GREMIO_MAX_INTRO_MS || 75000);
const problemas = [], avisos = [], datos = {};
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
const anotar = (lista, t) => { const s = String(t).slice(0, 700); if (lista.length < 8 && !lista.includes(s)) lista.push(s); };
const IGNORAR = /favicon|pointer ?lock|AudioContext|GPU stall/i;   // ruido normal sin pantalla ni usuario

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
const limite = setTimeout(() => { anotar(problemas, 'la prueba no termino en 4 minutos: el juego se queda congelado (posible ciclo infinito al arrancar)'); fin(); }, 240000);

let cerrando = false;
async function fin() {
  if (cerrando) return; cerrando = true;
  clearTimeout(limite);
  vite?.kill('SIGKILL');
  await Promise.race([navegador?.close().catch(() => {}), dormir(5000)]);
  process.stdout.write(JSON.stringify({ ok: !problemas.length, problemas, avisos, datos }) + '\n', () => process.exit(0));
}

try {
  const req = createRequire(path.join(repo, 'package.json'));
  const mod = await import(pathToFileURL(req.resolve('playwright')).href);
  const chromium = mod.chromium || mod.default.chromium;
  vite = spawn(process.execPath, [path.join(repo, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(puerto), '--strictPort'], { cwd: repo });
  vite.stdout.on('data', (d) => { salidaVite += d; });
  vite.stderr.on('data', (d) => { salidaVite += d; });
  const url = `http://127.0.0.1:${puerto}/`;
  let arriba = false;
  for (let i = 0; i < 60 && !arriba && vite.exitCode === null; i++) { arriba = await fetch(url).then(() => true, () => false); if (!arriba) await dormir(500); }
  if (!arriba) throw new Error(`vite no arranco: ${salidaVite.slice(-500)}`);

  navegador = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const p = await navegador.newPage({ viewport: { width: 640, height: 360 } });
  p.setDefaultTimeout(60000);
  p.on('pageerror', (e) => {
    const donde = (e.stack || '').split('\n').filter((l) => /\/src\//.test(l)).slice(0, 3).join(' ').replaceAll(url, '');
    const t = `error de JavaScript: ${e.message} ${donde}`;
    anotar(IGNORAR.test(t) ? avisos : problemas, t);
  });
  p.on('console', (m) => {
    if (m.type() !== 'error' || /Failed to load resource/.test(m.text())) return;
    anotar(IGNORAR.test(m.text()) ? avisos : problemas, `console.error: ${m.text()}`);
  });
  p.on('response', (r) => { if (r.status() >= 400 && !IGNORAR.test(r.url())) anotar(problemas, `HTTP ${r.status()}: ${r.url().replace(url, '/')}`); });

  await p.goto(url, { waitUntil: 'load' });
  await dormir(3000);
  let v = await p.evaluate(mirar);
  const inicio = Date.now();
  datos.vio_intro = v.imagen;
  // un clic cada segundo y medio, como un jugador que salta las tarjetas
  while ((v.imagen || !v.canvas) && Date.now() - inicio < MAX_INTRO_MS) {
    await p.mouse.click(320, 180);
    await dormir(1500);
    v = await p.evaluate(mirar);
    datos.vio_intro ||= v.imagen;
  }
  if (!v.imagen) { await p.mouse.click(320, 180); await dormir(4000); v = await p.evaluate(mirar); }
  Object.assign(datos, { canvas_visible: v.canvas, intro_encima: v.imagen, texto_en_pantalla: v.texto, window_game: v.game });
  if (!v.canvas) anotar(problemas, 'despues de la intro no hay ningun <canvas> visible: el juego 3D no arranco');
  if (v.imagen) anotar(problemas, 'la intro (o una imagen grande) sigue tapando la pantalla: nunca se quita para dejar ver el juego');
  if (!datos.vio_intro) anotar(problemas, 'no aparecio la intro con imagenes al abrir el juego: debe conservarse');

  const png = await p.screenshot();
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
  if (px.contraste < 5) anotar(problemas, `la pantalla es de un solo color (promedio rgb ${px.color_promedio.join(',')}): no se ven pasillos. Revisa camara, luces, tamano del canvas, que se llame a render en cada cuadro y que los chunks se agreguen a la escena`);
  else if (px.brillo < 12) anotar(problemas, `la pantalla esta casi negra (brillo ${px.brillo} de 255): faltan luces o la camara esta dentro de una pared`);
} catch (e) { anotar(problemas, `la prueba fallo: ${e.message}`); }
await fin();
