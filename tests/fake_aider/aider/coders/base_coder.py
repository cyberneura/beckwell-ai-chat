# aider.coders.base_coder.Coder の偽物。run_one に渡す文字で、試したい動きを選ぶ
import subprocess
import sys
import time

from aider.commands import Commands, SwitchCoder


class Model:
    name = "fake-model"
    weak_model = None


class Coder:
    def __init__(self, io, edit_format="diff"):
        self.io = io
        self.main_model = Model()
        self.edit_format = edit_format
        self.root = "/repo"
        self.abs_fnames = set()
        self.abs_read_only_fnames = set()
        self.commands = Commands()
        self.total_cost = 0.0
        self.message_tokens_sent = 0
        self.message_tokens_received = 0
        self.partial_response_content = ""
        self.reasoning_tag_name = "thinking-content-fake"

    def get_rel_fname(self, name):
        return name

    def run(self, with_message=None, preproc=True):
        raise AssertionError("the bridge must replace Coder.run")

    # 本物と同じく、2 回目の ^C で終わる (中継が無効にしていることを確かめる)
    def keyboard_interrupt(self):
        sys.exit(9)

    def show_send_output_stream(self, completion):
        for text in completion:
            self.partial_response_content += text
            sys.stdout.write(text)
            yield text

    def calculate_and_show_tokens_and_cost(self, messages, completion=None):
        self.total_cost += 0.25
        self.message_tokens_sent += 100
        self.message_tokens_received += 10

    def show_usage_report(self):
        self.io.tool_output("Tokens: 100 sent, 10 received.")

    def show_auto_commit_outcome(self, res):
        pass

    # aider の send_message と同じく、ストリーミング中の KeyboardInterrupt は受け止めてターンを閉じる
    def send_message(self, chunks, delay):
        self.partial_response_content = ""
        try:
            for _ in self.show_send_output_stream(self.slow(chunks, delay)):
                pass
            self.calculate_and_show_tokens_and_cost([])
        except KeyboardInterrupt:
            self.keyboard_interrupt()
        self.show_usage_report()

    def slow(self, chunks, delay):
        for chunk in chunks:
            time.sleep(delay)
            yield chunk

    def run_one(self, text, preproc):
        command, _, arg = text.partition(" ")
        if command == "stream":
            self.send_message(["<thinking-content-fake>", "plan", "</thinking-content-fake>", "Hello", " world"], 0.01)
        elif command == "slow":
            self.send_message(["tick "] * 1000, 0.01)
        elif command == "confirm":
            self.io.tool_output(f"answer={self.io.confirm_ask('Proceed?', subject=arg or None)}")
        elif command == "prompt":
            self.io.tool_output(f"text={self.io.prompt_ask('Name?', default='anon')}")
        elif command == "sleep":
            # KeyboardInterrupt を受け止めない処理 (git や lint の最中) の中止
            time.sleep(float(arg or 5))
        elif command == "print":
            sys.stdout.write("partial ")
            sys.stdout.write("line\nsecond")
        elif command == "switch":
            raise SwitchCoder(edit_format="ask")
        elif command == "commit":
            self.show_auto_commit_outcome(("abc1234", "feat: change"))
        elif command == "child":
            subprocess.run(["sh", "-c", "echo child-out; read line; echo read=$line"], check=False)
        elif command == "fail":
            raise ValueError("boom")
