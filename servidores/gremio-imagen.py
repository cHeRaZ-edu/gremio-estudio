#!/usr/bin/env python3
"""gremio-imagen: genera UNA imagen con stable-diffusion.cpp usando las recetas de lab-modelos.

Uso: gremio-imagen.py --modelo z-image-turbo-q4 --prompt "..." [--negativo ".."] [--ancho 768 --alto 1024 --seed N]
Imprime una sola linea JSON: {"ok": true, "png": "<base64>", "seed": N, "segundos": S, "config": "..."}

- Reusa gen_modelos.CATALOGO y gen_pruebas.preparar_sd (los parametros se adaptan a la version de sd-cli).
- Respeta el candado del lab: si el gremio ya tiene la maquina (gremio-llm), apaga su llama-server para liberar
  VRAM; si no, toma el candado, para el servicio de inferencia y lo regresa al terminar.
Se instala en ~/lab junto a gen_pruebas.py.
"""
import argparse
import base64
import contextlib
import fcntl
import json
import os
import random
import subprocess
import sys
import tempfile
import time

LAB = os.environ.get("LAB") or os.path.expanduser("~/lab")
sys.path.insert(0, LAB)


def salir(d, codigo=0):
    print(json.dumps(d))
    sys.exit(codigo)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--modelo", required=True)
    ap.add_argument("--prompt", required=True)
    ap.add_argument("--negativo", default="")
    ap.add_argument("--ancho", type=int, default=768)
    ap.add_argument("--alto", type=int, default=768)
    ap.add_argument("--seed", type=int, default=None)
    a = ap.parse_args()

    with contextlib.redirect_stdout(sys.stderr):      # gen_pruebas imprime avisos: que no ensucien el JSON
        import gen_pruebas as gp
        receta = gp.CATALOGO.get(a.modelo)
        if not receta or receta.get("tipo") != "imagen":
            salir({"ok": False, "error": f"{a.modelo} no es un modelo de imagen del catalogo"}, 2)
        prep = gp.preparar_sd(receta)
    if not prep:
        salir({"ok": False, "error": "faltan archivos del modelo o sd-cli (ver lab generativos)"}, 2)
    sd, args_archivos, args_receta, config = prep

    est = os.path.join(LAB, ".gremio")
    sesion = os.path.exists(os.path.join(est, "candado.pid"))
    candado = None
    servicio_estaba = False
    if sesion:
        subprocess.run([os.path.join(LAB, "gremio-llm"), "parar-srv"], capture_output=True)
    else:
        candado = open(os.path.join(LAB, ".lock"), "w")
        try:
            fcntl.flock(candado, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            salir({"ok": False, "error": "el lab esta ocupado"}, 3)
        servicio_estaba = subprocess.run([os.path.join(LAB, "servicio.sh"), "activo"], capture_output=True).returncode == 0
        if servicio_estaba:
            subprocess.run([os.path.join(LAB, "servicio.sh"), "parar"], capture_output=True)
            time.sleep(3)

    seed = a.seed if a.seed is not None else random.randint(1, 2 ** 31 - 1)
    salida = tempfile.mktemp(suffix=".png", prefix="gremio_")
    cmd = [sd] + args_archivos + ["-p", a.prompt] + (["-n", a.negativo] if a.negativo else []) + \
          ["-W", str(a.ancho), "-H", str(a.alto), "-s", str(seed), "-o", salida, "-t", gp.HILOS] + args_receta
    t0 = time.time()
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=gp.TIEMPO_IMG)
        rc, log = r.returncode, r.stdout + r.stderr
    except subprocess.TimeoutExpired:
        rc, log = "tiempo", ""
    finally:
        if candado and servicio_estaba:
            subprocess.run([os.path.join(LAB, "servicio.sh"), "iniciar"], capture_output=True)
    seg = round(time.time() - t0, 1)
    if rc != 0 or not os.path.exists(salida):
        salir({"ok": False, "error": gp.error_de_log(log, rc)[:200], "segundos": seg}, 1)
    if gp.imagen_plana(salida):
        os.remove(salida)
        salir({"ok": False, "error": "imagen plana (un solo color)", "segundos": seg}, 1)
    with open(salida, "rb") as f:
        png = base64.b64encode(f.read()).decode()
    os.remove(salida)
    salir({"ok": True, "png": png, "seed": seed, "segundos": seg, "config": config})


if __name__ == "__main__":
    main()
