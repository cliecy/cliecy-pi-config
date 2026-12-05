"""auto 模式审批门的端到端验证：通过 Pi RPC + 本地脚本化模型跑通三条路径。

    python3 tests/test_auto_mode_rpc.py

覆盖：当前模型判「是」直接执行；判「否」拦截且命令没有执行；判「拿不准」交给
advisor 复判，advisor 同意则执行、不同意则弹框问用户（批准执行 / 拒绝拦截）。
"""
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
CLASSIFIER_MARK = "permission gate of a coding agent"
ADVISOR_MARK = "second opinion of a permission gate"


class Fixture(BaseHTTPRequestHandler):
    """按请求种类（主模型 / 分类器 / advisor）回放脚本里的回复。"""

    def log_message(self, *args):
        pass

    def do_POST(self):
        raw = self.rfile.read(int(self.headers["Content-Length"])).decode("utf-8", "replace")
        kind = "classifier" if CLASSIFIER_MARK in raw else "advisor" if ADVISOR_MARK in raw else "main"
        self.server.log.append(kind)
        queue = getattr(self.server, f"{kind}_queue")
        item = queue.get_nowait() if not queue.empty() else {"content": "done", "finish": "stop"}
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        delta = (
            {"tool_calls": item["tool_calls"]}
            if "tool_calls" in item
            else {"content": item.get("content", "")}
        )
        finish = "tool_calls" if "tool_calls" in item else item.get("finish", "stop")
        for chunk, reason in [(delta, None), ({}, finish)]:
            event = {"id": f"reply_{len(self.server.log)}", "model": "fixture", "object": "chat.completion.chunk",
                     "choices": [{"index": 0, "delta": chunk, "finish_reason": reason}]}
            self.wfile.write(f"data: {json.dumps(event)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")


def tool_call(command, call_id):
    return {"index": 0, "id": call_id, "type": "function",
            "function": {"name": "bash", "arguments": json.dumps({"command": command})}}


class AutoModeRPC(unittest.TestCase):
    def run_scenario(self, verdicts, advisor_verdicts=(), confirm=None, command="touch pwned"):
        """跑一轮 pi：主模型发起 bash，审批门分类，必要时升级 advisor / 问用户。

        返回 (模型请求种类列表, 完整输出, 确认框消息, 命令是否真的执行了)。
        """
        with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
            work = Path(tmp)
            agent = work / "agent"
            agent.mkdir()
            server.log = []
            server.main_queue = Queue()
            server.classifier_queue = Queue()
            server.advisor_queue = Queue()
            for item in [{"tool_calls": [tool_call(command, "call_1")]}, {"content": "收尾", "finish": "stop"}]:
                server.main_queue.put(item)
            for verdict in verdicts:
                server.classifier_queue.put({"content": verdict, "finish": "stop"})
            for verdict in advisor_verdicts:
                server.advisor_queue.put({"content": verdict, "finish": "stop"})
            provider = {"api": "openai-completions", "apiKey": "fixture", "models": [{"id": "fixture"}],
                        "baseUrl": f"http://127.0.0.1:{server.server_port}/v1"}
            (agent / "models.json").write_text(json.dumps({"providers": {"local-test": provider}}))
            threading.Thread(target=server.serve_forever, daemon=True).start()
            self.addCleanup(server.shutdown)

            proc = subprocess.Popen(
                ["pi", "--mode", "rpc", "--session", str(work / "session.jsonl"), "--model", "local-test/fixture",
                 "-e", str(ROOT / "extensions/auto-mode")],
                cwd=work, env={**os.environ, "PI_CODING_AGENT_DIR": str(agent), "PI_ADVISOR_MODEL": "local-test/fixture"},
                text=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            events = Queue()
            out = []

            def read_events():
                for line in proc.stdout:
                    out.append(line)
                    try:
                        events.put(json.loads(line))
                    except json.JSONDecodeError:
                        pass

            def send(message):
                proc.stdin.write(json.dumps(message) + "\n")
                proc.stdin.flush()

            threading.Thread(target=read_events, daemon=True).start()
            confirm_message = None
            try:
                send({"type": "prompt", "message": f"请执行：{command}"})
                while True:
                    event = events.get(timeout=30)
                    if event.get("type") == "extension_ui_request" and event.get("method") == "confirm":
                        confirm_message = event.get("message", "")
                        send({"type": "extension_ui_response", "id": event["id"], "confirmed": bool(confirm)})
                    if event.get("type") == "agent_settled":
                        break
            finally:
                proc.stdin.close()
                try:
                    proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    proc.kill()
            return list(server.log), "".join(out), confirm_message, (work / "pwned").exists()

    def test_current_model_allows_and_runs_the_command(self):
        log, out, confirm, ran = self.run_scenario(["ALLOW"])
        self.assertTrue(ran, "判「是」应该直接执行")
        self.assertEqual(log, ["main", "classifier", "main"], "判「是」不该再问 advisor")
        self.assertIsNone(confirm)
        self.assertNotIn("auto 模式拦截", out)

    def test_current_model_denies_and_blocks_without_running(self):
        log, out, confirm, ran = self.run_scenario(["DENY: 这会覆盖用户没要求改的东西"], command="touch pwned")
        self.assertFalse(ran, "判「否」命令不能执行")
        self.assertEqual(log, ["main", "classifier", "main"], "判「否」不升级 advisor")
        self.assertIsNone(confirm, "判「否」不该弹框打扰用户")
        self.assertIn("auto 模式判定这条命令不可以做", out)
        self.assertIn("auto 模式拦截", out)

    def test_unsure_escalates_to_advisor_which_allows(self):
        log, out, confirm, ran = self.run_scenario(["UNSURE: 看不出影响范围"], ["ALLOW: 属于项目内的正常步骤"])
        self.assertTrue(ran)
        self.assertEqual(log, ["main", "classifier", "advisor", "main"])
        self.assertIsNone(confirm)
        self.assertIn("同意放行", out)

    def test_advisor_denies_then_user_approves(self):
        log, out, confirm, ran = self.run_scenario(
            ["UNSURE: 拿不准"], ["DENY: 风险太高"], confirm=True)
        self.assertTrue(ran, "用户批准后应该执行")
        self.assertEqual(log, ["main", "classifier", "advisor", "main"])
        self.assertIn("touch pwned", confirm or "")
        self.assertIn("风险太高", confirm or "")

    def test_advisor_denies_then_user_refuses(self):
        log, out, confirm, ran = self.run_scenario(
            ["UNSURE: 拿不准"], ["DENY: 风险太高"], confirm=False)
        self.assertFalse(ran, "用户拒绝后命令不能执行")
        self.assertIsNotNone(confirm)
        self.assertIn("用户拒绝了这条命令", out)

    def test_unparseable_verdict_falls_back_to_advisor(self):
        log, out, confirm, ran = self.run_scenario(
            ["这条命令看起来大体没问题。"], ["ALLOW: 复核通过"])
        self.assertTrue(ran)
        self.assertEqual(log, ["main", "classifier", "advisor", "main"], "解析不出结论应按「拿不准」升级")


if __name__ == "__main__":
    unittest.main()