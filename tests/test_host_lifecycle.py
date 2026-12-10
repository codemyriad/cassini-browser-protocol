"""Check the portable lifecycle corpus, including crash admissions on a logical clock."""
import json
from pathlib import Path
import unittest

VECTORS = json.loads((Path(__file__).resolve().parents[1] /
                      'conformance/control/host-lifecycle-vectors.json').read_text())


class HostLifecycleTests(unittest.TestCase):
    def test_convergence_schedule(self):
        case = VECTORS['convergence']
        self.assertEqual(len(set(case['installations'])), 2)
        self.assertEqual(set(case['clients']), {
            'appWatcher', 'controlHost', 'audioHost', 'settings', 'setup', 'audioProxy', 'appUpdater',
        })
        rounds = range(case['firstRoundMs'], case['lastRoundMs'] + 1, case['roundIntervalMs'])
        self.assertEqual((rounds[0], rounds[-1]), (0, 60_000))
        self.assertGreater(len(rounds), 2)
        self.assertEqual(case['expect']['status'], 'compatible')
        self.assertEqual((case['expect']['minStarts'], case['expect']['maxStarts']), (1, 2))

    def test_live_service_probes(self):
        election = VECTORS['incumbentWins']
        self.assertNotEqual(election['start'], election['startWhileListening'])
        self.assertEqual(set(election['expect']['candidateOutcomes']), {'connected', 'exited'})
        mismatch = VECTORS['protocolMismatch']
        self.assertNotEqual(mismatch['start'], mismatch['connectFrom'])
        self.assertTrue(all(v != mismatch['serviceProtocol'] for v in mismatch['clientProtocols']))
        self.assertEqual(mismatch['expect']['status'], 'incompatible')
        for case in (election, mismatch):
            self.assertEqual(case['expect']['starts'], 1)
        for case in (election, mismatch, VECTORS['convergence']):
            self.assertIs(case['expect']['sameInstance'], True)
            self.assertEqual(case['expect']['clientTerminationAttempts'], 0)

    def test_crash_admission_oracle(self):
        case = VECTORS['startupCrash']
        self.assertIs(case['crashBeforeListening'], True)
        self.assertEqual(len(set(case['alternateInstallations'])), 2)
        recent = []
        hold = 0
        until = 0
        for probe in case['attempts']:
            now = probe['atMs']
            recent = [t for t in recent if t > now - 60_000]
            if now >= until + 60_000:
                hold = 0
            admit = now >= until and len(recent) < 3
            self.assertIs(admit, probe['admitted'], probe)
            if admit:
                recent.append(now)
                if len(recent) == 3 or hold:
                    hold = min(300_000, hold * 2) if hold else 30_000
                    until = now + hold
