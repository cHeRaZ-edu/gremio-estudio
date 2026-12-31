// Comando para levantar el vite de un juego. Los vite nuevos no dejan abrir dos a la vez del mismo
// proyecto (Jugar + la prueba automatica) sin --bypass-lock; los viejos no conocen esa opcion.
import fs from 'node:fs';
import path from 'node:path';

export function comandoVite(repo, host, puerto) {
  const dir = path.join(repo, 'node_modules/vite');
  const bin = path.join(dir, 'bin/vite.js');
  if (!fs.existsSync(bin)) return null;
  const nodo = path.join(dir, 'dist/node');
  const conocido = fs.existsSync(nodo) && fs.readdirSync(nodo).some((f) => f.endsWith('.js') && fs.readFileSync(path.join(nodo, f), 'utf8').includes('bypass-lock'));
  return [bin, '--host', host, '--port', String(puerto), '--strictPort', ...(conocido ? ['--bypass-lock'] : [])];
}
