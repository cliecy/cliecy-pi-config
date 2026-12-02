"""Exercise /doctor and the loaded advisor in an isolated Pi RPC session."""
import hashlib
import json
import os
from pathlib import Path
from queue import Queue
import subprocess
import tempfile
import threading
import unittest

ROOT = Path(__file__).resolve().parents[1]


def snapshot(root):
    return {p.relative_to(root): hashlib.sha256(p.read_bytes()).digest()
            for p in root.rglob('*') if p.is_file()}


class DoctorTest(unittest.TestCase):
    def test_config_precedence_and_read_only_report(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            repo, agent = work/'config repo', work/'agent'
            for path in [repo, agent]:
                (path/'extensions').mkdir(parents=True)
            subprocess.run(['git', 'init', '-q', str(repo)], check=True)
            advisor = (ROOT/'extensions/advisor.ts').read_text()
            (repo/'extensions/advisor.ts').write_text(advisor)
            (agent/'extensions/advisor.ts').write_text(advisor.replace('autoInterject: false,', 'autoInterject: true,', 1))
            cfg = agent/'advisor.json'
            cfg.write_text('{"autoInterject":true}')
            secret = 'fixture-private-value'
            sentinel = work/'service-started'
            mcp = {'mcpServers': {'fixture': {'command': 'touch', 'args': [str(sentinel)], 'env': {'TEST': secret},
                                                'url': 'http://localhost/?q='+secret, 'headers': {'Authorization': secret}}}}
            (agent/'mcp.json').write_text(json.dumps(mcp))
            (repo/'mcp.json').write_text(json.dumps(mcp).replace(secret,'<REDACTED>'))
            (agent/'settings.json').write_text('{}')
            (repo/'settings.json').write_text('{')
            args = ['pi','--mode','rpc','--offline','--no-mcp','--no-extensions','--no-session','-e',str(agent/'extensions/advisor.ts'),'-e',str(ROOT/'extensions/doctor')]
            with subprocess.Popen(args,cwd=work,env={**os.environ,'PI_CODING_AGENT_DIR':str(agent)},stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True) as proc:
                events = Queue()
                def consume():
                    for line in proc.stdout:
                        events.put(json.loads(line))
                threading.Thread(target=consume,daemon=True).start()
                def send(command):
                    proc.stdin.write(json.dumps(command)+'\n');proc.stdin.flush()
                def wait_for(pred):
                    while True:
                        event=events.get(timeout=10)
                        if pred(event): return event
                def report():
                    before = snapshot(repo), snapshot(agent)
                    send({'type':'prompt','message':f'/doctor "{repo}"'})
                    msg=wait_for(lambda e:e.get('method')=='notify' and 'advisor.autoInterject' in e.get('message',''))['message']
                    self.assertEqual(before,(snapshot(repo),snapshot(agent)))
                    self.assertNotIn(secret,msg);self.assertFalse(sentinel.exists())
                    return msg
                try:
                    send({'type':'get_commands','id':'ready'}); wait_for(lambda e:e.get('id')=='ready')
                    msg=report()
                    for expected in ['仓库默认 false','安装版默认 true','advisor.ts:', '磁盘有效值 true','显式值 true 仍优先','当前会话 true（advisor.json 显式值','部署跳过','JSON 损坏','fixture · 仓库存在',str(agent)]: self.assertIn(expected,msg)
                    for value, expected in [('{"autoInterject":false}','磁盘有效值 false'),('{}','字段缺省'),('{"autoInterject":1}','字段类型无效'),('{','JSON 损坏')]:
                        cfg.write_text(value);msg=report();self.assertIn(expected,msg);self.assertIn('当前会话 true',msg)
                    cfg.unlink();msg=report();self.assertIn('磁盘有效值 true（缺失或不可读',msg)
                    (repo/'extensions/advisor.ts').write_text('// other implementation');self.assertIn('仓库默认 未知',report())
                finally:
                    proc.stdin.close();proc.wait(8)


if __name__=='__main__': unittest.main()
