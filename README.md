# gremio-estudio

Dashboard del gremio (guild model pool). Tú y yo orquestamos: la página muestra
los talleres (modelos locales o de paga), deja crear encargos y asignar cada uno
a un taller. Un runner propio hace el trabajo con herramientas limitadas,
corta antes de reventar el contexto, firma el commit con el nombre del modelo
y deja el sello.

Sin dependencias: solo Node 20+.

## Arrancar en agente-server

    cd ~/gremio
    git clone https://github.com/cHeRaZ-edu/gremio-estudio.git
    cd gremio-estudio
    GREMIO_DIR=~/gremio/guild-model-pool node estudio/server.js

Abre http://192.168.50.47:8095

- `GREMIO_DIR`: dónde viven `encargos/` y `sellos/` (el repo guild-model-pool).
  Si no se pone, usa este mismo repo.
- `config/talleres.json` y `config/proyectos.json`: talleres y rutas de repos.

Más detalle en `estudio/README.md`.
