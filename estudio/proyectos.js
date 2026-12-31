// Proyectos creados desde el tablero: cada uno vive completo en su carpeta, no en el repo del estudio.
//   proyectos/<id>/proyecto.json  plan.json  juego/ (repo git del juego)  .gremio/ (estado)
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const sh = promisify(execFile);
const jsonTxt = (o) => JSON.stringify(o, null, 2) + '\n';

export async function listarProyectos(base) {
  const out = {};
  for (const e of await fs.readdir(base, { withFileTypes: true }).catch(() => [])) {
    if (!e.isDirectory()) continue;
    try {
      const raiz = path.join(base, e.name);
      const c = JSON.parse(await fs.readFile(path.join(raiz, 'proyecto.json'), 'utf8'));
      out[e.name] = { raiz, repo: path.join(raiz, c.repo || 'juego'), plan: path.join(raiz, 'plan.json') };
    } catch { /* carpeta sin proyecto.json: no es de aqui */ }
  }
  return out;
}

export function hacerId(nombre) {
  return String(nombre || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
}

const codigo = { codigo: 2, agente: 2, trabajo: 1, instrucciones: 1 };
function plan(nombre, tipo) {
  return {
    nombre, design: 'DESIGN.md',
    mesas: [
      { id: 'productor', nombre: 'Produccion · reparte el trabajo', tipo: 'plan', criterio: { razonamiento: 2, instrucciones: 2, contexto: 1 },
        encargos: [{ id: 'version1', titulo: 'Partir el juego en piezas', detalle: [
          'Parte la primera version jugable de DESIGN.md en piezas que se prueban SOLAS, cada una en su propia escena de prueba. Nada extra.',
          'De 3 a 6 en la mesa "piezas", en el orden en que dependen unas de otras: cada una espera a que Edu apruebe las anteriores. La primera es el movimiento del jugador; las colisiones van despues. Una pieza = UNA sola cosa. Usa formas simples de colores, sin esperar imagenes.',
          'Maximo 1 en "guion" y maximo 2 en "arte". En cada detalle di que hace la pieza, que NO hace y como se da cuenta Edu, jugandola, de que esta bien.'].join('\n') }] },
      { id: 'piezas', nombre: 'Piezas · se prueban por separado', tipo: 'codigo', modo: 'piezas', despues_de: ['productor'], max_pasos: 60, criterio: codigo,
        objetivo: 'Cada pieza se hace y se prueba sola. Pruebala y apruebala, o regresala diciendo que esta mal.', encargos: [] },
      { id: 'union', nombre: 'Union · el juego completo', tipo: 'codigo', prueba: 'juego', aprobar: true, cerrada: true, despues_de: ['piezas'], max_pasos: 60, criterio: codigo,
        objetivo: 'Junta las piezas que ya aprobaste.', encargos: [{ id: 'unir', titulo: 'Unir las piezas aprobadas', detalle: 'Arma el juego de DESIGN.md en src/main.js importando los modulos de src/piezas/. No los reescribas ni los cambies: ya estan probados. Aqui solo va el pegamento: escena, orden de actualizacion y arranque.' }] },
      { id: 'guion', nombre: 'Guion · textos', tipo: 'texto', despues_de: ['productor'], criterio: { instrucciones: 2, traduccion: 1, contexto: 1 },
        objetivo: 'Escribe los textos del juego, cortos y en espanol.', encargos: [] },
      { id: 'arte', nombre: 'Arte · imagenes', tipo: 'imagen', pausada: true, despues_de: ['productor'], ancho: 768, alto: 768, cantidad: 2, negativo: 'text, watermark',
        objetivo: 'Empieza en pausa: activala cuando el juego ya se pueda jugar.', encargos: [] },
    ],
  };
}

const ESCENA = {
  '2d': `// Escena de prueba: un cuadro que se mueve con WASD o flechas.
const lienzo = document.querySelector('#juego');
const g = lienzo.getContext('2d');
const ajustar = () => { lienzo.width = innerWidth; lienzo.height = innerHeight; };
addEventListener('resize', ajustar); ajustar();

const teclas = new Set();
addEventListener('keydown', (e) => teclas.add(e.code));
addEventListener('keyup', (e) => teclas.delete(e.code));
const eje = (mas, menos) => mas.some((t) => teclas.has(t)) - menos.some((t) => teclas.has(t));

const jugador = { x: 200, y: 150, lado: 40, velocidad: 260 };
window.__game = { jugador };

let antes = performance.now();
function cuadro(ahora) {
  const dt = Math.min((ahora - antes) / 1000, 0.05); antes = ahora;
  const dx = eje(['KeyD', 'ArrowRight'], ['KeyA', 'ArrowLeft']), dy = eje(['KeyS', 'ArrowDown'], ['KeyW', 'ArrowUp']);
  const largo = Math.hypot(dx, dy) || 1;
  jugador.x += dx / largo * jugador.velocidad * dt;
  jugador.y += dy / largo * jugador.velocidad * dt;
  g.fillStyle = '#20242c'; g.fillRect(0, 0, lienzo.width, lienzo.height);
  g.fillStyle = '#3a414d'; for (let x = 0; x < lienzo.width; x += 64) for (let y = (x / 64 % 2) * 64; y < lienzo.height; y += 128) g.fillRect(x, y, 64, 64);
  g.fillStyle = '#e8b64c'; g.fillRect(jugador.x, jugador.y, jugador.lado, jugador.lado);
  requestAnimationFrame(cuadro);
}
requestAnimationFrame(cuadro);
`,
  '3d': `// Escena de prueba: piso, cajas y una caja que se mueve con WASD o flechas.
import * as THREE from 'three';

const render = new THREE.WebGLRenderer({ canvas: document.querySelector('#juego'), antialias: true });
render.setPixelRatio(1);
const escena = new THREE.Scene(); escena.background = new THREE.Color('#8fb3cc');
const camara = new THREE.PerspectiveCamera(60, 1, 0.1, 200); camara.position.set(0, 7, 11); camara.lookAt(0, 0, 0);
const ajustar = () => { render.setSize(innerWidth, innerHeight, false); camara.aspect = innerWidth / innerHeight; camara.updateProjectionMatrix(); };
addEventListener('resize', ajustar); ajustar();
escena.add(new THREE.HemisphereLight('#ffffff', '#55606b', 2));
const sol = new THREE.DirectionalLight('#ffffff', 2); sol.position.set(4, 8, 3); escena.add(sol);

const piso = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), new THREE.MeshLambertMaterial({ color: '#5d7a55' }));
piso.rotation.x = -Math.PI / 2; escena.add(piso);
const caja = new THREE.BoxGeometry(1, 1, 1);
const jugador = new THREE.Mesh(caja, new THREE.MeshLambertMaterial({ color: '#e8b64c' })); jugador.position.y = 0.5; escena.add(jugador);
for (const [x, z] of [[-4, -3], [4, -2], [2, 3]]) { const m = new THREE.Mesh(caja, new THREE.MeshLambertMaterial({ color: '#8a5a44' })); m.position.set(x, 0.5, z); escena.add(m); }

const teclas = new Set();
addEventListener('keydown', (e) => teclas.add(e.code));
addEventListener('keyup', (e) => teclas.delete(e.code));
const eje = (mas, menos) => mas.some((t) => teclas.has(t)) - menos.some((t) => teclas.has(t));
window.__game = { jugador: jugador.position };

let antes = performance.now();
render.setAnimationLoop((ahora) => {
  const dt = Math.min((ahora - antes) / 1000, 0.05); antes = ahora;
  const dx = eje(['KeyD', 'ArrowRight'], ['KeyA', 'ArrowLeft']), dz = eje(['KeyS', 'ArrowDown'], ['KeyW', 'ArrowUp']);
  const largo = Math.hypot(dx, dz) || 1;
  jugador.position.x += dx / largo * 5 * dt; jugador.position.z += dz / largo * 5 * dt;
  render.render(escena, camara);
});
`,
};

const AGENTES = (tipo) => `# Reglas del repo

- Juego web ${tipo === '3d' ? '3D con three.js' : '2D con canvas, sin librerias'} y Vite. El codigo va en \`src/\`, en archivos chicos por tema; \`src/main.js\` solo los une.
- El juego se dibuja en \`<canvas id="juego">\` a pantalla completa y expone su estado en \`window.__game\`.
- Si hay titulo o menu, un clic en el centro de la pantalla debe arrancar el juego.
- Movimiento por tiempo (delta), no por cuadro. No crear objetos pesados en cada cuadro.${tipo === '3d' ? '\n- Maximo 3 luces en total, sin sombras y con pixelRatio 1: debe correr en una grafica integrada.' : ''}
- No instales paquetes ni cambies los scripts de package.json. No cambies DESIGN.md.
- Cada parte se hace como pieza aislada: logica en \`src/piezas/<nombre>.js\` y su prueba en \`piezas/<nombre>/\`. El juego en \`src/main.js\` se arma al final.
- Para comprobar: \`probar_juego\` y \`npm run check\`.
`;

export async function crearProyecto(base, { nombre, idea, tipo }, existentes) {
  nombre = String(nombre || '').trim().slice(0, 60); idea = String(idea || '').trim().slice(0, 8000);
  const id = hacerId(nombre);
  if (!id) throw new Error('ponle un nombre con letras o numeros');
  if (idea.length < 20) throw new Error('cuenta un poco mas de la idea: de que trata y como se juega');
  if (!ESCENA[tipo]) throw new Error('el tipo debe ser 2d o 3d');
  const raiz = path.join(base, id), repo = path.join(raiz, 'juego');
  if (existentes[id] || existsSync(raiz)) throw new Error(`ya existe un proyecto o carpeta "${id}"`);
  await fs.mkdir(base, { recursive: true });
  await fs.mkdir(raiz);      // sin recursive: si alguien la creo en este instante, falla en vez de encimarse
  try {
    const poner = async (rel, txt) => { const p = path.join(raiz, rel); await fs.mkdir(path.dirname(p), { recursive: true }); await fs.writeFile(p, txt); };
    await poner('plan.json', jsonTxt(plan(nombre, tipo)));
    await poner('.gremio/estado.json', jsonTxt({ mesas: { arte: { estado: 'pausada' } }, encargos: {}, extras: {} }));
    await poner('juego/DESIGN.md', `# ${nombre}\n\nJuego web ${tipo.toUpperCase()}.\n\n${idea}\n`);
    await poner('juego/AGENTS.md', AGENTES(tipo));
    await poner('juego/.gitignore', 'node_modules/\ndist/\n');
    await poner('juego/package.json', jsonTxt({ name: id, private: true, type: 'module', scripts: { dev: 'vite --host', check: 'vite build' } }));
    await poner('juego/index.html', `<!doctype html>\n<html lang="es">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${nombre.replace(/[&<>]/g, '')}</title>\n<style>html,body{margin:0;height:100%;overflow:hidden;background:#000}#juego{display:block;width:100vw;height:100vh}</style>\n</head>\n<body>\n<canvas id="juego"></canvas>\n<script type="module" src="/src/main.js"></script>\n</body>\n</html>\n`);
    await poner('juego/src/main.js', ESCENA[tipo]);
    const op = { cwd: repo, timeout: 300000, maxBuffer: 16 * 1024 * 1024 };
    await sh('bash', ['-lc', `npm install --no-audit --no-fund --save-dev vite${tipo === '3d' ? ' && npm install --no-audit --no-fund three' : ''}`], op);
    await sh('git', ['init', '-q'], op);
    await sh('git', ['add', '-A'], op);
    await sh('git', ['-c', 'user.name=gremio', '-c', 'user.email=gremio@gremio.local', 'commit', '-qm', 'Proyecto nuevo con escena de prueba'], op);
    await poner('proyecto.json', jsonTxt({ nombre, tipo, repo: 'juego', creado: new Date().toISOString() }));   // al final: antes de esto el despachador no lo ve
  } catch (err) {
    await fs.rm(raiz, { recursive: true, force: true });   // solo borra la carpeta que se acaba de crear aqui
    throw new Error(`no se pudo crear: ${(err.stderr || err.message).toString().trim().slice(-300)}`);
  }
  return { id, raiz };
}
