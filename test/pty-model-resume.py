#!/usr/bin/env python3
"""Smoke-test model/effort persistence and image routing in an isolated Profile."""
import fcntl
import os
import pty
import re
import select
import shutil
import signal
import struct
import subprocess
import sys
import termios
import time
from pathlib import Path

assert os.environ.get('DSH_HOME'), 'DSH_HOME must select an isolated mock Profile'
DSH = os.environ.get('DSH_BIN') or shutil.which('dsh')
assert DSH, 'DSH_BIN must select the target Harness runtime'
SEED_DSH = os.environ.get('DSH_TEST_SEED_BIN')
SEED_HOME = os.environ.get('DSH_TEST_SEED_HOME')
assert bool(SEED_DSH) == bool(SEED_HOME), 'set both seed runtime and seed Home for cross-version recovery'
version = subprocess.check_output([DSH, '--version'], text=True).strip()
has_pending_selection = tuple(map(int, version.split('-')[0].split('.'))) >= (0, 2, 2)
OUT = Path(sys.argv[1] if len(sys.argv) > 1 else '/tmp/dsh-tui-model-resume.log')
PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
TITLE = 'model-resume-smoke-target'
logs = bytearray()


class Terminal:
    def __init__(self, *args, binary=DSH, home=os.environ['DSH_HOME']):
        self.output = bytearray()
        self.master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 140, 0, 0))
        self.pid = os.fork()
        if self.pid == 0:
            os.setsid()
            fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
            for fd in (0, 1, 2):
                os.dup2(slave, fd)
            os.close(self.master)
            os.close(slave)
            os.environ.update(TERM='xterm-256color', DSH_TELEMETRY_MODE='DISABLED', DSH_HOME=home)
            os.execv(binary, [binary, '--profile', 'tui', *args])
        os.close(slave)

    def drain(self, seconds):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            ready, _, _ = select.select([self.master], [], [], min(0.1, max(0, deadline - time.monotonic())))
            if ready:
                try:
                    chunk = os.read(self.master, 65536)
                except OSError:
                    return
                if not chunk:
                    return
                self.output.extend(chunk)

    def wait(self, text, start=0, timeout=25):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            clean = re.sub(rb'\x1b\[[0-?]*[ -/]*[@-~]', b'', self.output[start:]).decode('utf-8', 'replace')
            if text in clean:
                return
            self.drain(0.1)
        raise AssertionError('Missing terminal output: ' + text)

    def send(self, text):
        os.write(self.master, text.encode())

    def command(self, text, expected):
        start = len(self.output)
        self.send(text + '\r')
        self.wait(expected, start)
        return start

    def model(self, model):
        self.command('/model', 'MODELS')
        self.send(model)
        self.drain(0.3)
        start = len(self.output)
        self.send('\r')
        self.wait(f'mock/{model} (active now', start)
        if model != 'mock-text':
            self.wait('SELECT VARIANT', start)
            self.send('\x1b')
            self.drain(0.2)

    def probe(self, name, model, effort, native=True):
        start = len(self.output)
        self.send(f'\x1b]1337;File=inline=1;size=70;width=1;height=1:{PNG}\x07')
        self.wait('[Image #1]', start)
        start = len(self.output)
        self.send(f'smoke-probe {name}\r')
        for expected in (f'smoke-result:{name}', f'model={model}', f'effort={effort}',
                         f'images={1 if native else 0}', f'notice={str(not native).lower()}', 'identity=true'):
            self.wait(expected, start)
        self.drain(0.4)

    def exit(self):
        self.send('/exit\r')
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            self.drain(0.1)
            pid, status = os.waitpid(self.pid, os.WNOHANG)
            if pid:
                self.pid = None
                assert os.waitstatus_to_exitcode(status) == 0, 'TUI exited unsuccessfully'
                return
        raise AssertionError('TUI did not exit')

    def close(self):
        logs.extend(self.output)
        if self.pid:
            try:
                os.killpg(self.pid, signal.SIGKILL)
                os.waitpid(self.pid, 0)
            except ProcessLookupError:
                pass
        os.close(self.master)


terminal = None
try:
    terminal = Terminal(binary=SEED_DSH or DSH, home=SEED_HOME or os.environ['DSH_HOME'])
    terminal.wait('type a message', timeout=40)
    terminal.wait('dsh-tui-mock-ready')
    terminal.model('mock-v2')
    terminal.command('/effort high', 'high (new sessions default)')
    terminal.probe('before-resume', 'mock-v2', 'high')
    terminal.command('/rename ' + TITLE, 'session renamed to: ' + TITLE)
    if SEED_DSH:
        terminal.exit()
        terminal.close()
        terminal = None
        shutil.copytree(Path(SEED_HOME) / 'sessions', Path(os.environ['DSH_HOME']) / 'sessions')
        terminal = Terminal()
        terminal.wait('type a message', timeout=40)
        terminal.wait('dsh-tui-mock-ready', timeout=40)
    else:
        terminal.command('/clear', 'Session cleared. New session started.')
    terminal.model('mock-v1')
    terminal.command('/effort off', 'off (new sessions default)')
    terminal.probe('other-default', 'mock-v1', 'off')
    resume_start = terminal.command('/resume', 'SESSIONS')
    terminal.wait(TITLE, resume_start)
    resume_start = len(terminal.output)
    terminal.send('\r')
    terminal.wait('smoke-probe before-resume', resume_start)
    terminal.command('/status', 'mock/mock-v2')
    terminal.probe('slash-resume', 'mock-v2', 'high')
    terminal.exit()
    terminal.close()
    terminal = Terminal('-c')
    terminal.wait('dsh-tui-mock-ready', timeout=40)
    terminal.wait('type a message', timeout=40)
    terminal.command('/status', 'mock/mock-v2')
    terminal.probe('continue-resume', 'mock-v2', 'high')
    terminal.command('/effort off', 'off (new sessions default)')
    btw_start = terminal.command('/btw smoke-probe btw-effort', 'smoke-result:btw-effort')
    terminal.wait('model=mock-v2', btw_start)
    terminal.wait('effort=off', btw_start)
    terminal.drain(0.3)
    terminal.model('mock-text')
    terminal.probe('text-fallback', 'mock-text', 'provider', native=False)
    terminal.model('mock-v1')
    terminal.command('/effort off', 'off (new sessions default)')
    terminal.exit()
    terminal.close()
    terminal = None
    # Durable pending choices were introduced in 0.2.2. Older Harness resumes
    # the last request route; the TUI must not invent a model/selection event.
    if has_pending_selection:
        terminal = Terminal('-c')
        terminal.wait('dsh-tui-mock-ready', timeout=40)
        terminal.wait('type a message', timeout=40)
        terminal.command('/status', 'mock/mock-v1')
        terminal.probe('pending-resume', 'mock-v1', 'off')
        terminal.exit()
        terminal.close()
        terminal = None
        print('✓ pending model/effort selection survives -c before another request')
    print('✓ model resume smoke: model/effort switch, /resume, -c, images, prompt identity and /btw effort')

    if version == '0.4.0-rc.1':
        terminal = Terminal()
        terminal.wait('type a message', timeout=40)
        terminal.wait('dsh-tui-mock-ready')
        terminal.command('smoke-pressure', 'pressure-ready')
        terminal.drain(0.5)
        terminal.command('smoke-after-pressure', 'pressure-checkpoint-received')
        terminal.drain(0.6)
        terminal.exit()
        terminal.close()
        terminal = Terminal('-c')
        terminal.wait('type a message', timeout=40)
        terminal.wait('dsh-tui-mock-ready')
        terminal.command('smoke-resume-pressure', 'pressure-checkpoint-restored')
        terminal.drain(0.6)
        terminal.exit()
        terminal.close()
        terminal = None
        print('✓ automatic pressure checkpoint reaches the next request and survives -c')

    # Verify schemas actually exposed to the model, rather than only checking
    # that the blank-session preset picker reports a successful switch.
    for number, preset in ((3, 'minimal'), (4, 'cordis'), (1, 'standard'), (2, 'ptc')):
        terminal = Terminal()
        terminal.wait('type a message', timeout=40)
        terminal.wait('dsh-tui-mock-ready')
        terminal.command('/preset', 'AGENT PRESETS')
        terminal.send(str(number))
        terminal.drain(0.3)
        start = len(terminal.output)
        terminal.send('\r')
        terminal.wait('agent preset · ' + preset, start)
        start = terminal.command('smoke-tools', 'catalog-end')
        clean = re.sub(rb'\x1b\[[0-?]*[ -/]*[@-~]', b'', terminal.output[start:]).decode('utf-8', 'replace')
        tools = set(re.findall(r'catalog-tool:([\w-]+)', clean))
        assert tools, preset + ' exposed no tools'
        legacy_workflow = os.environ.get('DSH_TEST_LEGACY_WORKFLOW')
        if legacy_workflow is not None:
            expected = legacy_workflow == '1' and preset in ('standard', 'cordis')
            assert ('workflow' in tools) == expected, f'{preset} unexpected Workflow visibility: {tools}'
        if preset == 'minimal':
            assert {'bash', 'read_image'} <= tools, 'minimal lost its shell/image tools: ' + repr(tools)
            assert not ({'read', 'write', 'edit', 'subagent', 'subagent_fork', 'list_subagent_models',
                         'todo_write', 'web_fetch', 'create_team'} & tools), 'minimal inherited full tools: ' + repr(tools)
        elif preset == 'ptc':
            assert tools == {'run_code'}, 'PTC must expose its executor transport: ' + repr(tools)
        elif preset == 'cordis':
            assert 'subagent' in tools, 'cordis lost delegation: ' + repr(tools)
            assert len({'cordis_inspect', 'cordis_inspect_query'} & tools) == 1, 'cordis inspection tool missing or duplicated: ' + repr(tools)
        else:
            assert {'bash', 'subagent'} <= tools, 'standard lost its native tools: ' + repr(tools)
        terminal.exit()
        terminal.close()
        terminal = None
    print('✓ preset tool catalogs: minimal isolation, standard/cordis native tools and PTC executor')
finally:
    if terminal:
        terminal.close()
    OUT.write_bytes(logs)
