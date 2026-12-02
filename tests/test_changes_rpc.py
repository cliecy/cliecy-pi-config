"""Verify request boundaries through Pi's real queued follow-up and goal continuation."""
import json
import os
from pathlib import Path
from queue import Queue
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[1]

class Provider(BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_POST(self):
        self.rfile.read(int(self.headers['Content-Length']))
        self.server.count += 1
        n = self.server.count
        if n == 1:
            self.server.ready.set()
            self.server.release.wait(8)
        steps=self.server.steps
        delta={'content':'ok'}; reason='stop'
        if n in steps:
            name,args=steps[n];reason='tool_calls'
            delta={'tool_calls':[{'index':0,'type':'function','id':f'call{n}','function':{'name':name,'arguments':json.dumps(args)}}]}
        self.send_response(200);self.send_header('Content-Type','text/event-stream');self.end_headers()
        for d,r in [(delta,None),({},reason)]:
            chunk={'id':str(n),'model':'fixture','choices':[{'index':0,'delta':d,'finish_reason':r}]}
            self.wfile.write(f'data: {json.dumps(chunk)}\n\n'.encode())
        self.wfile.write(b'data: [DONE]\n\n')

class Requests(unittest.TestCase):
    def test_boundaries(self):
        with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(('127.0.0.1',0),Provider) as s:
            work=Path(tmp)/'repo';work.mkdir();agent=Path(tmp)/'agent';agent.mkdir();session=Path(tmp)/'session.jsonl'
            subprocess.run(['git','init','-q'],cwd=work,check=True)
            (work/'sample').write_text('initial\n')
            s.count=0;s.steps={1:('write',{'path':'sample','content':'first\n'}),3:('write',{'path':'sample','content':'second\n'}),6:('goal_check',{'status':'done','evidence':'fixture goal verified'})}
            s.ready=threading.Event();s.release=threading.Event()
            threading.Thread(target=s.serve_forever,daemon=True).start()
            provider={'api':'openai-completions','apiKey':'fixture','baseUrl':f'http://127.0.0.1:{s.server_port}/v1','models':[{'id':'fixture'}]}
            (agent/'models.json').write_text(json.dumps({'providers':{'local-test':provider}}))
            cmd=['pi','--offline','--mode','rpc','--model','local-test/fixture','--session',str(session),'-e',str(ROOT/'extensions/changes'),'-e',str(ROOT/'extensions/goal.ts')]
            try:
                with subprocess.Popen(cmd,cwd=work,stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,env={**os.environ,'PI_CODING_AGENT_DIR':str(agent)}) as p:
                    q=Queue()
                    def events():
                        for line in p.stdout:q.put(json.loads(line))
                    threading.Thread(target=events,daemon=True).start()
                    def send(text,**kw):
                        p.stdin.write(json.dumps(dict(type='prompt',message=text,**kw))+'\n');p.stdin.flush()
                    def until(pred):
                        while True:
                            event=q.get(timeout=12)
                            if pred(event):return event
                    def report():
                        send('/changes sample');return until(lambda e:e.get('method')=='notify' and '本轮' in e.get('message',''))['message']
                    try:
                        send('first');self.assertTrue(s.ready.wait(8));send('second',streamingBehavior='followUp',id='queued')
                        self.assertTrue(until(lambda e:e.get('id')=='queued')['success']);s.release.set()
                        until(lambda e:e['type']=='agent_settled');diff=report();self.assertIn('-first',diff);self.assertIn('+second',diff)
                        send('/goal set fixture');until(lambda e:e['type']=='agent_settled');self.assertEqual(diff,report())
                        send('third');until(lambda e:e['type']=='agent_settled');self.assertIn('无变化',report())
                    finally:
                        s.release.set();p.stdin.close();p.wait(8)
                entries=[json.loads(line) for line in session.read_text().splitlines()]; users={e['id'] for e in entries if e.get('message',{}).get('role')=='user'}
                snapshots=[e['data'] for e in entries if e.get('customType')=='changes-baseline-v1'];self.assertEqual(len(snapshots),3);self.assertTrue(all(s['request'] in users for s in snapshots))
            finally:s.shutdown()

if __name__=='__main__':unittest.main()
