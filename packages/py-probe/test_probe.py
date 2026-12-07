import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import xunji_py_probe as probe


ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))


def find_code(code, name):
    for item in code.co_consts:
        if hasattr(item, "co_name") and item.co_name == name:
            return item
    raise AssertionError(f"{name} not found in {code.co_name}")


class ScopeTest(unittest.TestCase):
    def setUp(self):
        probe._roots = [os.path.normcase(ROOT)]
        probe._scope_cache.clear()

    def test_project_file_in_scope(self):
        path = os.path.join(ROOT, "collector-py", "core", "scheduler.py")
        self.assertTrue(probe._in_scope(path))

    def test_venv_excluded(self):
        path = os.path.join(ROOT, "collector-py", ".venv", "Lib", "site-packages", "loguru", "_logger.py")
        self.assertFalse(probe._in_scope(path))

    def test_virtual_filename_excluded(self):
        self.assertFalse(probe._in_scope("<string>"))


class SymbolTest(unittest.TestCase):
    def setUp(self):
        probe._roots = [os.path.normcase(ROOT)]
        probe._module_cache.clear()

    def test_top_level_function(self):
        path = os.path.join(ROOT, "collector-py", "core", "scheduler.py")
        code = compile("def run_once():\n    pass\n", path, "exec")
        self.assertEqual(
            probe._symbol_of(find_code(code, "run_once")),
            "collector-py.core.scheduler#run_once",
        )

    def test_class_method(self):
        path = os.path.join(ROOT, "collector-py", "core", "scheduler.py")
        code = compile(
            "class CollectorScheduler:\n    def run_once(self):\n        pass\n",
            path,
            "exec",
        )
        self.assertEqual(
            probe._symbol_of(find_code(find_code(code, "CollectorScheduler"), "run_once")),
            "collector-py.core.scheduler.CollectorScheduler#run_once",
        )

    def test_nested_function(self):
        path = os.path.join(ROOT, "collector-py", "core", "scheduler.py")
        code = compile("def outer():\n    def inner():\n        pass\n", path, "exec")
        self.assertEqual(
            probe._symbol_of(find_code(find_code(code, "outer"), "inner")),
            "collector-py.core.scheduler.outer#inner",
        )


if __name__ == "__main__":
    unittest.main()
