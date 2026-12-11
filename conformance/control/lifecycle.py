#!/usr/bin/env python3
"""Host and broker lifecycle conformance (D-1405), platform-neutral.

    python3 conformance/control/lifecycle.py LAUNCHER [--case NAME] [--seconds N]

LAUNCHER adapts a platform host to four commands (SPEC-CONTROL.md, 'Host and broker
lifecycle'): `service`, `client KIND`, `status` and `quit`. The runner itself opens no IPC and
sends no signal while a case passes, so it runs unchanged on Linux, macOS and Windows; a
LAUNCHER ending in `.py` runs under this Python. Every case runs in its own 0700 directory with
CASSINI_CONTROL_SOCKET and CASSINI_LIFECYCLE_DIR pointing inside it, so the user's running app,
socket, budget and Library are never used or touched. `--seconds` caps each case's duration
for self-tests; conformance runs use the literal durations.
"""
import argparse
import itertools
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
from jsonschema import Draft202012Validator

ROOT = Path(__file__).resolve().parents[2]
SCHEMA = json.loads((ROOT / 'schemas/control-lifecycle.schema.json').read_text())
VECTORS = json.loads(Path(__file__).with_name('lifecycle-vectors.json').read_text())
CLIENT_BOUND = 10.0   # failure-only bound on one launcher command
BUDGET_SUFFIX = '.start-budget.json'   # the record next to the endpoint (SPEC-CONTROL.md)


def validator(name):
    return Draft202012Validator(dict(SCHEMA['$defs'][name], **{'$defs': SCHEMA['$defs']}))


STATUS, RESULT, START = validator('status'), validator('clientResult'), validator('start')


def kill(pid):
    """Last-resort cleanup after a failed case: SIGKILL where it exists, TerminateProcess on Windows."""
    try:
        os.kill(pid, getattr(signal, 'SIGKILL', signal.SIGTERM))
    except OSError:   # already gone, not ours, or not permitted
        pass


def rotation(identities):
    """Every client kind from every installation, so no kind is only ever paired with one identity."""
    return list(itertools.product(VECTORS['clientKinds'], identities))


class Case:
    def __init__(self, launcher, case, directory):
        self.launcher, self.case, self.directory = launcher, case, directory
        self.command = [sys.executable, str(launcher)] if launcher.suffix == '.py' else [str(launcher)]
        self.pids = set()
        self.base = dict(os.environ, CASSINI_CONTROL_SOCKET=str(directory / 'control.sock'),
                         CASSINI_LIFECYCLE_DIR=str(directory), CASSINI_LIBRARY_DIR=str(directory / 'Library'))
        self.base.pop('CASSINI_LIFECYCLE_FAIL_AT_START', None)

    def env(self, identity, **extra):
        return dict(self.base, CASSINI_LIFECYCLE_IDENTITY=identity,
                    CASSINI_LIFECYCLE_PROTOCOL=str(self.case['protocols'][identity]), **extra)

    def launch(self, identity, *arguments, **extra):
        completed = subprocess.run(self.command + list(arguments), env=self.env(identity, **extra),
                                   stdin=subprocess.DEVNULL, capture_output=True, timeout=CLIENT_BOUND)
        assert completed.returncode == 0, f'{arguments[0]} exited {completed.returncode}'
        return completed.stdout.decode().splitlines()

    def spawn(self, identity, *arguments):
        return subprocess.Popen(self.command + list(arguments), env=self.env(identity), stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def probe(self):
        """The running service's status, or None; never starts, stops or replaces anything."""
        lines = self.launch(self.case['identities'][0], 'status')
        assert len(lines) <= 1, 'status must print at most one line'
        if not lines:
            return None
        status = json.loads(lines[0])
        STATUS.validate(status)
        self.pids.add(status['pid'])
        return status

    def client(self, identity, kind, **extra):
        lines = self.launch(identity, 'client', kind, **extra)
        assert len(lines) == 1, f'client {kind} must print exactly one result line'
        result = json.loads(lines[0])
        RESULT.validate(result)
        return result

    def quit(self, identity):
        """Explicit user quit; the command returns once the service has ended itself."""
        self.launch(identity, 'quit')

    def charged(self):
        """The persistent start budget's charges: the endpoint-derived record's admissions and
        pending start, or None while no start has written it. Read, never written."""
        try:
            record = json.loads((Path(self.base['CASSINI_CONTROL_SOCKET'] + BUDGET_SUFFIX)).read_bytes())
        except FileNotFoundError:
            return None
        assert isinstance(record, dict) and 'admissionsMs' in record and 'pending' in record, \
            'the start budget record has no admissionsMs or pending'
        return record['admissionsMs'], record['pending']

    def admissions(self):
        return [record for record in self.starts() if record['type'] == 'admitted']

    def starts(self):
        try:
            lines = (self.directory / 'starts.ndjson').read_text().splitlines()
        except FileNotFoundError:
            return []
        records = [json.loads(line) for line in lines if line]
        for record in records:
            START.validate(record)
        return records

    def cleanup(self):
        try:
            self.quit(self.case['identities'][0])
        except (AssertionError, OSError, subprocess.TimeoutExpired):
            pass
        for pid in self.pids:   # only services that answered on this private endpoint
            kill(pid)


def convergence(run, case, seconds):
    """Two rounds, one per installation owning the service: every client kind of both
    installations meets a service of each installation, at least once and for the duration."""
    pairs = rotation(case['identities'])
    for turn, owner in enumerate(case['identities']):
        if turn:
            run.quit(owner)
            assert run.probe() is None, 'the service answered after an explicit quit returned'
        first = run.client(owner, 'watcher')
        assert first['outcome'] == 'connected', f'first client: {first["outcome"]}'
        incumbent = run.probe()
        assert incumbent, 'no service answers after a connected client'
        deadline = time.monotonic() + seconds / 2
        for count in itertools.count():
            if count >= len(pairs) and time.monotonic() >= deadline:
                break
            kind, identity = pairs[count % len(pairs)]
            result = run.client(identity, kind)
            assert result['outcome'] == 'connected', f'{kind} client: {result["outcome"]}'
            status = run.probe()
            assert status, f'the {kind} client closed the running service'
            assert status['instance'] == incumbent['instance'], f'the {kind} client replaced the running service'
            assert len(run.admissions()) <= case['maxAdmissions'], f'more than {case["maxAdmissions"]} admitted starts'


def incumbent(run, case, seconds):
    """`seconds` is the failure-only bound on the second start deciding its election."""
    a, b = case['identities']
    assert run.client(a, 'watcher')['outcome'] == 'connected'
    first = run.probe()
    assert first, 'no service answers after a connected client'
    before, admitted, charged = len(run.starts()), len(run.admissions()), run.charged()
    second = run.spawn(b, 'service')
    try:
        second.wait(timeout=seconds)
    except subprocess.TimeoutExpired:
        raise AssertionError('a second service start did not return after its election') from None
    finally:
        if second.poll() is None:
            second.kill()
            second.wait()
    starts = run.starts()
    assert len(starts) == before + 1 and starts[-1]['identity'] == b, 'the second service start never logged its start'
    assert len(run.admissions()) == admitted, 'a second service start logged an admission after losing its election'
    assert run.charged() == charged, 'a second service start charged the persistent start budget before losing its election'
    status = run.probe()
    assert status and status['instance'] == first['instance'], 'a second service start took the endpoint'
    for kind in VECTORS['clientKinds']:
        result = run.client(b, kind)
        assert result['outcome'] == 'connected', f'{kind} client: {result["outcome"]}'
        status = run.probe()
        assert status and status['instance'] == first['instance'], f'the {kind} client replaced the incumbent'
    assert len(run.admissions()) <= case['maxAdmissions'], f'more than {case["maxAdmissions"]} admitted starts'


def mismatch(run, case, seconds):
    a, b = case['identities']
    assert run.client(a, 'watcher')['outcome'] == 'connected'
    first = run.probe()
    assert first, 'no service answers after a connected client'
    deadline = time.monotonic() + seconds
    for count, kind in enumerate(itertools.cycle(VECTORS['clientKinds'])):
        if count >= len(VECTORS['clientKinds']) and time.monotonic() >= deadline:
            break
        result = run.client(b, kind)
        assert result['outcome'] == 'incompatible', f'{kind} client of another protocol: {result["outcome"]}'
        status = run.probe()
        assert status and status['instance'] == first['instance'], f'the {kind} client of another protocol replaced the service'
        assert len(run.admissions()) <= case['maxAdmissions'], f'more than {case["maxAdmissions"]} admitted starts'


def budget(run, case, seconds):
    deadline, pairs, outcomes = time.monotonic() + seconds, rotation(case['identities']), set()
    for count in itertools.count():
        if count >= len(pairs) and time.monotonic() >= deadline:
            break
        kind, identity = pairs[count % len(pairs)]
        result = run.client(identity, kind, CASSINI_LIFECYCLE_FAIL_AT_START='1')
        assert result['outcome'] in ('held', 'unavailable'), f'a failing service reported {result["outcome"]}'
        outcomes.add(result['outcome'])
        assert len(run.admissions()) <= case['maxAdmissions'], f'more than {case["maxAdmissions"]} admitted starts of a failing service'
    assert 'held' in outcomes, 'the start budget never refused a start'


CHECKS = dict(convergence=convergence, incumbent=incumbent, mismatch=mismatch, budget=budget)


def run(launcher, case, seconds=None, env=None):
    try:
        with tempfile.TemporaryDirectory(prefix='cassini-lifecycle-', ignore_cleanup_errors=True) as temporary:
            directory = Path(temporary)
            directory.chmod(0o700)
            state = Case(launcher, case, directory)
            state.base.update(env or {})
            try:
                CHECKS[case['kind']](state, case, min(case['seconds'], seconds or case['seconds']))
            finally:
                state.cleanup()
        print('PASS', case['name'])
        return True
    except Exception as error:   # one failing case must not hide the others
        print('FAIL', case['name'], f'{type(error).__name__}: {error}', file=sys.stderr)
        return False


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('launcher', type=Path)
    parser.add_argument('--case', action='append')
    parser.add_argument('--seconds', type=float)
    arguments = parser.parse_args()
    cases = [case for case in VECTORS['cases'] if not arguments.case or case['name'] in arguments.case]
    if not cases:
        sys.exit('no such case')
    results = [run(arguments.launcher.resolve(), case, arguments.seconds) for case in cases]
    print(f'{sum(results)} passed, {results.count(False)} failed')
    sys.exit(0 if all(results) else 1)
