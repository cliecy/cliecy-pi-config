"""Exercise /plan through Pi RPC against a scripted, local model. Requires pi on PATH."""
import json
import os
from pathlib import Path
from queue import Queue
import re
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


ROOT = Path(__file__).resolve().parents[1]


class Model(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        text = json.dumps(data['messages'], ensure_ascii=False)
        call = self.server.calls
        self.server.calls += 1
        delta = {'content': 'All steps complete [DONE:99]'}
        finish = 'stop'
        if call in (1, 2, 4):
            plan_id, step = re.findall(r'Plan ([\w-]+), step (\d+)/', text)[-1]
            args = {'planId': plan_id, 'step': int(step), 'status': 'blocked' if call == 2 else 'done',
                    'evidence': 'fixture blocker' if call == 2 else f'verified {step}'}
            delta = {'tool_calls': [{'index': 0, 'id': f'call_{call}', 'type': 'function',
                                      'function': {'name': 'plan_step', 'arguments': json.dumps(args)}}]}
            finish = 'tool_calls'
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        for chunk, reason in [(delta, None), ({}, finish)]:
            event = {'id': f'reply_{call}', 'model': 'fixture', 'object': 'chat.completion.chunk',
                     'choices': [{'index': 0, 'delta': chunk, 'finish_reason': reason}]}
            self.wfile.write(f'data: {json.dumps(event)}\n\n'.encode())
        self.wfile.write(b'data: [DONE]\n\n')


class PlanExecution(unittest.TestCase):
    def test_resume_verified_steps_through_rpc(self):
        with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(('127.0.0.1', 0), Model) as server:
            work = Path(tmp)
            agent = work / 'agent'
            agent.mkdir()
            server.calls = 0
            threading.Thread(target=server.serve_forever, daemon=True).start()
            self.addCleanup(server.shutdown)
            provider = {'api': 'openai-completions', 'apiKey': 'fixture', 'models': [{'id': 'fixture'}],
                        'baseUrl': f'http://127.0.0.1:{server.server_port}/v1'}
            (agent / 'models.json').write_text(json.dumps({'providers': {'local-test': provider}}))
            source = work / 'test plan.md'
            source.write_text('## First\n1. Implement feature\n```md\n1. Example only\n```\n## Acceptance\n- [ ] Verify feature\n')
            session = work / 'session.jsonl'
            for command, expected in [('/plan run test plan.md', '已暂停'), ('/plan resume', '已完成')]:
                with subprocess.Popen(['pi', '--mode', 'rpc', '--session', str(session), '--model', 'local-test/fixture',
                                       '-e', str(ROOT / 'extensions/plan-mode'), '-e', str(ROOT / 'extensions/auto-recover.ts')],
                                      cwd=work, env={**os.environ, 'PI_CODING_AGENT_DIR': str(agent)}, text=True,
                                      stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
                    events = Queue()
                    def read_events():
                        for line in proc.stdout:
                            events.put(json.loads(line))
                    threading.Thread(target=read_events, daemon=True).start()
                    def send(message):
                        proc.stdin.write(json.dumps({'type': 'prompt', 'message': message}) + '\n')
                        proc.stdin.flush()
                    try:
                        send(command)
                        while events.get(timeout=15)['type'] != 'agent_settled':
                            pass
                        send('/plan status')
                        while True:
                            event = events.get(timeout=10)
                            if event.get('method') == 'notify':
                                status = event['message']
                                break
                        self.assertIn(expected, status)
                        self.assertIn('verified 1', status)
                        self.assertIn('fixture blocker' if expected == '已暂停' else 'verified 2', status)
                        self.assertNotIn('Example only', status)
                    finally:
                        proc.stdin.close()
                        try:
                            proc.wait(timeout=5)
                        except subprocess.TimeoutExpired:
                            proc.kill()
                source.write_text('1. This edit must not replace the resumed plan\n')
            self.assertEqual(server.calls, 6)


if __name__ == '__main__':
    unittest.main()
