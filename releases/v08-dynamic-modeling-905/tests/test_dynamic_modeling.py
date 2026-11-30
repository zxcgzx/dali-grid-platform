"""Integration checks for the staged modeling stream; no external services."""
from __future__ import annotations

import ast
import copy
import json
import socket
import sys
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import engine
import server


class DynamicModelingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = server.create_server(0)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.base = f'http://127.0.0.1:{cls.server.server_port}'
        with urllib.request.urlopen(cls.base + '/api/session', timeout=5) as response:
            cls.token = json.load(response)['token']

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=5)

    def request(self, body, *, headers=None, authenticated=True):
        request_headers = {'Content-Type': 'application/json'}
        if authenticated:
            request_headers['X-Platform-Token'] = self.token
        request_headers.update(headers or {})
        data = body if isinstance(body, bytes) else json.dumps(body).encode('utf-8')
        return urllib.request.urlopen(
            urllib.request.Request(self.base + '/api/model/stream', data=data, headers=request_headers),
            timeout=10,
        )

    def events(self, body):
        with self.request(body) as response:
            self.assertEqual(response.status, 200)
            self.assertEqual(response.headers.get_content_type(), 'application/x-ndjson')
            self.assertEqual(response.headers['Cache-Control'], 'no-store')
            self.assertEqual(response.headers['X-Accel-Buffering'], 'no')
            events = [json.loads(line) for line in response if line.strip()]
        self.assertEqual([event['seq'] for event in events], list(range(1, len(events) + 1)))
        elapsed = [event['elapsed_ms'] for event in events]
        self.assertEqual(elapsed, sorted(elapsed))
        self.assertTrue(all('progress' not in event and 'tokens' not in event for event in events))
        return events

    def test_rule_analysis_and_compilation_are_real(self):
        prompt = engine.SCENARIOS[2]['prompt']
        expected_spec = engine.analyze(prompt)
        expected_compiled = engine.compile_spec(expected_spec)
        # The stream must never submit requests to a remote model/solver service.
        with mock.patch.object(server.Handler, 'proxy', side_effect=AssertionError('unexpected external request')):
            events = self.events({'prompt': prompt})
        self.assertEqual([event['type'] for event in events], ['started', 'analysis', 'compiled', 'complete'])
        self.assertTrue(all(event['source'] == 'local-rules' for event in events))
        self.assertEqual(events[1]['data'], expected_spec)
        self.assertEqual(events[2]['data'], expected_compiled)
        self.assertFalse(any(condition['confirmed'] for condition in events[1]['data']['conditions']))
        self.assertEqual(events[3]['data'], {
            'spec_hash': expected_compiled['spec_hash'], 'status': 'draft',
            'requires_review': True, 'solver_called': False,
        })
        ast.parse(events[2]['data']['code'])

    def test_supplied_spec_is_compiled_without_reparsing(self):
        spec = engine.analyze(engine.SCENARIOS[2]['prompt'])
        spec['s']['constraints'][0]['value'] = 3
        spec['conditions'][0]['confirmed'] = True
        original = copy.deepcopy(spec)
        with mock.patch.object(engine, 'analyze', side_effect=AssertionError('supplied spec must not be reparsed')):
            events = self.events({'spec': spec})
        self.assertEqual(events[0]['data']['mode'], 'compile')
        self.assertTrue(all(event['source'] == 'provided-spec' for event in events))
        self.assertEqual(events[1]['data'], original)
        self.assertEqual(events[2]['data'], engine.compile_spec(original))

    def test_missing_values_are_preserved_as_questions(self):
        events = self.events({'prompt': engine.SCENARIOS[1]['prompt']})
        spec = events[1]['data']
        self.assertIsNone(spec['delta_pi'][0]['value'])
        self.assertTrue(spec['missing_information'])
        self.assertIsNone(events[2]['data']['changes'][0]['after'])
        self.assertTrue(events[-1]['data']['requires_review'])
        self.assertFalse(events[-1]['data']['solver_called'])

    def test_unknown_object_keeps_analysis_and_ends_with_error(self):
        events = self.events({'prompt': '将母线B999999的有功负荷提高10%。'})
        self.assertEqual([event['type'] for event in events], ['started', 'analysis', 'error'])
        self.assertEqual(events[-1]['data']['stage'], 'compile')
        self.assertIn('B999999', events[-1]['data']['message'])
        self.assertTrue(any('B999999' in q['question'] for q in events[1]['data']['missing_information']))

    def test_invalid_spec_is_a_terminal_stream_error(self):
        events = self.events({'spec': {'case_id': 'different-case'}})
        self.assertEqual([event['type'] for event in events], ['started', 'analysis', 'error'])
        self.assertEqual(events[-1]['data']['stage'], 'compile')
        self.assertIn('数据版本', events[-1]['data']['message'])

    def test_unexpected_failure_is_one_sanitized_stream_error(self):
        with mock.patch.object(engine, 'analyze', side_effect=RuntimeError('private internal detail')):
            events = self.events({'prompt': '将B3负荷提高15%'})
        self.assertEqual([event['type'] for event in events], ['started', 'error'])
        self.assertEqual(events[-1]['data']['stage'], 'analysis')
        self.assertNotIn('private', events[-1]['data']['message'])

    def test_revision_replaces_one_parameter_and_retains_other_settings(self):
        base = engine.analyze('将母线B3的有功负荷提高10%；将机组G1的有功出力上限设置为30MW。')
        base['R'].update(solver='COPT', rate_zero_policy='unlimited', b_convention='per_end')
        for condition in base['conditions']:
            condition['confirmed'] = True
        original = copy.deepcopy(base)
        events = self.events({'base_spec': base, 'prompt': '将母线B3的有功负荷提高15%'})
        self.assertEqual(events[0]['data']['mode'], 'revise')
        self.assertEqual(events[-1]['type'], 'complete')
        revised = events[1]['data']
        b3 = next(p for p in revised['delta_pi'] if p['entity_id'] == 'B3')
        self.assertAlmostEqual(b3['value'], 1.15)
        self.assertEqual(next(p for p in revised['delta_pi'] if p['entity_id'] == 'G1'), base['delta_pi'][1])
        self.assertEqual(revised['R'], base['R'])
        self.assertEqual(revised['prompt'], base['prompt'])
        self.assertIn('将母线B3的有功负荷提高15%', revised['clarifications'])
        old_condition = next(c for c in revised['conditions'] if c['id'] == base['delta_pi'][0]['requirement_id'])
        self.assertEqual(old_condition['superseded_by'], b3['requirement_id'])
        self.assertFalse(next(c for c in revised['conditions'] if c['id'] == b3['requirement_id'])['confirmed'])
        self.assertEqual(base, original)
        semantic = [row for row in engine.validation(revised)['rows'] if row['layer'] == '语义回译']
        self.assertFalse(any(row['status'] == 'block' for row in semantic))

    def test_revision_changes_only_explicit_constraint(self):
        base = engine.analyze(engine.SCENARIOS[2]['prompt'])
        revised = self.events({'base_spec': base, 'prompt': '每时段最多开断2条'})[1]['data']
        constraints = {c['kind']: c['value'] for c in revised['s']['constraints']}
        self.assertEqual(constraints, {'max_open': 2, 'switch_budget': 4})
        self.assertEqual(revised['delta_pi'], base['delta_pi'])
        self.assertEqual(revised['s']['objectives'], base['s']['objectives'])
        self.assertEqual(revised['R'], base['R'])

    def test_revision_adds_objective_without_resetting_existing_weight(self):
        base = engine.analyze(engine.SCENARIOS[0]['prompt'])
        base['s']['objectives'][0]['weight'] = 2.5
        revised = self.events({'base_spec': base, 'prompt': '增加电压偏移目标'})[1]['data']
        self.assertEqual(revised['s']['objectives'], [
            {'kind': 'redispatch', 'weight': 2.5}, {'kind': 'voltage_deviation', 'weight': 1.0},
        ])
        self.assertEqual(revised['level'], 'L3')

    def test_revision_removes_only_requested_budget(self):
        base = engine.analyze(engine.SCENARIOS[2]['prompt'].replace('，', '；'))
        for text in ['删除动作预算', '移除动作预算']:
            with self.subTest(text=text):
                revised = self.events({'base_spec': base, 'prompt': text})[1]['data']
                self.assertEqual([c['kind'] for c in revised['s']['constraints']], ['max_open'])
                self.assertEqual(revised['s']['types'], base['s']['types'])
                self.assertEqual(revised['delta_pi'], base['delta_pi'])
                old_budget = next(c for c in revised['conditions'] if '最多4次' in c['text'])
                self.assertTrue(old_budget.get('superseded_by'))

    def test_revision_is_atomic_for_unknown_or_partially_supported_requests(self):
        base = engine.analyze(engine.SCENARIOS[0]['prompt'])
        original = copy.deepcopy(base)
        for text in [
            '让模型更智能', 'B999999负荷提高15%',
            'B3负荷提高15%；删除全部电压约束',
            'B3负荷提高15%并删除全部电压约束',
            'B3负荷提高15%；B3负荷提高20%',
            'B3不要修改负荷提高15%', '每时段最多开断2条',
        ]:
            with self.subTest(text=text):
                events = self.events({'base_spec': base, 'prompt': text})
                self.assertEqual([event['type'] for event in events], ['started', 'error'])
                self.assertEqual(events[-1]['data']['stage'], 'analysis')
                self.assertEqual(base, original)

    def test_revision_can_explicitly_enable_ots_before_adding_limit(self):
        base = engine.analyze(engine.SCENARIOS[0]['prompt'])
        revised = engine.revise_spec(base, '扩展为OTS；每时段最多开断2条')
        self.assertIn('OTS', revised['s']['types'])
        self.assertEqual(revised['s']['constraints'][0]['value'], 2)

    def test_revision_preserves_shared_requirement_and_clears_resolved_question(self):
        base = engine.analyze(engine.SCENARIOS[0]['prompt'])
        shared = base['delta_pi'][0]['requirement_id']
        base['delta_pi'][1]['requirement_id'] = shared
        revised = engine.revise_spec(base, 'B3负荷提高15%')
        self.assertFalse(next(c for c in revised['conditions'] if c['id'] == shared).get('superseded_by'))
        uncertain = engine.analyze(engine.SCENARIOS[1]['prompt'])
        revised = engine.revise_spec(uncertain, '线路L151的容量降低10%')
        self.assertFalse(revised['missing_information'])
        self.assertFalse(revised['inference_chain'])
        self.assertAlmostEqual(revised['delta_pi'][0]['value'], 0.9)

    def test_revision_time_changes_preserve_full_horizon_patch_scope(self):
        base = engine.analyze(engine.SCENARIOS[0]['prompt'])
        revised = engine.revise_spec(base, '采用4个时段；每时段30分钟')
        self.assertEqual(revised['R']['periods'], 4)
        self.assertEqual(revised['R']['step_minutes'], 30)
        self.assertTrue(all(p['time_to'] == 4 for p in revised['delta_pi']))
        partial = copy.deepcopy(base)
        partial['delta_pi'][0]['time_from'] = 5
        with self.assertRaisesRegex(ValueError, '截断'):
            engine.revise_spec(partial, '采用4个时段')

    def test_bad_requests_are_rejected_before_stream_headers(self):
        bad_bodies = [
            {}, {'prompt': ''}, {'prompt': ' ' * 40001}, {'prompt': 'x' * 40001},
            {'prompt': 5}, {'spec': []}, [], b'{"prompt":NaN}',
        ]
        for body in bad_bodies:
            with self.subTest(body_type=type(body).__name__):
                with self.assertRaises(urllib.error.HTTPError) as error:
                    self.request(body)
                self.assertEqual(error.exception.code, 400)
                self.assertEqual(error.exception.headers.get_content_type(), 'application/json')
        # Reject the advertised size before reading a large request body.
        with self.assertRaises(urllib.error.HTTPError) as error:
            self.request({'prompt': 'x'}, headers={'Content-Length': '2000001'})
        self.assertEqual(error.exception.code, 400)

    def test_token_and_origin_guards_are_unchanged(self):
        attempts = [
            {'authenticated': False},
            {'headers': {'X-Platform-Token': 'wrong'}},
            {'headers': {'Origin': 'https://different.invalid'}},
            {'headers': {'Host': 'different.invalid'}},
            {'headers': {'Sec-Fetch-Site': 'cross-site'}},
        ]
        for options in attempts:
            with self.subTest(options=options):
                with self.assertRaises(urllib.error.HTTPError) as error:
                    self.request({'prompt': engine.SCENARIOS[0]['prompt']}, **options)
                self.assertEqual(error.exception.code, 403)

    def test_started_is_flushed_and_disconnect_stops_compilation(self):
        entered = threading.Event()
        release = threading.Event()
        finished = threading.Event()
        spec = engine.analyze(engine.SCENARIOS[0]['prompt'])
        original_stream = server.Handler.stream_model

        def delayed_analysis(prompt):
            entered.set()
            if not release.wait(5):
                raise AssertionError('test did not release analysis')
            return spec

        def observe_stream(handler, body):
            try:
                return original_stream(handler, body)
            finally:
                finished.set()

        payload = json.dumps({'prompt': spec['prompt']}).encode('utf-8')
        headers = (
            'POST /api/model/stream HTTP/1.1\r\n'
            f'Host: 127.0.0.1:{self.server.server_port}\r\n'
            f'X-Platform-Token: {self.token}\r\n'
            'Content-Type: application/json\r\n'
            f'Content-Length: {len(payload)}\r\n\r\n'
        ).encode('ascii')
        with mock.patch.object(engine, 'analyze', side_effect=delayed_analysis), \
                mock.patch.object(engine, 'compile_spec') as compile_call, \
                mock.patch.object(server.Handler, 'stream_model', observe_stream):
            connection = socket.create_connection(('127.0.0.1', self.server.server_port), timeout=5)
            try:
                connection.sendall(headers + payload)
                self.assertTrue(entered.wait(5))
                raw = b''
                while b'"type":"started"' not in raw or not raw.endswith(b'\n'):
                    part = connection.recv(65536)
                    self.assertTrue(part)
                    raw += part
                # The first event arrived while analyze is still waiting.
                self.assertFalse(release.is_set())
                connection.shutdown(socket.SHUT_RDWR)
                connection.close()
                release.set()
                self.assertTrue(finished.wait(5))
                compile_call.assert_not_called()
            finally:
                connection.close()
                release.set()


if __name__ == '__main__':
    unittest.main(verbosity=2)
