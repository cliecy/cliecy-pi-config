"""Run actual Pi tools and codemode against a scripted localhost provider."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[1]

class Provider(BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        self.server.requests.append(body)
        n = len(self.server.requests)
        calls = [('job_start', {'command': 'touch direct-marker'}),
                 ('codemode', {'code': 'text(await tools.job_start({command:"touch nested-marker"}))'}),
                 ('codemode', {'code': 'text(await tools.job_status({id:"absent"}))'})]
        delta = {'content': 'finished'}
        if n <= len(calls):
            name,args = calls[n-1]
            delta = {'tool_calls':[{'index':0,'id':f'call{n}','type':'function','function':{'name':name,'arguments':json.dumps(args)}}]}
        self.send_response(200); self.send_header('Content-Type','text/event-stream'); self.end_headers()
        for d,reason in [(delta,None),({},'tool_calls' if n<=len(calls) else 'stop')]:
            packet={'id':str(n),'model':'fixture','choices':[{'index':0,'delta':d,'finish_reason':reason}]}
            self.wfile.write(f'data: {json.dumps(packet)}\n\n'.encode())
        self.wfile.write(b'data: [DONE]\n\n')

class GuardTest(unittest.TestCase):
    def test_real_rpc(self):
        with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(('127.0.0.1',0),Provider) as server:
            work=Path(tmp); agent=work/'agent'; agent.mkdir(); server.requests=[]
            threading.Thread(target=server.serve_forever,daemon=True).start()
            try:
                provider={'api':'openai-completions','baseUrl':f'http://127.0.0.1:{server.server_port}/v1','apiKey':'fixture','models':[{'id':'fixture'}]}
                (agent/'models.json').write_text(json.dumps({'providers':{'local-test':provider}}))
                args=['pi','--offline','--mode','rpc','--model','local-test/fixture','--tools','+codemode','--plan','-e',str(ROOT/'extensions/jobs'),'-e',str(ROOT/'extensions/plan-mode')]
                with subprocess.Popen(args,cwd=work,env={**os.environ,'PI_CODING_AGENT_DIR':str(agent)},stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True) as p:
                    p.stdin.write('{"type":"prompt","message":"probe"}\n');p.stdin.flush()
                    results=[]
                    for line in p.stdout:
                        e=json.loads(line)
                        if e['type']=='tool_execution_end': results.append(e)
                        if e['type']=='agent_settled': break
                    p.stdin.close();p.wait(5)
                self.assertEqual(len(server.requests),4)
                self.assertFalse(any(work.glob('*-marker')))
                transcript=json.dumps(server.requests[-1]['messages'],ensure_ascii=False)
                self.assertIn('本会话没有该任务',transcript)
                self.assertTrue(any(e.get('toolName')=='codemode' for e in results))
                for call in ['call1','call2']:
                    result=next(m for m in server.requests[-1]['messages'] if m.get('tool_call_id')==call)
                    self.assertRegex(str(result['content']),r'(?i)not|unknown|unavailable|disabled|function|规划|拒绝')
            finally: server.shutdown()

if __name__=='__main__': unittest.main()
