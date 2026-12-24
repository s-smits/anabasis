#!/usr/bin/env python3
import argparse
import json
import math
import os
import sys
from pathlib import Path


def number(value):
    parsed = float(value)
    if not math.isfinite(parsed):
        raise argparse.ArgumentTypeError("expected a finite number")
    return int(parsed) if parsed.is_integer() and abs(parsed) < 1e21 else parsed


def boolean(value):
    if value not in ("true", "false"):
        raise argparse.ArgumentTypeError("expected true or false")
    return value == "true"


def main(name=None, *flags):
    tools = json.loads(Path(__file__).with_name("tools.json").read_text())
    if name in (None, "-h", "--help"):
        print("ana-tool NAME --help")
        for tool in tools:
            print(tool["name"], tool["description"], sep="  ")
        return
    tool = next((entry for entry in tools if entry["name"] == name), None)
    if tool is None:
        sys.exit("Unknown tool. Run ana-tool --help for the list.")
    parser = argparse.ArgumentParser(prog="ana-tool " + name, description=tool["description"],
                                     epilog="Use --flag=value when a value starts with '-'.",
                                     allow_abbrev=False, argument_default=argparse.SUPPRESS)
    taken = {"help", *(field["cliName"] for field in tool["options"])}
    for field in tool["options"]:
        kind = field["type"]
        options = dict(dest=field["property"], required=field["required"],
                       help=field.get("description", kind).replace("%", "%%"))
        if "choices" in field:
            options.update(choices=field["choices"])
        elif kind == "boolean":
            options.update(nargs="?", const=True, type=boolean, metavar="true|false")
        elif kind == "array":
            options.update(action="extend", nargs="+", metavar="STRING")
        else:
            options.update(type={"integer": int, "number": number, "string": str}[kind], metavar=kind.upper())
        names = ["--" + field["cliName"]]
        if field["property"] not in taken:
            names.append("--" + field["property"])
            taken.add(field["property"])
        parser.add_argument(*names, **options)
    args = vars(parser.parse_args(flags))
    executable = Path(os.environ["ANA_TOOLCHAIN"]) / "bin" / name
    os.execv(executable, [str(executable), json.dumps(args, allow_nan=False)])


if __name__ == "__main__":
    main(*sys.argv[1:])
