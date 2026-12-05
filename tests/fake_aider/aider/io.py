# aider.io.InputOutput の、中継が使う部分だけ
class InputOutput:
    def __init__(self, pretty=True, yes=None, *args, **kwargs):
        self.pretty = pretty
        self.yes = yes
        self.never_prompts = set()
        self.num_user_asks = 0
        self.num_error_outputs = 0

    def append_chat_history(self, *args, **kwargs):
        pass

    def user_input(self, text, log_only=True):
        pass

    def tool_output(self, *messages, log_only=False, bold=False):
        print(" ".join(messages))
