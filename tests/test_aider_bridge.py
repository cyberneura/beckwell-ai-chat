# aider-bridge.py を、偽の aider (tests/fake_aider) を読ませた本物の Python のプロセスとして動かして確かめる
import json
import os
import queue
import subprocess
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
BRIDGE = os.path.join(HERE, "..", "src", "aider-bridge.py")
FAKE_AIDER = os.path.join(HERE, "fake_aider")


class Bridge:
    def __init__(self, *args, cwd=None):
        with open(BRIDGE, encoding="utf-8") as f:
            source = f.read()
        env = dict(os.environ, PYTHONPATH=FAKE_AIDER)
        self.process = subprocess.Popen(
            [sys.executable, "-c", source, *args],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=env,
            cwd=cwd,
        )
        self.events = queue.Queue()
        self.log = []
        self.stderr = []
        self.prompts_sent = 0
        self.read_error = None
        self.reader = threading.Thread(target=self._read, daemon=True)
        self.reader.start()
        threading.Thread(target=lambda: self.stderr.extend(self.process.stderr), daemon=True).start()

    def _read(self):
        try:
            for line in self.process.stdout:
                self.log.append(json.loads(line))
                self.events.put(self.log[-1])
        except ValueError as error:
            # 行が途切れたり混ざったりした。close で必ずテストを落とす
            self.read_error = f"{error}: {line!r}"
        self.events.put(None)

    def send(self, payload):
        if payload.get("type") == "prompt":
            self.prompts_sent += 1
        self.process.stdin.write(json.dumps(payload) + "\n")
        self.process.stdin.flush()

    def wait(self, kind, timeout=10):
        end = time.time() + timeout
        while time.time() < end:
            try:
                message = self.events.get(timeout=0.1)
            except queue.Empty:
                continue
            if message is None:
                raise AssertionError(f"the bridge exited while waiting for {kind}: {''.join(self.stderr)}")
            if message["type"] == kind:
                return message
        raise AssertionError(f"timed out waiting for {kind}")

    def turn(self, text, timeout=10):
        self.send({"type": "prompt", "text": text})
        return self.wait("turn_end", timeout)

    def outputs(self):
        return [m["text"] for m in self.log if m["type"] == "output"]

    def close(self):
        if self.process.poll() is None:
            self.process.stdin.close()
            try:
                self.process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
        self.reader.join(timeout=10)
        self.process.stdout.close()
        self.process.stderr.close()

    # どのテストでも、出力の全ての行が JSON として読め、送った prompt ごとに turn_end がちょうど 1 回届いたこと
    def verify(self):
        if self.read_error:
            raise AssertionError(f"a line on stdout was not JSON: {self.read_error}")
        ends = sum(1 for m in self.log if m["type"] == "turn_end")
        if ends != self.prompts_sent:
            raise AssertionError(f"{self.prompts_sent} prompts got {ends} turn_end")


class AiderBridgeTest(unittest.TestCase):
    def start(self, *args, cwd=None):
        bridge = Bridge(*args, cwd=cwd)
        # 後に登録したものが先に走る: 閉じて出力を読み切ってから確かめる
        self.addCleanup(bridge.verify)
        self.addCleanup(bridge.close)
        ready = bridge.wait("ready")
        return bridge, ready

    def assert_alive(self, bridge):
        end = bridge.turn("stream")
        self.assertFalse(end["interrupted"])
        self.assertIsNone(bridge.process.poll())

    def test_reports_the_version_commands_and_state_when_ready(self):
        # Arrange / Act
        bridge, ready = self.start()

        # Assert
        self.assertEqual(ready["version"], "0.0.0-fake")
        self.assertEqual(ready["commands"], [{"name": "add", "description": "Add files to the chat"}, {"name": "chat-mode", "description": "Switch to a new chat mode"}])
        self.assertEqual((ready["model"], ready["editFormat"], ready["root"], ready["files"]), ("fake-model", "diff", "/repo", []))
        self.assertIn("Fake aider started", bridge.outputs())

    def test_streams_thinking_and_text_and_puts_the_usage_in_turn_end(self):
        # Arrange
        bridge, _ = self.start()

        # Act
        end = bridge.turn("stream")

        # Assert
        deltas = [(m["type"], m["text"]) for m in bridge.log if m["type"].endswith("_delta")]
        self.assertEqual("".join(t for k, t in deltas if k == "thinking_delta"), "plan")
        self.assertEqual("".join(t for k, t in deltas if k == "text_delta"), "Hello world")
        self.assertIn({"type": "message_end", "message": 1}, bridge.log)
        self.assertEqual((end["interrupted"], end["cost"], end["tokensSent"], end["tokensReceived"]), (False, 0.25, 100, 10))
        # 標準出力に書かれた答えと usage の行は、output として二重に出さない
        self.assertFalse([t for t in bridge.outputs() if "Hello" in t or "Tokens:" in t])

    def test_a_reply_continued_after_the_output_limit_stays_one_message(self):
        # Arrange
        bridge, _ = self.start()

        # Act
        bridge.turn("continued")

        # Assert
        texts = [(m["message"], m["text"]) for m in bridge.log if m["type"] == "text_delta"]
        self.assertEqual({n for n, _ in texts}, {1})
        self.assertEqual("".join(t for _, t in texts), "```py\nprint(1)\n```")
        self.assertEqual([m for m in bridge.log if m["type"] == "message_end"], [{"type": "message_end", "message": 1}])
        self.assertEqual([m["cost"] for m in bridge.log if m["type"] == "turn_end"], [0.5])

    def test_separate_replies_in_one_turn_are_separate_messages(self):
        # Arrange
        bridge, _ = self.start()

        # Act
        bridge.turn("reflect")

        # Assert
        texts = [(m["message"], m["text"]) for m in bridge.log if m["type"] == "text_delta"]
        self.assertEqual(texts, [(1, "first"), (2, "second")])
        self.assertEqual([m["message"] for m in bridge.log if m["type"] == "message_end"], [1, 2])

    def test_stop_during_streaming_ends_the_turn_and_keeps_aider_running(self):
        # Arrange
        bridge, _ = self.start()
        bridge.send({"type": "prompt", "text": "slow"})
        bridge.wait("text_delta")

        # Act: 続けて押しても、aider の「2 回目の ^C で終わる」にはならない
        bridge.send({"type": "interrupt"})
        bridge.send({"type": "interrupt"})
        end = bridge.wait("turn_end")

        # Assert
        self.assertTrue(end["interrupted"])
        self.assert_alive(bridge)

    def test_stop_during_work_that_does_not_catch_the_interrupt(self):
        # Arrange
        bridge, _ = self.start()
        bridge.send({"type": "prompt", "text": "sleep 5"})
        time.sleep(0.3)

        # Act
        started = time.time()
        bridge.send({"type": "interrupt"})
        end = bridge.wait("turn_end")

        # Assert
        self.assertTrue(end["interrupted"])
        self.assertLess(time.time() - started, 2)
        self.assert_alive(bridge)

    def test_stop_cancels_the_turns_that_were_sent_but_had_not_started(self):
        # Arrange: 1 つ目が動いている間に 2 つ目を送り、すぐ止める
        bridge, _ = self.start()
        bridge.send({"type": "prompt", "text": "sleep 2"})
        bridge.send({"type": "prompt", "text": "stream"})

        # Act
        bridge.send({"type": "interrupt"})
        first = bridge.wait("turn_end")
        second = bridge.wait("turn_end")

        # Assert
        self.assertTrue(first["interrupted"])
        self.assertTrue(second["interrupted"])
        self.assertFalse([m for m in bridge.log if m["type"] == "text_delta"])
        self.assert_alive(bridge)

    def test_stop_while_idle_does_not_cancel_the_next_turn(self):
        # Arrange
        bridge, _ = self.start()
        bridge.send({"type": "interrupt"})
        time.sleep(0.3)

        # Act
        end = bridge.turn("stream")

        # Assert
        self.assertFalse(end["interrupted"])

    def test_stop_right_after_a_turn_ends_is_ignored(self):
        # Arrange
        bridge, _ = self.start()
        bridge.turn("stream")

        # Act
        bridge.send({"type": "interrupt"})
        time.sleep(0.3)

        # Assert
        self.assert_alive(bridge)

    def test_asks_a_confirmation_and_passes_the_answer_to_aider(self):
        # Arrange
        bridge, _ = self.start()
        bridge.send({"type": "prompt", "text": "confirm file.py"})
        request = bridge.wait("request")

        # Act
        bridge.send({"type": "response", "id": request["id"], "answer": "no"})
        bridge.wait("turn_end")

        # Assert
        self.assertEqual((request["kind"], request["question"], request["subject"], request["options"]), ("confirm", "Proceed?", "file.py", ["yes", "no"]))
        self.assertIn("answer=False", bridge.outputs())

    def test_stop_while_waiting_for_an_answer_withdraws_the_question(self):
        # Arrange
        bridge, _ = self.start()
        bridge.send({"type": "prompt", "text": "confirm"})
        request = bridge.wait("request")

        # Act
        bridge.send({"type": "interrupt"})
        cancelled = bridge.wait("request_cancelled")
        end = bridge.wait("turn_end")

        # Assert
        self.assertEqual(cancelled["id"], request["id"])
        self.assertTrue(end["interrupted"])
        self.assert_alive(bridge)

    def test_yes_always_answers_without_asking(self):
        # Arrange
        bridge, _ = self.start("--yes-always")

        # Act
        bridge.turn("confirm")

        # Assert
        self.assertFalse([m for m in bridge.log if m["type"] == "request"])
        self.assertIn("answer=True", bridge.outputs())

    def test_a_text_prompt_uses_the_answer_or_the_default(self):
        # Arrange
        bridge, _ = self.start()

        # Act
        bridge.send({"type": "prompt", "text": "prompt"})
        bridge.send({"type": "response", "id": bridge.wait("request")["id"], "text": "Ada"})
        bridge.wait("turn_end")
        bridge.send({"type": "prompt", "text": "prompt"})
        bridge.send({"type": "response", "id": bridge.wait("request")["id"]})
        bridge.wait("turn_end")

        # Assert
        self.assertEqual([t for t in bridge.outputs() if t.startswith("text=")], ["text=Ada", "text=anon"])

    def test_sends_printed_text_by_lines_and_the_rest_before_the_next_event(self):
        # Arrange
        bridge, _ = self.start()

        # Act
        bridge.turn("print")

        # Assert
        kinds = [(m["type"], m.get("text")) for m in bridge.log if m["type"] in ("output", "turn_end")]
        self.assertEqual(kinds[-3:], [("output", "partial line"), ("output", "second"), ("turn_end", None)])

    def test_child_processes_neither_write_into_nor_read_from_the_json_channel(self):
        # Arrange
        bridge, _ = self.start()

        # Act: 子プロセスが read で待っていれば、ここで止まって時間切れになる
        bridge.turn("child")

        # Assert
        lines = "".join(bridge.stderr).splitlines()
        self.assertIn("child-out", lines)
        self.assertIn("read=", lines)

    def test_a_coder_switch_ends_the_turn_and_reports_the_new_state(self):
        # Arrange
        bridge, _ = self.start()

        # Act
        end = bridge.turn("switch")
        state = bridge.wait("state")

        # Assert
        self.assertNotIn("model", end)
        self.assertEqual(state["editFormat"], "ask")
        self.assert_alive(bridge)

    def test_an_error_in_aider_is_shown_and_the_turn_still_ends(self):
        # Arrange
        bridge, _ = self.start()

        # Act
        end = bridge.turn("fail")

        # Assert
        self.assertFalse(end["interrupted"])
        self.assertIn("ValueError: boom", bridge.outputs())
        self.assert_alive(bridge)

    def test_closing_stdin_stops_the_running_turn_and_exits(self):
        # Arrange
        bridge, _ = self.start()
        bridge.send({"type": "prompt", "text": "slow"})
        bridge.wait("text_delta")

        # Act
        bridge.process.stdin.close()
        bridge.process.wait(timeout=10)

        # Assert
        ends = [m for m in bridge.log if m["type"] == "turn_end"]
        self.assertEqual(len(ends), 1)
        self.assertTrue(ends[0]["interrupted"])
        self.assertEqual(bridge.process.returncode, 0)

    def test_modules_in_the_working_directory_do_not_shadow_the_standard_library(self):
        # Arrange
        with tempfile.TemporaryDirectory() as directory:
            with open(os.path.join(directory, "queue.py"), "w") as f:
                f.write("raise SystemExit('the working directory shadowed queue')\n")

            # Act
            bridge, ready = self.start(cwd=directory)

            # Assert
            self.assertEqual(ready["version"], "0.0.0-fake")


if __name__ == "__main__":
    unittest.main()
