class SwitchCoder(Exception):
    def __init__(self, **kwargs):
        self.kwargs = kwargs


class Commands:
    def get_commands(self):
        return ["/add", "/chat-mode"]

    def cmd_add(self, args):
        "Add files to the chat"

    def cmd_chat_mode(self, args):
        "Switch to a new chat mode"
