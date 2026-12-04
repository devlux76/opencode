#!/usr/bin/env python3
"""Audit Claude Code subagent transcripts for Zhao discipline and token use.

usage:
  zhao-audit.py report <subagents_dir> [--since-ts ISO] [--json out.json]
  zhao-audit.py watch  <subagents_dir> [--warn 100000] [--stop 125000]

A tool call counts as a FAILURE when it is not a Zhao tool (mcp__zhao__*) or when
it is mcp__zhao__text_edit (the escape hatch). Harness plumbing (ToolSearch,
SubagentHandback, StructuredOutput) is excluded. Context = input + cache tokens
of the latest assistant turn; peak is reported.
"""

import json
import sys
import time
from pathlib import Path

PLUMBING = {"ToolSearch", "SubagentHandback", "StructuredOutput"}


def summarize(path):
    agent = {"id": path.stem.removeprefix("agent-"), "file": str(path), "calls": [], "errors": [],
             "peak_context": 0, "output_tokens": 0, "task": "", "first_ts": None, "last_ts": None,
             "done": False}
    pending = {}
    for line in path.read_text(errors="replace").splitlines():
        try:
            row = json.loads(line)
        except json.JSONDecodeError:
            continue
        ts = row.get("timestamp")
        if ts:
            agent["first_ts"] = agent["first_ts"] or ts
            agent["last_ts"] = ts
        msg = row.get("message") or {}
        content = msg.get("content")
        if not agent["task"] and msg.get("role") == "user" and isinstance(content, str):
            agent["task"] = " ".join(content.split("TASK", 1)[-1].split())[:120]
        usage = msg.get("usage")
        if msg.get("role") == "assistant" and usage:
            ctx = sum(usage.get(k) or 0 for k in ("input_tokens", "cache_read_input_tokens",
                                                   "cache_creation_input_tokens"))
            agent["peak_context"] = max(agent["peak_context"], ctx)
            agent["output_tokens"] += usage.get("output_tokens") or 0
        if not isinstance(content, list):
            continue
        for part in content:
            if part.get("type") == "tool_use":
                if part.get("id") in pending:
                    continue
                name = part.get("name", "")
                if name == "SubagentHandback":
                    agent["done"] = True
                call = {"name": name, "arg": brief(part.get("input") or {})}
                pending[part.get("id")] = call
                agent["calls"].append(call)
            if part.get("type") == "tool_result":
                call = pending.get(part.get("tool_use_id"))
                text = flatten(part.get("content"))
                if call and call["name"].startswith("mcp__zhao__") and ('"error"' in text[:400] or part.get("is_error")):
                    agent["errors"].append({"tool": call["name"], "arg": call["arg"], "result": text[:300]})
    agent["failures"] = [c for c in agent["calls"] if is_failure(c["name"])]
    return agent


def is_failure(name):
    if name in PLUMBING:
        return False
    return not name.startswith("mcp__zhao__") or name == "mcp__zhao__text_edit"


def brief(args):
    for key in ("command", "file_path", "pattern", "path", "query", "name_path", "find", "url"):
        if key in args:
            return f"{key}={str(args[key])[:140]}"
    return str(args)[:140]


def flatten(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(flatten(c.get("text", "")) if isinstance(c, dict) else str(c) for c in content)
    return str(content)


def agents(directory, since=None):
    out = [summarize(p) for p in sorted(Path(directory).glob("agent-*.jsonl"))]
    return [a for a in out if not since or (a["first_ts"] or "") >= since]


def report(directory, since=None, json_out=None):
    rows = agents(directory, since)
    for a in rows:
        zhao = sum(c["name"].startswith("mcp__zhao__") for c in a["calls"])
        print(f"## {a['id']}  peak_ctx={a['peak_context']:,}  out={a['output_tokens']:,}  "
              f"calls={len(a['calls'])} zhao={zhao} failures={len(a['failures'])} zhao_errors={len(a['errors'])}")
        print(f"   task: {a['task']}")
        for c in a["failures"]:
            print(f"   FAIL {c['name']}: {c['arg']}")
        for e in a["errors"]:
            print(f"   ZERR {e['tool']} ({e['arg']}): {e['result'][:160]}")
    total_calls = sum(len(a["calls"]) for a in rows)
    total_fail = sum(len(a["failures"]) for a in rows)
    print(f"\nTOTAL agents={len(rows)} calls={total_calls} failures={total_fail} "
          f"max_peak_ctx={max((a['peak_context'] for a in rows), default=0):,}")
    if json_out:
        Path(json_out).write_text(json.dumps(rows, indent=1))


def watch(directory, warn, stop):
    seen = {}
    while True:
        for a in agents(directory):
            level = "STOP" if a["peak_context"] >= stop else "WARN" if a["peak_context"] >= warn else None
            if level and seen.get(a["id"]) != level and not a["done"]:
                seen[a["id"]] = level
                print(f"{level} agent={a['id']} ctx={a['peak_context']:,} task={a['task'][:80]}", flush=True)
        time.sleep(15)


if __name__ == "__main__":
    mode, directory = sys.argv[1], sys.argv[2]
    opts = dict(zip(sys.argv[3::2], sys.argv[4::2]))
    if mode == "watch":
        watch(directory, int(opts.get("--warn", 100000)), int(opts.get("--stop", 125000)))
    else:
        report(directory, opts.get("--since-ts"), opts.get("--json"))
