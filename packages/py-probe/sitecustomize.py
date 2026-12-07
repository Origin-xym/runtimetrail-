"""循迹 Python 探针的冷启动入口。

把本目录放进 ``PYTHONPATH``，Python 启动时会自动 import 这里。
不显式设置 ``XUNJI_PY_ENABLE=1`` 时不做任何事，避免误注入到无关进程。
"""

import os

if os.getenv("XUNJI_PY_ENABLE", "0").strip().lower() not in ("", "0", "false", "no", "off"):
    try:
        import xunji_py_probe

        xunji_py_probe.install()
    except Exception as exc:  # 探针永远不能影响业务启动
        import sys

        print(f"[xunji-py] 注入失败：{exc}", file=sys.stderr)
