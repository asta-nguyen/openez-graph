"""Ground truth for Python callers, from jedi's reference search.

Usage: python py-callers.py <repoRoot> <symbols.json> > truth.json
symbols.json: [{"file": "fastapi/utils.py", "name": "create_model_field", "line": 58}]
`name` may be qualified (`APIRouter.add_api_route`); `line` is the `def` line.
Writes {"file#name": {"calls": [{"path", "line", "topLevel"}], "otherReferences": n}}.
A reference is a call when the next non-space character after the name is "(".
topLevel is true when the call is not inside any function (module or class body).
Needs jedi (pip install jedi).
"""

import json
import os
import sys

import jedi

root, symbols_file = sys.argv[1], sys.argv[2]
project = jedi.Project(root)
symbols = json.load(open(symbols_file))
results = {}

for symbol in symbols:
    path = os.path.join(root, symbol["file"])
    source = open(path, encoding="utf-8").read()
    lines = source.split("\n")
    short = symbol["name"].split(".")[-1]
    def_line = symbol["line"]
    column = lines[def_line - 1].index("def " + short) + len("def ")
    script = jedi.Script(source, path=path, project=project)
    calls = []
    other = 0
    for ref in script.get_references(def_line, column, scope="project"):
        if ref.is_definition():
            continue
        ref_path = os.path.relpath(str(ref.module_path), root)
        ref_lines = open(os.path.join(root, ref_path), encoding="utf-8").read().split("\n")
        rest = ref_lines[ref.line - 1][ref.column + len(short):].lstrip()
        if not rest.startswith("("):
            other += 1
            continue
        ref_script = jedi.Script(
            "\n".join(ref_lines), path=os.path.join(root, ref_path), project=project
        )
        context = ref_script.get_context(ref.line, ref.column)
        while context is not None and context.type not in ("function", "module"):
            context = context.parent()
        calls.append(
            {
                "path": ref_path.replace(os.sep, "/"),
                "line": ref.line,
                "topLevel": context is None or context.type == "module",
            }
        )
    calls.sort(key=lambda call: (call["path"], call["line"]))
    results[f'{symbol["file"]}#{symbol["name"]}'] = {"calls": calls, "otherReferences": other}
    print(f'{symbol["name"]}: {len(calls)} calls', file=sys.stderr)

json.dump(results, sys.stdout, indent=1)
