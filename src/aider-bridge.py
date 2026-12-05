# Aider を JSONL で操作するための中継。aider が入った Python で `python -c <このファイル> <aider の引数>` として起動する。
# aider には機械向けの通信のモードが無いので、aider.main.main をそのまま動かし、画面の入出力 (InputOutput) と
# 対話のループ (Coder.run) を差し替える。aider-chat 0.86 で確かめている。
#
# 標準入力 (1 行 1 つの JSON):
#   {"type": "prompt", "text": "..."}            メッセージ (/ や ! で始まれば aider のコマンド)
#   {"type": "interrupt"}                        応答の途中のターンを止める
#   {"type": "response", "id": 1, "answer": "yes" | "no" | "all" | "skip" | "dont"}   確認 (confirm) への返事
#   {"type": "response", "id": 2, "text": "..."}   入力 (prompt) への返事。text が無ければ既定の値
# 標準出力: ready / state / output / text_delta / thinking_delta / message_end / assistant / request /
#   request_cancelled / commit / turn_end (README の「Aider」)

import sys

# `python -c` は作業ディレクトリ (利用者のリポジトリ) を sys.path の先頭に入れる。そこにある json.py や git/ が、
# 標準ライブラリや aider の依存より先に読まれないようにする
if sys.path and sys.path[0] == "":
    del sys.path[0]

import json  # noqa: E402
import os  # noqa: E402
import queue  # noqa: E402
import signal  # noqa: E402
import threading  # noqa: E402
import time  # noqa: E402

_json_out = os.fdopen(os.dup(1), "w", encoding="utf-8", errors="replace")
# 子プロセス (aider の /run や git) が標準出力に書いても JSON 行に混ざらないよう、fd 1 は標準エラーへ向ける
os.dup2(2, 1)
_json_in = os.fdopen(os.dup(0), "r", encoding="utf-8", errors="replace")
# 子プロセスが標準入力を読んで、こちらへの JSON 行を奪わないようにする
_devnull = os.open(os.devnull, os.O_RDONLY)
os.dup2(_devnull, 0)
os.close(_devnull)
sys.stdin = open(os.devnull, "r")

_emit_lock = threading.Lock()
# 本体のスレッドが emit している深さ。シグナルのハンドラーは本体のスレッドで動くので、書いている途中に
# KeyboardInterrupt を起こすと行が途切れる。その間に届いた中止は覚えておき、書き終えてから起こす
_emitting = 0
_deferred_interrupt = False


def emit(payload):
    global _emitting, _deferred_interrupt
    line = json.dumps(payload, ensure_ascii=False) + "\n"
    main_thread = threading.current_thread() is threading.main_thread()
    if main_thread:
        _emitting += 1
    try:
        with _emit_lock:
            # 改行の前で止まっている標準出力の文字を、後から来たイベントより先に出す
            if _capture is not None and payload.get("type") != "output":
                rest = _capture.take()
                if rest:
                    _json_out.write(json.dumps({"type": "output", "level": "info", "text": rest}, ensure_ascii=False) + "\n")
            _json_out.write(line)
            _json_out.flush()
    finally:
        if main_thread:
            _emitting -= 1
            if _emitting == 0 and _deferred_interrupt:
                _deferred_interrupt = False
                if bridge.busy:
                    raise KeyboardInterrupt()


_capture = None


class Bridge:
    def __init__(self):
        self.prompts = queue.Queue()
        self.responses = {}
        self.responses_lock = threading.Lock()
        self.next_request_id = 1
        # busy・queued・cancel_upto・interrupt_sent は turn_lock の中で読み書きする。
        # prompt には受け取った順の番号を振り、中止は「ここまでの番号のターンを止める」(cancel_upto) として覚える。
        # 本体がターンを始める前に届いた中止でも、そのターンを実行しない
        self.turn_lock = threading.Lock()
        self.busy = False
        self.queued = 0
        self.cancel_upto = 0
        self.interrupt_sent = False
        self.ready_sent = False
        self.streaming = False
        self.stream_seen = 0
        self.stream_in_thinking = False
        self.message_serial = 0
        self.turn_cost = 0.0
        self.turn_sent = 0
        self.turn_received = 0
        # aider の usage の行 (Tokens: ... Cost: ...) は turn_end に載せるので、output としては出さない
        self.silent = False

    # 標準入力を読むスレッド
    def read_input(self):
        for line in _json_in:
            line = line.strip()
            if not line:
                continue
            try:
                message = json.loads(line)
            except ValueError:
                emit({"type": "output", "level": "error", "text": f"aider-bridge: not a JSON line: {line[:200]}"})
                continue
            if not isinstance(message, dict):
                continue
            kind = message.get("type")
            if kind == "prompt":
                with self.turn_lock:
                    self.queued += 1
                    number = self.queued
                self.prompts.put((number, str(message.get("text", ""))))
            elif kind == "interrupt":
                self.interrupt()
            elif kind == "response":
                with self.responses_lock:
                    self.responses[message.get("id")] = message
        # 標準入力が閉じた (タブを閉じた、回線が切れた)。応答の途中なら止めてから終わる
        self.interrupt()
        self.prompts.put(None)

    def interrupt(self):
        with self.turn_lock:
            self.cancel_upto = self.queued
            if not self.busy or self.interrupt_sent:
                return
            self.interrupt_sent = True
            # 端末の ^C と同じく、本体のスレッドで KeyboardInterrupt を起こす (通信の待ちの途中でも割り込める)
            os.kill(os.getpid(), signal.SIGINT)

    # ターンを始める。始める前に中止されていれば False
    def begin_turn(self, number):
        global _deferred_interrupt
        with self.turn_lock:
            _deferred_interrupt = False
            self.interrupt_sent = False
            if number <= self.cancel_upto:
                return False
            self.busy = True
            return True

    # 利用者に尋ねて、返事を待つ。中止されたら KeyboardInterrupt がそのまま上がる
    def ask(self, request):
        request_id = self.next_request_id
        self.next_request_id += 1
        emit({"type": "request", "id": request_id, **request})
        try:
            while True:
                with self.responses_lock:
                    response = self.responses.pop(request_id, None)
                if response is not None:
                    return response
                if self.closed():
                    emit({"type": "request_cancelled", "id": request_id})
                    raise EOFError()
                time.sleep(0.1)
        except KeyboardInterrupt:
            emit({"type": "request_cancelled", "id": request_id})
            raise

    def closed(self):
        return not _reader.is_alive()

    def next_prompt(self):
        while True:
            try:
                return self.prompts.get(timeout=0.5)
            except queue.Empty:
                continue
            except KeyboardInterrupt:
                # ターンの外に遅れて届いた中止
                continue

    # 答え 1 つ (send_message 1 回) ごとに番号を振る。出力の上限に達した答えの続き (aider は同じ send_message の中で
    # ストリーミングをやり直す) は、同じ番号の項目に足す
    def message_begin(self):
        self.message_serial += 1

    def message_end(self):
        emit({"type": "message_end", "message": self.message_serial})

    # ストリーミング。aider の partial_response_content (ストリーミングのたびに空から始まる) の増えた分を送る
    def stream_begin(self):
        self.streaming = True
        self.stream_seen = 0
        self.stream_in_thinking = False

    def stream_update(self, coder):
        content = coder.partial_response_content or ""
        if len(content) < self.stream_seen:
            self.stream_seen = 0
        delta = content[self.stream_seen :]
        self.stream_seen = len(content)
        if not delta:
            return
        open_tag = f"<{REASONING_TAG}>"
        close_tags = [f"</{REASONING_TAG}>", f"</{getattr(coder, 'reasoning_tag_name', REASONING_TAG)}>"]
        # aider はタグを 1 つの差分の中にまとめて足すので、差分の境目で切れることは無い
        while delta:
            if self.stream_in_thinking:
                ends = [(delta.find(tag), tag) for tag in close_tags if tag in delta]
                if not ends:
                    self.send_delta("thinking_delta", delta)
                    return
                index, tag = min(ends)
                self.send_delta("thinking_delta", delta[:index])
                delta = delta[index + len(tag) :]
                self.stream_in_thinking = False
            else:
                index = delta.find(open_tag)
                if index < 0:
                    self.send_delta("text_delta", delta)
                    return
                self.send_delta("text_delta", delta[:index])
                delta = delta[index + len(open_tag) :]
                self.stream_in_thinking = True

    def send_delta(self, kind, text):
        if text:
            emit({"type": kind, "message": self.message_serial, "text": text})

    def stream_end(self):
        self.streaming = False

    def state(self, coder):
        def relative(names):
            try:
                return sorted(coder.get_rel_fname(name) for name in names)
            except Exception:
                return []

        weak = getattr(coder.main_model, "weak_model", None)
        return {
            "model": getattr(coder.main_model, "name", ""),
            "weakModel": getattr(weak, "name", "") if weak is not None else "",
            "editFormat": getattr(coder, "edit_format", ""),
            "root": getattr(coder, "root", ""),
            "files": relative(getattr(coder, "abs_fnames", [])),
            "readOnlyFiles": relative(getattr(coder, "abs_read_only_fnames", [])),
        }

    def commands(self, coder):
        result = []
        try:
            names = coder.commands.get_commands()
        except Exception:
            return result
        for name in sorted(names):
            method = getattr(coder.commands, "cmd_" + name[1:].replace("-", "_"), None)
            doc = (getattr(method, "__doc__", None) or "").strip().splitlines()
            result.append({"name": name[1:], "description": doc[0] if doc else ""})
        return result


bridge = Bridge()
_reader = threading.Thread(target=bridge.read_input, daemon=True)


# 中止は、ターンの実行中 (busy) にだけ KeyboardInterrupt にする。ターンが終わった直後に届いた SIGINT で
# 中継のループの外へ例外が抜けると、aider ごと終わってしまう。起動元のシェルが SIGINT を無視していても、ここで受ける
def _on_sigint(signum, frame):
    global _deferred_interrupt
    if not bridge.busy:
        return
    if _emitting:
        _deferred_interrupt = True
        return
    raise KeyboardInterrupt()


signal.signal(signal.SIGINT, _on_sigint)


# aider が print / rich で標準出力に書いたもの。行ごとに送る (/run の出力は 1 文字ずつ flush される)。
# ストリーミング中の書き込みは text_delta で送り済みなので捨てる
class StdoutCapture:
    encoding = "utf-8"
    errors = "replace"

    def __init__(self):
        self.pending = ""

    def write(self, text):
        if bridge.streaming or not text:
            return len(text or "")
        self.pending += str(text)
        while "\n" in self.pending:
            line, self.pending = self.pending.split("\n", 1)
            if line.strip():
                emit({"type": "output", "level": "info", "text": line})
        return len(text)

    def take(self):
        rest, self.pending = self.pending, ""
        return rest if rest.strip() else ""

    def flush(self):
        pass

    def isatty(self):
        return False

    def writable(self):
        return True

    def fileno(self):
        raise OSError("aider-bridge: stdout is a JSON channel")


_capture = StdoutCapture()
sys.stdout = _capture

try:
    import aider
    import aider.main
    from aider.coders.base_coder import Coder
    from aider.io import InputOutput
    from aider.reasoning_tags import REASONING_TAG
except Exception as error:  # noqa: BLE001
    emit({"type": "fatal", "message": f"aider-bridge: cannot load aider in {sys.executable}: {error}"})
    sys.exit(1)


class BridgeIO(InputOutput):
    def __init__(self, *args, **kwargs):
        kwargs["fancy_input"] = False
        if args:
            args = (False,) + tuple(args[1:])
        else:
            kwargs["pretty"] = False
        super().__init__(*args, **kwargs)
        self.pretty = False

    def _emit_tool(self, level, message, strip=True):
        if not str(message).strip():
            return
        # aider と同じく、会話の記録 (.aider.chat.history.md) にも残す
        text = str(message)
        for line in text.splitlines():
            self.append_chat_history(line.strip() if strip else line, linebreak=True, blockquote=True)
        if not bridge.silent:
            emit({"type": "output", "level": level, "text": text.strip("\n") if strip else text})

    def tool_error(self, message="", strip=True):
        self.num_error_outputs += 1
        self._emit_tool("error", message, strip)

    def tool_warning(self, message="", strip=True):
        self._emit_tool("warning", message, strip)

    def tool_output(self, *messages, log_only=False, bold=False):
        text = " ".join(str(m) for m in messages)
        if log_only:
            if text.strip():
                self.append_chat_history(text.strip(), linebreak=True, blockquote=True)
            return
        self._emit_tool("info", text)

    def assistant_output(self, message, pretty=None):
        # ストリーミングしない時 (--no-stream) の答え
        if not message:
            self.tool_warning("Empty response received from LLM. Check your provider account?")
            return
        emit({"type": "assistant", "text": str(message)})

    def offer_url(self, url, prompt="Open URL for more info?", allow_never=True):
        # 接続先でブラウザを開いても利用者には見えないので、URL を知らせるだけにする
        self.tool_output(f"{url}")
        return False

    def confirm_ask(self, question, default="y", subject=None, explicit_yes_required=False, group=None, allow_never=False):
        self.num_user_asks += 1
        question_id = (question, subject)
        if question_id in self.never_prompts:
            return False
        if group and not group.show_group:
            group = None
        if group:
            allow_never = True

        if self.yes is True:
            res = "n" if explicit_yes_required else "y"
            self.tool_output(f"{question} {subject or ''} -> {'no' if res == 'n' else 'yes'}".replace("  ", " "))
        elif self.yes is False:
            res = "n"
        elif group and group.preference:
            res = group.preference
        else:
            options = ["yes", "no"]
            if group:
                if not explicit_yes_required:
                    options.append("all")
                options.append("skip")
            if allow_never:
                options.append("dont")
            response = bridge.ask(
                {
                    "kind": "confirm",
                    "question": str(question),
                    "subject": str(subject) if subject else "",
                    "options": options,
                    "default": "yes" if str(default).lower().startswith("y") else "no",
                    "explicitYesRequired": bool(explicit_yes_required),
                }
            )
            answer = str(response.get("answer") or "")
            res = answer if answer in options else ("yes" if str(default).lower().startswith("y") else "no")
            if res == "dont":
                res = "d"

        res = res.lower()[0]
        if res == "d" and allow_never:
            self.never_prompts.add(question_id)
            self.append_chat_history(f"{question.strip()} {res}", linebreak=True, blockquote=True)
            return False
        is_yes = res == "y" if explicit_yes_required else res in ("y", "a")
        if group:
            if res == "a" and not explicit_yes_required:
                group.preference = "all"
            elif res == "s":
                group.preference = "skip"
        self.append_chat_history(f"{question.strip()} {res}", linebreak=True, blockquote=True)
        return is_yes

    def prompt_ask(self, question, default="", subject=None):
        self.num_user_asks += 1
        if self.yes is True:
            res = "yes"
        elif self.yes is False:
            res = "no"
        else:
            response = bridge.ask({"kind": "prompt", "question": str(question), "subject": str(subject) if subject else "", "default": str(default or "")})
            text = response.get("text")
            res = str(text) if isinstance(text, str) else str(default or "")
        self.append_chat_history(f"{question.strip()} {res.strip()}", linebreak=True, blockquote=True)
        return res

    def get_input(self, *args, **kwargs):
        # 入力は標準入力の prompt で受ける (Coder.run を差し替えているので、ここには来ない)
        raise EOFError()

    def ring_bell(self):
        pass


_original_run = Coder.run
_original_stream = Coder.show_send_output_stream
_original_send_message = Coder.send_message
_original_usage = Coder.show_usage_report
_original_cost = Coder.calculate_and_show_tokens_and_cost
_original_commit_outcome = Coder.show_auto_commit_outcome


def _bridge_run(self, with_message=None, preproc=True):
    # コマンド (/ask など) や architect が中で使う 1 回きりの実行は、元の実装のまま
    if with_message is not None:
        return _original_run(self, with_message, preproc)
    # main の対話のループの代わり。SwitchCoder は main が受けて、新しい Coder でここへ戻ってくる
    if not bridge.ready_sent:
        bridge.ready_sent = True
        emit({"type": "ready", "version": getattr(aider, "__version__", ""), "commands": bridge.commands(self), **bridge.state(self)})
    else:
        emit({"type": "state", **bridge.state(self)})
    while True:
        prompt = bridge.next_prompt()
        if prompt is None:
            return
        number, text = prompt
        bridge.turn_cost = 0.0
        bridge.turn_sent = 0
        bridge.turn_received = 0
        interrupted = False
        switching = None
        # 外側の try は、busy の間に起きた KeyboardInterrupt を全て受ける (内側の finally で busy を下ろす前に
        # 届いた場合も含む)。外側の except を実行する時には busy が下りているので、そこには割り込まれない
        try:
            try:
                if bridge.begin_turn(number):
                    self.io.user_input(text)
                    self.run_one(text, True)
                else:
                    interrupted = True
            finally:
                bridge.busy = False
        except KeyboardInterrupt:
            interrupted = True
        except EOFError:
            interrupted = True
        except Exception as error:  # noqa: BLE001
            if type(error).__name__ == "SwitchCoder":
                switching = error
            else:
                emit({"type": "output", "level": "error", "text": f"{type(error).__name__}: {error}"})
        bridge.busy = False
        bridge.streaming = False
        emit(
            {
                "type": "turn_end",
                "interrupted": interrupted or bridge.interrupt_sent,
                "cost": bridge.turn_cost,
                "totalCost": self.total_cost,
                "tokensSent": bridge.turn_sent,
                "tokensReceived": bridge.turn_received,
                **({} if switching else bridge.state(self)),
            }
        )
        if switching is not None:
            raise switching


def _bridge_send_message(self, *args, **kwargs):
    bridge.message_begin()
    try:
        yield from _original_send_message(self, *args, **kwargs)
    finally:
        bridge.message_end()


def _bridge_stream(self, completion):
    bridge.stream_begin()
    try:
        for chunk in _original_stream(self, completion):
            bridge.stream_update(self)
            yield chunk
    finally:
        bridge.stream_update(self)
        bridge.stream_end()


# ターンの費用とトークン。/ask の質問や architect は別の Coder で動くので、Coder の累計の差ではなく呼ばれるたびに足す
def _bridge_cost(self, *args, **kwargs):
    cost = self.total_cost
    sent = self.message_tokens_sent
    received = self.message_tokens_received
    try:
        return _original_cost(self, *args, **kwargs)
    finally:
        bridge.turn_cost += max(0.0, self.total_cost - cost)
        bridge.turn_sent += max(0, self.message_tokens_sent - sent)
        bridge.turn_received += max(0, self.message_tokens_received - received)


def _bridge_usage(self):
    bridge.silent = True
    try:
        return _original_usage(self)
    finally:
        bridge.silent = False


def _bridge_commit_outcome(self, res):
    _original_commit_outcome(self, res)
    try:
        commit_hash, commit_message = res
    except (TypeError, ValueError):
        return
    diff = ""
    try:
        diff = self.repo.repo.git.show(commit_hash, "--format=", "--patch", "--no-color")
    except Exception:  # noqa: BLE001
        pass
    limit = 200_000
    if len(diff) > limit:
        diff = diff[:limit] + "\n... (truncated)"
    emit({"type": "commit", "hash": str(commit_hash), "message": str(commit_message), "diff": diff})


Coder.run = _bridge_run
Coder.show_send_output_stream = _bridge_stream
Coder.send_message = _bridge_send_message
Coder.show_usage_report = _bridge_usage
Coder.calculate_and_show_tokens_and_cost = _bridge_cost
Coder.show_auto_commit_outcome = _bridge_commit_outcome
# 2 秒以内に 2 回止めると aider は sys.exit する (端末の ^C ^C)。Stop を続けて押してもプロセスを残す
Coder.keyboard_interrupt = lambda self: None
aider.main.InputOutput = BridgeIO
# aider の例外の報告は、GitHub の issue を開くかを input() で尋ねる。標準のトレースバック (標準エラー) に任せる
aider.main.report_uncaught_exceptions = lambda: None

_reader.start()
try:
    code = aider.main.main(sys.argv[1:])
except KeyboardInterrupt:
    code = 130
emit({"type": "exit", "code": code if isinstance(code, int) else 0})
sys.exit(code if isinstance(code, int) else 0)
