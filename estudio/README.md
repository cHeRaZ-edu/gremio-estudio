# Estudio del gremio

Página para orquestar a mano: tú eliges qué encargo hace cada taller (modelo).
Nada se ejecuta solo. OpenCode no participa: el estudio trae su propio runner.

## Arrancar (en agente-server)

    cd ~/gremio/gremio-estudio
    GREMIO_DIR=~/gremio/guild-model-pool node estudio/server.js

Abre http://192.168.50.47:8095 (o por Tailscale).

## Qué hace

- **Talleres**: lee `config/talleres.json`, muestra si cada modelo está en línea
  y si está ocupado. Botones de acciones (pausar/reanudar lab) por taller.
- **Encargos**: los crea en `encargos/<proyecto>/<id>.json`. En cada uno eliges
  taller y máximo de pasos, y le das "Asignar y correr".
- **Runner** (`estudio/runner.js`): loop propio con 5 herramientas
  (listar, leer, escribir, ejecutar, terminar). Solo puede tocar el repo del
  proyecto, un comando a la vez, salidas recortadas a 4000 caracteres y se
  detiene al 80% del contexto del taller antes de reventar.
- **Al terminar bien**: commit firmado con el nombre del modelo y sello en
  `sellos/<id>.sello.json`. El encargo pasa a "revision" y tú decides:
  Aprobar o Rehacer.
- **Bitácora**: cada paso en vivo, más la barra de contexto. Se guarda en
  `estudio/logs/<id>.jsonl`.

## Configuración

- `config/proyectos.json`: proyecto -> carpeta del repo en agente-server.
- `config/talleres.json`: url (API compatible con OpenAI), modelo, ctx y acciones.
  Para DeepSeek, exporta `DEEPSEEK_API_KEY` antes de arrancar.

Los botones de acciones usan ssh desde agente-server. Para que "Pausar lab"
funcione sin contraseña, en cada servidor agrega con `sudo visudo -f /etc/sudoers.d/gremio`:

    server1050ti ALL=(root) NOPASSWD: /usr/bin/systemctl stop lab-ciclo.timer, /usr/bin/systemctl start lab-ciclo.timer

(cambia `server1050ti` por el usuario de ese servidor, por ejemplo `giga`).

## Como servicio

    sudo cp estudio/gremio-estudio.service /etc/systemd/system/
    sudo systemctl daemon-reload
    sudo systemctl enable --now gremio-estudio
