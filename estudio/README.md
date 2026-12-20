# Estudio del gremio

Página para orquestar: tú decides qué encargo hace cada modelo y en qué máquina.
Nada corre solo. OpenCode no participa: el estudio trae su propio runner.

## Arrancar (en agente-server)

    cd ~/gremio/gremio-estudio
    GREMIO_DIR=~/gremio/guild-model-pool node estudio/server.js

O como servicio: `sudo cp estudio/gremio-estudio.service /etc/systemd/system/ && sudo systemctl enable --now gremio-estudio`.
Abre http://192.168.50.47:8095

## Oficios y qué producen

| Oficio | Tipo | Resultado |
|---|---|---|
| productor | plan | propone encargos como **borradores** (tú los apruebas, editas o descartas) |
| programador, modelador, qa | código | runner con herramientas en el repo, commit firmado |
| guionista, sonidista | texto | `assets/texto/<id>.md` con su sello |
| ilustrador | imagen | `assets/img/<id>-i<intento>-<n>.png` con sello (prompt, seed) |

Cada asset lleva `<archivo>.sello.json`. En la pestaña **Galería** apruebas,
descartas o marcas "Lo hago yo" (para rehacerlo tú en Blender, por ejemplo).

Un encargo con `depende_de` no se puede correr hasta que sus dependencias estén en **listo**.

## Talleres (`config/talleres.json`)

- `tipo`: `llm` (API compatible con OpenAI) o `a1111` (Forge / Automatic1111 con `--api`).
- `gpu`: talleres con la misma gpu no corren a la vez (giga-3060 y giga-forge).
- `cargar`: comando para cambiar de modelo; `{gguf}` y `{flags}` se reemplazan.
  Sin `cargar`, el taller solo usa el modelo que tenga cargado.
- `antes` / `despues`: comandos que corren antes y después de cada encargo en ese taller.
  Útil para el giga: antes de imágenes, apagar el Docker de Qwen para liberar VRAM, y después prenderlo:

      "antes": "ssh server-giga docker stop NOMBRE_CONTENEDOR",
      "despues": "ssh server-giga docker start NOMBRE_CONTENEDOR"

- `acciones`: botones en la página (pausar lab, modelo original…).

## Modelos (`config/modelos.json`)

Catálogo por taller: `id`, `taller`, `gguf` (ruta en esa máquina), `ctx`, `oficios`
recomendados y `flags` extra opcionales. La página muestra ★ en los recomendados
para el oficio del encargo y marca cuál está cargado (lo detecta solo por `/v1/models`).
Agrega aquí los que salgan bien en lab-modelos.

## Cambiar de modelo en la Dell (o cualquier llama-server de systemd)

`servidores/gremio-cargar` cambia el `.gguf` del servicio `llama-server`
**conservando tus flags actuales** (usa un drop-in de systemd; `--original` lo regresa).

En la Dell:

    scp agente:~/gremio/gremio-estudio/servidores/gremio-cargar /tmp/
    sudo install -m 755 /tmp/gremio-cargar /usr/local/bin/
    echo "server1050ti ALL=(root) NOPASSWD: /usr/local/bin/gremio-cargar, /usr/bin/systemctl stop lab-ciclo.timer, /usr/bin/systemctl start lab-ciclo.timer" | sudo tee /etc/sudoers.d/gremio
    sudo chmod 440 /etc/sudoers.d/gremio && sudo visudo -c

Desde agente-server, `ssh server1050ti` debe entrar sin contraseña (llave SSH).
