#!/usr/bin/env python3
"""Spawn a real Pi TUI from a non-Neovim parent with inherited PI_NVIM_* env.

The extension must ignore the inherited environment because process.ppid does
not equal PI_NVIM_PID. A proof fixture logs session_start so the probe can
verify Pi actually started the TUI before checking that no socket appeared.
"""

import argparse
import json
import os
import pty
import select
import signal
import subprocess
import sys
import time


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--pi-bin", required=True)
    parser.add_argument("--agent-dir", required=True)
    parser.add_argument("--cwd", required=True)
    parser.add_argument("--extension", required=True)
    parser.add_argument("--fixture", required=True)
    parser.add_argument("--trace", required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--socket", required=True)
    parser.add_argument("--token", required=True)
    parser.add_argument("--nvim-pid", required=True)
    parser.add_argument("--xdg-root", required=True)
    parser.add_argument("--wait-seconds", type=float, default=3.0)
    args = parser.parse_args()

    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": os.environ.get("HOME", ""),
        "USER": os.environ.get("USER", ""),
        "LANG": os.environ.get("LANG", "C.UTF-8"),
        "TERM": "xterm-256color",
        "COLORTERM": "truecolor",
        "TMUX": "",
        "TMUX_PANE": "",
        "PI_CODING_AGENT_DIR": args.agent_dir,
        "PI_NVIM_SOCKET": args.socket,
        "PI_NVIM_TOKEN": args.token,
        "PI_NVIM_PID": args.nvim_pid,
        "PI_PROOF_TRACE": args.trace,
        "XDG_CONFIG_HOME": os.path.join(args.xdg_root, "config"),
        "XDG_CACHE_HOME": os.path.join(args.xdg_root, "cache"),
        "XDG_DATA_HOME": os.path.join(args.xdg_root, "data"),
        "XDG_STATE_HOME": os.path.join(args.xdg_root, "state"),
    }
    argv = [
        args.pi_bin,
        "--agent-dir",
        args.agent_dir,
        "--tui-mode",
        "fullscreen",
        "--no-extensions",
        "--no-skills",
        "--no-prompt-templates",
        "--no-context-files",
        "--no-approve",
        "--no-mcp",
        "--offline",
        "--model",
        args.model,
        "-e",
        args.extension,
        "-e",
        args.fixture,
    ]
    master_fd, slave_fd = pty.openpty()
    proc = subprocess.Popen(
        argv,
        cwd=args.cwd,
        env=env,
        stdin=slave_fd,
        stdout=slave_fd,
        stderr=slave_fd,
        start_new_session=True,
        close_fds=True,
    )
    os.close(slave_fd)
    deadline = time.time() + args.wait_seconds
    socket_seen = False
    trace_seen = False
    output_bytes = 0
    try:
        while time.time() < deadline:
            if os.path.exists(args.socket):
                socket_seen = True
                break
            if not trace_seen and os.path.exists(args.trace):
                try:
                    trace_seen = "session_start" in open(args.trace, encoding="utf-8").read()
                except OSError:
                    trace_seen = False
            r, _, _ = select.select([master_fd], [], [], 0.05)
            if r:
                try:
                    chunk = os.read(master_fd, 8192)
                    output_bytes += len(chunk)
                    if not chunk:
                        break
                except OSError:
                    break
            if proc.poll() is not None:
                break
    finally:
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait(timeout=2)
        try:
            os.close(master_fd)
        except OSError:
            pass

    print(json.dumps({
        "ok": (not socket_seen) and trace_seen,
        "socket_created": socket_seen,
        "trace_seen": trace_seen,
        "child_pid": proc.pid,
        "nvim_pid": args.nvim_pid,
        "parent_pid": os.getpid(),
        "output_bytes": output_bytes,
        "returncode": proc.returncode,
    }))
    return 0 if ((not socket_seen) and trace_seen) else 2


if __name__ == "__main__":
    sys.exit(main())
