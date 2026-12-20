# Estudio (detalles)

Ver el README principal. Notas de operación:

- Estado global (fábrica encendida, máquinas habilitadas): `estudio/estado.json` (no va al repo).
- Estado de cada proyecto (mesas, encargos, intentos): `<espacio>/.gremio/estado.json`.
- Bitácoras: `<espacio>/.gremio/logs/<mesa>__<encargo>.jsonl`.
- Variables: `PORT` (8095), `GREMIO_TICK` (segundos entre revisiones, 15), `GREMIO_REPOSO_MIN` (10).
- En cada máquina: `~/lab/gremio-llm estado | usar RUTA | soltar` para revisar o soltar a mano.

## Formato del plan

    {
      "nombre": "Backrooms",
      "design": "DESIGN.md",                 (relativo al repo de código)
      "mesas": [{
        "id": "texturas", "nombre": "Diseño · texturas", "tipo": "imagen",
        "carpeta": "texturas", "estilo": "...", "negativo": "...", "ancho": 512, "alto": 512, "cantidad": 2,
        "criterio": {"codigo": 2, "agente": 2},   (mesas de texto/código/plan: suites del lab y su peso)
        "modelos": ["qwen3.6"],                   (opcional: limitar candidatos)
        "max_candidatos": 3, "tolerancia": 15, "despues_de": ["otra-mesa"],
        "encargos": [{"id": "alfombra", "titulo": "...", "detalle": "...", "cantidad": 2}]
      }]
    }
