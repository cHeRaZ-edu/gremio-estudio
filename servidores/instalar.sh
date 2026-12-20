#!/usr/bin/env bash
# Instala los scripts del gremio en una maquina que ya tiene lab-modelos en ~/lab.
# Correr EN CADA MAQUINA (Dell, giga):  bash instalar.sh
set -e
LAB="${LAB:-$HOME/lab}"
AQUI="$(cd "$(dirname "$0")" && pwd)"
[ -f "$LAB/equipo.py" ] || { echo "no encuentro lab-modelos en $LAB" >&2; exit 1; }
install -m 755 "$AQUI/gremio-llm" "$LAB/gremio-llm"
install -m 755 "$AQUI/gremio-imagen.py" "$LAB/gremio-imagen.py"
echo "instalado en $LAB:"
"$LAB/gremio-llm" estado
