# gremio-estudio

Fábrica de mesas de trabajo con IA local. Tú y yo hacemos el **plan** (qué mesas hay y qué
encargos tiene cada una); el **despachador** reparte solo el cómputo entre tus máquinas.

- **Mesa**: un área de trabajo con objetivo propio (arte de entidades, texturas, guion, niveles,
  desarrollo de cuartos…), su carpeta, su tipo de trabajo y sus encargos en orden.
- **Candidatos**: salen de **lab-modelos**. Cada mesa dice qué suites del lab le importan
  (`"criterio": {"codigo": 2, "agente": 2}`) y el estudio ordena los modelos de cada máquina por ese puntaje.
  Las mesas de imagen usan los resultados de generativos (Z-Image Turbo, etc.).
- **Despachador** (automático): cada pocos segundos mira qué máquinas están libres (y que el lab no
  esté probando), le da a cada una el siguiente encargo de la mesa que le toque, carga el modelo y lo corre.
  - Agrupa por modelo para no recargar a cada rato.
  - Cada máquina toma primero lo que solo ella puede hacer; si el mejor candidato está en una máquina
    ocupada, otra libre puede usar uno casi igual de bueno (`"tolerancia"`, 15 puntos por defecto).
  - Si un encargo falla o se pasa de contexto, prueba el siguiente candidato. Si se acaban,
    **la mesa se suspende** con el motivo y las demás siguen. Tú la reanudas cuando la revises.
  - Sin trabajo por 10 min, suelta la máquina y regresa su servicio normal.
- **Tipos de mesa**: `texto` (Markdown), `imagen` (stable-diffusion.cpp con las recetas del lab),
  `codigo` (runner con herramientas en el repo del juego, commit firmado por el modelo) y
  `plan` (productor: reparte encargos nuevos entre las otras mesas).
- `despues_de`: una mesa espera a que otras terminen (p. ej. la intro espera al guion y al arte).
- Los resultados de cada mesa quedan en su carpeta dentro del espacio del proyecto, con un
  `.sello.json` por archivo. Git solo se usa en el repo de código.

## Piezas

- `estudio/server.js` y `estudio/public/index.html`: el tablero y el despachador (Node, sin dependencias).
- `estudio/runner.js`: el agente de código (herramientas limitadas al repo, `traer` para assets de otras mesas).
- `servidores/gremio-llm`: en cada máquina, carga un modelo del lab en el puerto del servicio
  **respetando el candado de lab-modelos** (nunca chocan) y lo suelta después.
- `servidores/gremio-imagen.py`: en cada máquina, genera una imagen con sd.cpp usando el catálogo del lab.
- `config/talleres.json`: máquinas (panel del lab, URL del modelo, cómo entrar por ssh).
- `config/proyectos.json`: espacio de trabajo, repo de código y plan de cada proyecto.
- `planes/backrooms.json`: el plan de Backrooms (mesas y encargos iniciales).

## Instalar

En **cada máquina con lab-modelos** (Dell, giga):

    git clone https://github.com/cHeRaZ-edu/gremio-estudio.git ~/gremio-estudio
    bash ~/gremio-estudio/servidores/instalar.sh

En **agente-server**:

    cd ~/gremio/gremio-estudio && git pull
    mkdir -p /home/agente/gremio/proyectos/backrooms
    sudo systemctl restart gremio-estudio

agente-server debe entrar sin contraseña a `server-giga` y `server1050ti` (los alias de ssh que ya tienes),
y el panel del lab debe estar corriendo en cada máquina (`:8090`).

Abre http://192.168.50.47:8095 y dale **Encender fábrica**.

## Probar que el juego abra

Una mesa de codigo con `"prueba": "juego"` no termina hasta que el juego abre en chromium, pasa la intro, no tiene errores de consola y se ve algo en pantalla. La captura queda en la carpeta de la mesa.
A mano: `node estudio/probar-juego.mjs ~/gremio/backrooms /tmp/captura.png`

## Crear un proyecto

En el tablero, **+ Nuevo proyecto**: nombre, 2D o 3D y la idea. Se crea completo en `~/gremio/proyectos/<id>/` (plan, repo del juego en `juego/`, assets y estado); no hay que clonar ni editar este repo.
Todos los proyectos comparten las maquinas y se turnan por encargo. Si una maquina esta ocupada, con mas de 25% de GPU en otra cosa o apagada, su trabajo espera y sigue solo.
El boton **Jugar** abre el juego del proyecto en el puerto 5180 (uno a la vez).

Con `"movimiento": "primera_persona"` en la mesa, la prueba tambien camina con WASD, gira y mide hacia donde se movio la camara (three.js).

## Piezas

Una mesa con `"modo": "piezas"` no toca el juego: cada encargo hace `src/piezas/<x>.js` (logica) y `piezas/<x>/` (su prueba sola, en 3D, 2D o pantalla). Al pasar la prueba automatica queda **por aprobar**: en el tablero se abre con **Probar** y se aprueba o se regresa con una nota, que le llega al modelo. Lo que depende de esa pieza (`despues_de`) espera. La mesa `union` arma el juego al final con las piezas aprobadas, sin poder cambiarlas.

## Interruptor del lab

**🧪 Lab** apaga lab-modelos en todas las maquinas: detiene la prueba en curso y congela su vuelta automatica (`~/lab/.ultimo_ciclo` en el año 2100). El panel `:8090` sigue vivo porque de ahi salen las calificaciones. Sigue apagado aunque reinicies; si una maquina estaba apagada, se le aplica al volver.
