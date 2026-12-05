# aider.main の偽物。本物と同じく、モジュールの InputOutput で io を作り、SwitchCoder なら Coder を作り直して run() を呼び直す
from aider.coders.base_coder import Coder
from aider.commands import SwitchCoder
from aider.io import InputOutput


def report_uncaught_exceptions():
    raise AssertionError("the bridge must disable report_uncaught_exceptions")


def main(argv=None):
    report_uncaught_exceptions()
    io = InputOutput(True, True if "--yes-always" in (argv or []) else None)
    coder = Coder(io)
    io.tool_output("Fake aider started")
    while True:
        try:
            coder.run()
            return 0
        except SwitchCoder as switch:
            coder = Coder(io, **switch.kwargs)
