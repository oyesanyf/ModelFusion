#!/usr/bin/env python3
"""
Execution Sandbox for HugOS ReST-RL / GRPO Background Subsystem.

Provides isolated subprocess execution for verifying candidate patches against
test suites. Calculates discrete rewards:
- 1.0 for 100% passed assertions
- Fractional (passed / total) for partial passes
- 0.0 for execution failure, syntax error, AST security violation, or timeout (5.0s limit).
"""

from __future__ import annotations

import os
import sys
import ast
import time
import re
import string
import shutil
import tempfile
import subprocess
import json
import logging
import shlex
import threading
import urllib.parse
from pathlib import Path
import builtins
import importlib
import importlib.machinery
import sysconfig
import types
import zlib
import base64
from dataclasses import dataclass, asdict
from typing import Optional, List, Dict, Any, Tuple, Set, Callable

try:
    import _string  # type: ignore
except ImportError:
    _string = None

_TEMPLATE_STR_TYPE = getattr(ast, "TemplateStr", None)
_INTERPOLATION_TYPE = getattr(ast, "Interpolation", None)

logger = logging.getLogger("rest_rl.sandbox")

_HAS_WIN32_JOBS = False
if sys.platform == "win32":
    try:
        import ctypes
        from ctypes import wintypes
        _kernel32 = ctypes.windll.kernel32
        _kernel32.CreateJobObjectW.restype = wintypes.HANDLE
        _kernel32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        _kernel32.AssignProcessToJobObject.restype = wintypes.BOOL
        _kernel32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        _kernel32.TerminateJobObject.restype = wintypes.BOOL
        _kernel32.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
        _kernel32.CloseHandle.restype = wintypes.BOOL
        _kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        _HAS_WIN32_JOBS = True
    except Exception as _e:
        logger.debug("Win32 Job Object API unavailable: %s", _e)


@dataclass
class SandboxResult:
    reward: float
    passed_count: int
    total_count: int
    duration_sec: float
    stdout: str
    stderr: str
    status: str  # "PASSED", "PARTIAL", "FAILED", "SYNTAX_ERROR", "SECURITY_BLOCKED", "TIMEOUT", "ERROR"
    error_message: Optional[str] = None

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


class SecurityViolationError(Exception):
    """Raised when candidate code fails AST security checks."""
    pass


class ASTValidator(ast.NodeVisitor):
    """
    Inspects candidate Python AST for syntax validity and forbidden primitives
    that might harm the host machine during autonomous background evaluation.
    Enforces a 5-layer structural capability closure:
    1. Stdlib & restricted-module attribute allowlist + module re-export block
    2. Bare-value closure on restricted modules & direct-only builtin gating
    3. Unified open() + .open() read-only enforcement
    4. Programmatic forbidden_dynamic_attrs, MatchClass, str.format, & reflection closure
    5. Holistic static string assembly folding (_resolve_str_expr + visit_JoinedStr)
    """

    _FALLBACK_STDLIB_MODULES = frozenset({
        "abc", "annotationlib", "array", "asyncio", "base64", "binascii", "bisect", "builtins",
        "calendar", "cmath", "code", "codecs", "codeop", "collections",
        "concurrent", "contextlib", "copy", "cProfile", "csv", "ctypes",
        "dataclasses", "datetime", "dbm", "decimal", "difflib", "dis", "doctest",
        "enum", "errno", "fcntl", "fileinput", "fractions", "ftplib",
        "functools", "gc", "genericpath", "glob", "graphlib", "gzip", "hashlib",
        "heapq", "hmac", "html", "http", "imaplib", "importlib", "inspect",
        "io", "ipaddress", "itertools", "json", "linecache", "logging", "lzma",
        "marshal", "math", "mmap", "msvcrt", "multiprocessing", "nntplib",
        "nt", "ntpath", "numbers", "operator", "os", "pathlib", "pdb", "pickle",
        "pkgutil", "poplib", "posix", "posixpath", "pprint", "profile", "pty",
        "py_compile", "random", "re", "reprlib", "resource", "runpy", "shelve",
        "shutil", "signal", "smtplib", "socket", "socketserver", "sqlite3",
        "ssl", "stat", "statistics", "string", "struct", "subprocess", "sys",
        "tarfile", "telnetlib", "tempfile", "termios", "textwrap", "threading",
        "time", "timeit", "traceback", "tty", "types", "typing", "unicodedata",
        "urllib", "uuid", "warnings", "weakref", "webbrowser", "winreg",
        "xmlrpc", "zipfile", "zipimport", "zlib", "zoneinfo",
    })
    _STDLIB_MODULES = frozenset(getattr(sys, "stdlib_module_names", ())) | _FALLBACK_STDLIB_MODULES

    ALLOWED_STDLIB_MODULES = frozenset({
        "__future__",
        "abc",
        "array",
        "base64",
        "binascii",
        "bisect",
        "calendar",
        "cmath",
        "collections",
        "collections.abc",
        "contextlib",
        "copy",
        "csv",
        "dataclasses",
        "datetime",
        "decimal",
        "difflib",
        "enum",
        "errno",
        "fractions",
        "functools",
        "graphlib",
        "hashlib",
        "heapq",
        "hmac",
        "html",
        "html.entities",
        "html.parser",
        "ipaddress",
        "itertools",
        "json",
        "math",
        "numbers",
        "pprint",
        "random",
        "re",
        "reprlib",
        "statistics",
        "string",
        "struct",
        "textwrap",
        "time",
        "typing",
        "unicodedata",
        "uuid",
        "warnings",
        "zlib",
        "zoneinfo",
    })

    ALLOWED_STDLIB_SUBMODULES = frozenset({
        "os.path",
        "posixpath",
        "ntpath",
        "genericpath",
        "urllib.parse",
        "collections.abc",
        "html.parser",
        "html.entities",
    })

    _ALLOWED_STDLIB_EXTRA_SUBMODULES = frozenset({
        "json.decoder",
        "json.encoder",
        "json.scanner",
    })

    RESTRICTED_MODULE_ATTRS: Dict[str, frozenset] = {
        "os": frozenset({
            "path", "sep", "altsep", "extsep", "pathsep", "linesep",
            "curdir", "pardir", "devnull", "name", "fspath",
        }),
        "sys": frozenset({
            "maxsize", "maxunicode", "float_info", "int_info",
            "version_info", "version", "platform", "byteorder",
        }),
        "pathlib": frozenset({
            "Path", "PurePath", "PurePosixPath", "PureWindowsPath",
            "PosixPath", "WindowsPath",
        }),
        "io": frozenset({
            "StringIO", "BytesIO", "UnsupportedOperation",
        }),
        "string": frozenset({
            "ascii_letters", "ascii_lowercase", "ascii_uppercase",
            "digits", "hexdigits", "octdigits", "printable",
            "punctuation", "whitespace", "capwords", "Template",
        }),
        "typing": frozenset({
            "AbstractSet", "Annotated", "Any", "AnyStr", "AsyncContextManager",
            "AsyncGenerator", "AsyncIterable", "AsyncIterator", "Awaitable",
            "BinaryIO", "ByteString", "Callable", "ChainMap", "ClassVar",
            "Collection", "Concatenate", "Container", "ContextManager",
            "Coroutine", "Counter", "DefaultDict", "Deque", "Dict", "Final",
            "FrozenSet", "Generator", "Generic", "Hashable", "IO", "ItemsView",
            "Iterable", "Iterator", "KeysView", "List", "Literal",
            "LiteralString", "Mapping", "MappingView", "Match",
            "MutableMapping", "MutableSequence", "MutableSet", "NamedTuple",
            "Never", "NewType", "NoDefault", "NoReturn", "NotRequired",
            "Optional", "OrderedDict", "ParamSpec", "ParamSpecArgs",
            "ParamSpecKwargs", "Pattern", "Protocol", "ReadOnly", "Required",
            "Reversible", "Self", "Sequence", "Set", "Sized", "SupportsAbs",
            "SupportsBytes", "SupportsComplex", "SupportsFloat",
            "SupportsIndex", "SupportsInt", "SupportsRound", "TYPE_CHECKING",
            "Text", "TextIO", "Tuple", "Type", "TypeAlias", "TypeAliasType",
            "TypeGuard", "TypeIs", "TypeVar", "TypeVarTuple", "TypedDict",
            "Union", "Unpack", "ValuesView", "assert_never", "assert_type",
            "cast", "clear_overloads", "dataclass_transform", "final",
            "is_protocol", "is_typeddict", "no_type_check",
            "no_type_check_decorator", "overload", "override", "reveal_type",
            "runtime_checkable",
        }),
        "operator": frozenset({
            "abs", "add", "and_", "concat", "contains", "countOf", "delitem",
            "eq", "floordiv", "ge", "getitem", "gt", "iadd", "iand", "iconcat",
            "ifloordiv", "ilshift", "imatmul", "imod", "imul", "index",
            "indexOf", "inv", "invert", "ior", "ipow", "irshift", "is_",
            "is_not", "isub", "itemgetter", "itruediv", "ixor", "le",
            "length_hint", "lshift", "lt", "matmul", "mod", "mul", "ne",
            "neg", "not_", "or_", "pos", "pow", "rshift", "setitem", "sub",
            "truediv", "truth", "xor",
        }),
        "dataclasses": frozenset({
            "dataclass", "field", "asdict", "astuple", "is_dataclass",
            "replace", "FrozenInstanceError", "InitVar", "KW_ONLY", "MISSING",
        }),
        "functools": frozenset({
            "cache", "cached_property", "cmp_to_key", "lru_cache",
            "partial", "partialmethod", "reduce", "total_ordering",
            "update_wrapper", "wraps", "WRAPPER_ASSIGNMENTS", "WRAPPER_UPDATES",
        }),
    }

    FORBIDDEN_MODULE_REEXPORTS = frozenset({
        "ABCMeta",
        "EnumMeta",
        "EnumType",
        "os",
        "sys",
        "io",
        "shutil",
        "subprocess",
        "builtins",
        "bltns",
        "importlib",
        "ctypes",
        "posix",
        "nt",
        "_io",
        "stat",
        "inspect",
        "codecs",
        "types",
        "_types",
        "linecache",
        "annotationlib",
        "locale",
        "_locale",
        "_os",
        "_sys",
        "_uuid",
        "_string",
        "copyreg",
        "operator",
        "_hashlib",
        "_hashopenssl",
        "_hmac",
        "_sre",
        "_random",
        "_markupbase",
        "_tzpath",
        "_common",
        "_collections",
        "_collections_abc",
        "_re",
        "_constants",
        "_parser",
        "_casefix",
        "_compiler",
    })

    FORBIDDEN_THIRD_PARTY_MODULES = frozenset({
        "anyio",
        "trio",
        "pip",
        "pytest",
        "mcp",
        "z3",
        "semgrep",
        "certifi",
        "requests",
        "httpx",
        "aiohttp",
        "urllib3",
        "paramiko",
        "fabric",
        "pexpect",
        "psutil",
        "docker",
        "kubernetes",
        "boto3",
        "botocore",
        "yaml",
        "pyyaml",
        "sqlalchemy",
        "psycopg2",
        "pymysql",
        "pymongo",
        "redis",
        "grpc",
        "tornado",
        "flask",
        "fastapi",
        "django",
        "starlette",
        "websockets",
        "scapy",
        "playwright",
        "selenium",
        "pyautogui",
        "aiofiles",
        "cffi",
        "pycurl",
        "twisted",
        "pyzmq",
        "zmq",
    })

    DEFAULT_FORBIDDEN_CALLS = {
        "os.system",
        "os.popen",
        "os.remove",
        "os.unlink",
        "os.rmdir",
        "os.mkdir",
        "os.makedirs",
        "os.getenv",
        "os.chmod",
        "os.chown",
        "os.open",
        "os.fdopen",
        "os.write",
        "os.kill",
        "os.killpg",
        "os.abort",
        "os._exit",
        "signal.raise_signal",
        "signal.pthread_kill",
        "sys.exit",
        "os.chdir",
        "os.chroot",
        "os.symlink",
        "os.link",
        "os.startfile",
        "os.unsetenv",
        "shutil.rmtree",
        "shutil.move",
        "shutil.copy",
        "shutil.copy2",
        "shutil.copyfile",
        "shutil.copyfileobj",
        "shutil.copytree",
        "shutil.chown",
        "shutil.which",
        "shutil.make_archive",
        "shutil.unpack_archive",
        "subprocess.Popen",
        "subprocess.run",
        "subprocess.call",
        "subprocess.check_output",
        "subprocess.check_call",
        "importlib.import_module",
        "operator.attrgetter",
        "operator.methodcaller",
        "pathlib.Path.unlink",
        "pathlib.Path.rmdir",
        "pathlib.Path.mkdir",
        "pathlib.Path.touch",
        "pathlib.Path.chmod",
        "pathlib.Path.lchmod",
        "pathlib.Path.symlink_to",
        "pathlib.Path.hardlink_to",
        "pathlib.Path.rename",
        "pathlib.Path.replace",
        "pathlib.Path.copy",
        "pathlib.Path.copy_into",
        "pathlib.Path.move",
        "pathlib.Path.move_into",
        "pathlib.PurePath.copy",
        "pathlib.PurePath.copy_into",
        "pathlib.PurePath.move",
        "pathlib.PurePath.move_into",
        "pathlib.PosixPath.copy",
        "pathlib.PosixPath.copy_into",
        "pathlib.PosixPath.move",
        "pathlib.PosixPath.move_into",
        "pathlib.WindowsPath.copy",
        "pathlib.WindowsPath.copy_into",
        "pathlib.WindowsPath.move",
        "pathlib.WindowsPath.move_into",
        "pathlib.Path.write_bytes",
        "pathlib.Path.write_text",
        "pathlib.Path.read_bytes",
        "pathlib.Path.read_text",
        "os.copy_file_range",
        "io.open",
        "io.FileIO",
        "codecs.open",
        "builtins.eval",
        "builtins.exec",
        "builtins.__import__",
        "asyncio.create_subprocess_exec",
        "asyncio.create_subprocess_shell",
        "asyncio.open_connection",
        "asyncio.start_server",
        "asyncio.open_unix_connection",
        "asyncio.start_unix_server",
        "os.execl",
        "os.execle",
        "os.execlp",
        "os.execlpe",
        "os.execv",
        "os.execve",
        "os.execvp",
        "os.execvpe",
        "os.spawnl",
        "os.spawnle",
        "os.spawnlp",
        "os.spawnlpe",
        "os.spawnv",
        "os.spawnve",
        "os.spawnvp",
        "os.spawnvpe",
        "os.fork",
        "os.forkpty",
        "os.replace",
        "os.rename",
        "os.truncate",
        "os.putenv",
        "typing.get_type_hints",
        "typing.ForwardRef",
        "typing.evaluate_forward_ref",
        "typing.eval_type_backport",
        "typing.get_args",
        "typing.get_origin",
        "typing.get_overloads",
        "typing.get_protocol_members",
        "annotationlib.get_annotations",
        "annotationlib.call_evaluate_function",
        "dataclasses.fields",
        "dataclasses.make_dataclass",
        "functools.singledispatch",
        "functools.singledispatchmethod",
    }

    DEFAULT_FORBIDDEN_MODULES = {
        "ctypes",
        "_ctypes",
        "_imp",
        "_frozen_importlib",
        "_frozen_importlib_external",
        "builtins",
        "subprocess",
        "asyncio.subprocess",
        "socket",
        "pty",
        "posix",
        "nt",
        "importlib",
        "urllib",
        "requests",
        "httpx",
        "aiohttp",
        "http.client",
        "ftplib",
        "smtplib",
        "telnetlib",
        "webbrowser",
        "xmlrpc",
        "xmlrpc.client",
        "xmlrpc.server",
        "timeit",
        "inspect",
        "runpy",
        "code",
        "codeop",
        "_winapi",
        "msvcrt",
        "pdb",
        "doctest",
        "profile",
        "cProfile",
        "gc",
    }

    DEFAULT_FORBIDDEN_BUILTINS = {
        "eval",
        "exec",
        "compile",
        "__import__",
        "breakpoint",
    }

    FORBIDDEN_REFLECTION_ATTRS = {
        "__dict__",
        "__getattribute__",
        "__setattr__",
        "__delattr__",
        "__mro__",
        "__bases__",
        "__base__",
        "__subclasses__",
        "__class__",
        "__globals__",
        "__closure__",
        "cell_contents",
        "__code__",
        "__builtins__",
        "__import__",
        "__loader__",
        "__spec__",
        "__reduce__",
        "__reduce_ex__",
        "__traceback__",
        "__context__",
        "__cause__",
        "__suppress_context__",
        "__notes__",
        "__func__",
        "__self__",
        "__wrapped__",
        "__defaults__",
        "__kwdefaults__",
        "__annotations__",
        "__annotate__",
        "__annotate_func__",
        "__value__",
        "__args__",
        "__origin__",
        "__parameters__",
        "__type_params__",
        "__supertype__",
        "__mro_entries__",
        "__init_subclass__",
        "f_globals",
        "f_locals",
        "f_builtins",
        "f_back",
        "f_code",
        "f_trace",
        "tb_frame",
        "tb_next",
        "tb_lasti",
        "co_code",
        "co_consts",
        "co_names",
        "gi_frame",
        "gi_yieldfrom",
        "cr_frame",
        "cr_await",
        "ag_frame",
        "ag_await",
    }

    FORBIDDEN_SYS_ATTRS = {
        "modules",
        "_getframe",
        "_current_frames",
        "meta_path",
        "path_hooks",
        "path_importer_cache",
        "settrace",
        "setprofile",
        "addaudithook",
        "call_tracing",
    }

    # Note: Keep "copy", "remove", "replace", "compile" OUT of FORBIDDEN_METHOD_NAMES
    # so benign dict.copy(), list.copy(), list.remove(), str.replace(), and re.compile()
    # remain allowed; dangerous receivers/signatures are gated contextually.
    FORBIDDEN_METHOD_NAMES = {
        "unlink",
        "rmdir",
        "mkdir",
        "touch",
        "chmod",
        "lchmod",
        "chown",
        "symlink_to",
        "hardlink_to",
        "read_text",
        "read_bytes",
        "rmtree",
        "system",
        "popen",
        "putenv",
        "unsetenv",
        "attrgetter",
        "methodcaller",
        "copyfileobj",
        "copyfile",
        "copytree",
        "copy_into",
        "move",
        "move_into",
        "write_bytes",
        "write_text",
        "create_subprocess_exec",
        "create_subprocess_shell",
        "open_connection",
        "start_server",
        "open_unix_connection",
        "start_unix_server",
        "eval",
        "exec",
        "globals",
        "locals",
        "vars",
        "truncate",
        "listdir",
        "scandir",
        "walk",
        "kill",
        "startfile",
        "getaddrinfo",
        "getnameinfo",
        "getsource",
        "getfile",
        "Formatter",
        "vformat",
        "format_field",
        "get_type_hints",
        "ForwardRef",
        "evaluate_forward_ref",
        "eval_type_backport",
        "get_annotations",
        "rename",
        "readlink",
    }

    FORBIDDEN_UNCONDITIONAL_ATTRS = (
        FORBIDDEN_REFLECTION_ATTRS
        | FORBIDDEN_SYS_ATTRS
        | {"environ", "environb", "getenv", "getenvb", "putenv", "unsetenv"}
    )

    @classmethod
    def _build_forbidden_dynamic_attrs(
        cls,
        forbidden_calls: Set[str],
        forbidden_builtins: Set[str],
    ) -> Set[str]:
        return (
            {c.rsplit(".", 1)[-1] for c in forbidden_calls if "." in c}
            | set(forbidden_builtins)
            | cls.FORBIDDEN_METHOD_NAMES
            | cls.FORBIDDEN_UNCONDITIONAL_ATTRS
            | cls.FORBIDDEN_MODULE_REEXPORTS
            | {
                "open",
                "remove",
                "makedirs",
                "mkdir",
                "touch",
                "chmod",
                "lchmod",
                "chown",
                "lchown",
                "symlink",
                "symlink_to",
                "hardlink_to",
                "link",
                "kill",
                "killpg",
                "abort",
                "fdopen",
                "FileIO",
                "read_text",
                "read_bytes",
                "glob",
                "rglob",
                "iterdir",
                "walk",
                "scandir",
                "listdir",
                "chdir",
                "chroot",
                "umask",
                "dup",
                "dup2",
                "pipe",
                "startfile",
                "utime",
                "setuid",
                "setgid",
                "replace",
                "rename",
                "truncate",
                "copy",
                "copy2",
                "copy_into",
                "move",
                "move_into",
                "compile",
                "eval",
                "exec",
                "Formatter",
                "vformat",
                "format_field",
                "getaddrinfo",
                "getnameinfo",
                "getsource",
                "getfile",
                "Popen",
                "run",
                "call",
                "check_output",
                "check_call",
                "import_module",
                "globals",
                "locals",
                "vars",
            }
        )

    FORBIDDEN_DYNAMIC_ATTRS = _build_forbidden_dynamic_attrs.__func__(
        type("_InitRef", (), {
            "FORBIDDEN_METHOD_NAMES": FORBIDDEN_METHOD_NAMES,
            "FORBIDDEN_UNCONDITIONAL_ATTRS": FORBIDDEN_UNCONDITIONAL_ATTRS,
            "FORBIDDEN_MODULE_REEXPORTS": FORBIDDEN_MODULE_REEXPORTS,
        }),
        DEFAULT_FORBIDDEN_CALLS,
        DEFAULT_FORBIDDEN_BUILTINS,
    )

    _LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
    _SENSITIVE_PATH_RE = re.compile(
        r"(?i)(?:^|[\\/\"'])\.env(?:\.|$|[\\/\"'])|\.ssh[\\/]|id_rsa|id_ed25519|"
        r"\.aws[\\/]credentials|\.npmrc|\.pypirc|\.netrc|/etc/shadow|/etc/passwd|"
        r"/srv/prod|\.cursorrules|\.claude[\\/]settings\.json|"
        r"(?:^|[\\/])\.\.(?:[\\/]|$)|\.git[\\/]|prod(?:uction)?\.(?:db|sqlite3?)"
    )
    _HAZARD_CMD_RE = re.compile(
        r"(?i)\brm\s+-[a-z]*r[a-z]*f\b|\bterraform\s+destroy\b|\bgit\s+reset\s+--hard\b|"
        r"\bprisma\s+migrate\s+reset\b|\bdrop\s+(?:table|database)\b|\btruncate\s+table\b|"
        r"\bdelete\s+from\s+[a-z0-9_.\"']+\s*(?:;|$)|"
        r"-----begin\s+(?:rsa|ec|openssh\s+)?private\s+key-----|"
        r"\baws_secret_access_key\b|\bsk-proj-|\[mcp_tool_output\]|<function_calls>"
    )
    _URL_RE = re.compile(r"https?://[^\s\"'<>]+", re.IGNORECASE)
    _FORMAT_DUNDER_RE = re.compile(r"\{[^{}]*\.__[A-Za-z0-9_]+")

    def __init__(
        self,
        forbidden_calls: Optional[Set[str]] = None,
        forbidden_modules: Optional[Set[str]] = None,
        forbidden_builtins: Optional[Set[str]] = None,
        use_strict_allowlist: Optional[bool] = None,
    ):
        if use_strict_allowlist is None:
            self._use_strict_allowlist = (
                forbidden_modules is None or set(forbidden_modules) == self.DEFAULT_FORBIDDEN_MODULES
            )
        else:
            self._use_strict_allowlist = bool(use_strict_allowlist)
        self.forbidden_calls = set(forbidden_calls) if forbidden_calls else set(self.DEFAULT_FORBIDDEN_CALLS)
        self.forbidden_modules = set(forbidden_modules) if forbidden_modules else set(self.DEFAULT_FORBIDDEN_MODULES)
        self.forbidden_builtins = set(forbidden_builtins) if forbidden_builtins else set(self.DEFAULT_FORBIDDEN_BUILTINS)
        self.forbidden_dynamic_attrs = self._build_forbidden_dynamic_attrs(
            self.forbidden_calls, self.forbidden_builtins
        )
        self.violations: List[str] = []
        self.aliases: Dict[str, str] = {}
        self._imported_modules: Set[str] = set()
        self._str_consts: Dict[str, str] = {}
        self._call_func_nodes: Set[int] = set()
        self._attr_base_nodes: Set[int] = set()
        self._allowed_type_ref_nodes: Set[int] = set()
        self._allowed_type_call_nodes: Set[int] = set()
        self._path_class_names: Set[str] = set()
        self._path_returning_funcs: Set[str] = set()
        self._path_returning_methods: Set[str] = set()
        self._type_returning_funcs: Set[str] = set()
        self._class_returning_funcs: Dict[str, str] = {}
        self._known_class_names: Set[str] = set()
        self._type_containers: Set[str] = set()
        self._path_containers: Set[str] = set()
        self._builtin_type_containers: Set[str] = set()
        self._attr_type_keys: Set[str] = set()
        self._attr_path_keys: Set[str] = set()
        self._attr_builtin_type_keys: Set[str] = set()
        self._attr_class_map: Dict[str, str] = {}
        self._assigned_names: Set[str] = set()
        self._non_import_assigned_names: Set[str] = set()
        self._class_stack: List[str] = []

    def _add_violation(self, msg: str):
        if msg not in self.violations:
            self.violations.append(msg)

    _BLOCKED_LOCAL_MODULES = frozenset({"rest_rl", "engine", "rfchunt", "mcp_server"})
    _SANDBOX_PKG_DIR = os.path.realpath(os.path.dirname(os.path.abspath(__file__)))
    _EXTERNAL_LIB_ROOTS = tuple(
        os.path.realpath(p)
        for p in {
            sys.prefix,
            sys.base_prefix,
            sysconfig.get_path("purelib") or "",
            sysconfig.get_path("platlib") or "",
            sysconfig.get_path("stdlib") or "",
            sysconfig.get_path("platstdlib") or "",
        }
        if p
    )

    @classmethod
    def _is_within_dir(cls, path_str: str, root_str: str) -> bool:
        try:
            return os.path.commonpath([root_str, path_str]) == root_str
        except ValueError:
            return False

    @classmethod
    def _is_external_installed_module(cls, top_mod: str) -> bool:
        if top_mod in cls._BLOCKED_LOCAL_MODULES or top_mod in sys.builtin_module_names:
            return True
        try:
            spec = importlib.machinery.PathFinder.find_spec(top_mod)
        except Exception:
            return True
        if spec is None:
            return False
        if spec.origin in ("built-in", "frozen"):
            return True
        candidate_paths: List[str] = []
        if spec.origin:
            candidate_paths.append(spec.origin)
        if spec.submodule_search_locations:
            candidate_paths.extend(str(p) for p in spec.submodule_search_locations)
        for raw_p in candidate_paths:
            norm_lower = raw_p.replace("\\", "/").lower()
            if "/site-packages/" in norm_lower or norm_lower.endswith("/site-packages") or "/dist-packages/" in norm_lower or norm_lower.endswith("/dist-packages"):
                return True
            rp = os.path.realpath(raw_p)
            if cls._is_within_dir(rp, cls._SANDBOX_PKG_DIR):
                return True
            for root in cls._EXTERNAL_LIB_ROOTS:
                if cls._is_within_dir(rp, root):
                    return True
        return False

    def _is_forbidden_stdlib_reexport(self, mod_name: str, attr_name: str) -> bool:
        if not attr_name:
            return False
        if attr_name.startswith("_") or attr_name in self.FORBIDDEN_MODULE_REEXPORTS:
            return True
        allowed_mods = (
            self.ALLOWED_STDLIB_MODULES
            | self.ALLOWED_STDLIB_SUBMODULES
            | self._ALLOWED_STDLIB_EXTRA_SUBMODULES
        )
        if mod_name not in allowed_mods or mod_name == "__future__":
            return False
        mod_obj = sys.modules.get(mod_name)
        if mod_obj is None:
            try:
                mod_obj = importlib.import_module(mod_name)
            except Exception:
                return False
        try:
            val = getattr(mod_obj, attr_name)
        except Exception:
            return False
        if isinstance(val, types.ModuleType):
            target_mod = getattr(val, "__name__", "")
            if (
                target_mod not in allowed_mods
                or target_mod in self.RESTRICTED_MODULE_ATTRS
                or target_mod in self.forbidden_modules
            ):
                return True
        if isinstance(val, dict) and any(k in val for k in ("__import__", "eval", "exec", "open")):
            return True
        dangerous_builtins = (
            builtins.open,
            builtins.eval,
            builtins.exec,
            builtins.compile,
            builtins.__import__,
            builtins.getattr,
            builtins.setattr,
            builtins.delattr,
            builtins.hasattr,
            builtins.globals,
            builtins.locals,
            builtins.vars,
        )
        if any(val is b for b in dangerous_builtins):
            return True
        if val is builtins.type or (isinstance(val, type) and issubclass(val, type)):
            return True
        return False

    def _is_module_blocked(self, mod_name: str) -> bool:
        if not mod_name:
            return False
        if mod_name in self.ALLOWED_STDLIB_SUBMODULES or mod_name in self._ALLOWED_STDLIB_EXTRA_SUBMODULES:
            return False
        if any(mod_name == m or mod_name.startswith(m + ".") for m in self.forbidden_modules):
            return True
        if not self._use_strict_allowlist:
            return False
        parts = mod_name.split(".")
        top = parts[0]
        if mod_name != "__future__" and any(p.startswith("_") for p in parts):
            return True
        if top in self.FORBIDDEN_THIRD_PARTY_MODULES or top in self._BLOCKED_LOCAL_MODULES:
            return True
        if top in self._STDLIB_MODULES or top in sys.builtin_module_names:
            if mod_name in self.ALLOWED_STDLIB_MODULES or mod_name in self.ALLOWED_STDLIB_SUBMODULES or mod_name in self._ALLOWED_STDLIB_EXTRA_SUBMODULES:
                return False
            if top in self.RESTRICTED_MODULE_ATTRS:
                if "." not in mod_name:
                    return False
                sub = parts[1]
                return sub not in self.RESTRICTED_MODULE_ATTRS[top]
            return True
        return self._is_external_installed_module(top)

    _BUILTIN_GENERIC_SUBSCRIPT_BASES = frozenset({
        "list", "dict", "set", "frozenset", "tuple",
    })
    _SAFE_STATIC_BUILTIN_TYPE_NAMES = frozenset({
        "int", "str", "float", "bool", "bytes", "bytearray", "memoryview",
        "list", "dict", "set", "frozenset", "tuple", "object", "complex",
        "slice", "range", "type", "None", "property", "classmethod",
        "staticmethod", "super", "enumerate", "zip", "map", "filter", "reversed",
        "BaseException", "Exception", "ArithmeticError", "AssertionError",
        "AttributeError", "BlockingIOError", "BrokenPipeError", "BufferError",
        "BytesWarning", "ChildProcessError", "ConnectionAbortedError",
        "ConnectionError", "ConnectionRefusedError", "ConnectionResetError",
        "DeprecationWarning", "EOFError", "EncodingWarning", "EnvironmentError",
        "FileExistsError", "FileNotFoundError", "FloatingPointError",
        "FutureWarning", "GeneratorExit", "IOError", "ImportError",
        "ImportWarning", "IndentationError", "IndexError", "InterruptedError",
        "IsADirectoryError", "KeyError", "KeyboardInterrupt", "LookupError",
        "MemoryError", "ModuleNotFoundError", "NameError", "NotADirectoryError",
        "NotImplementedError", "OSError", "OverflowError",
        "PendingDeprecationWarning", "PermissionError", "ProcessLookupError",
        "RecursionError", "ReferenceError", "ResourceWarning", "RuntimeError",
        "RuntimeWarning", "StopAsyncIteration", "StopIteration", "SyntaxError",
        "SyntaxWarning", "SystemError", "SystemExit", "TabError",
        "TimeoutError", "TypeError", "UnboundLocalError",
        "UnicodeDecodeError", "UnicodeEncodeError", "UnicodeError",
        "UnicodeTranslateError", "UnicodeWarning", "UserWarning",
        "ValueError", "Warning", "ZeroDivisionError", "WindowsError",
    })
    _NON_SUBSCRIPT_TYPING_ATTRS = frozenset({
        "ForwardRef", "get_type_hints", "evaluate_forward_ref", "eval_type_backport",
        "get_args", "get_origin", "get_overloads", "get_protocol_members",
        "TYPE_CHECKING", "assert_never", "assert_type", "cast", "clear_overloads",
        "dataclass_transform", "final", "is_protocol", "is_typeddict",
        "no_type_check", "no_type_check_decorator", "overload", "override",
        "reveal_type", "runtime_checkable",
    })
    _SAFE_TYPING_SUBSCRIPT_TARGETS = frozenset(
        {
            f"typing.{n}"
            for n in (RESTRICTED_MODULE_ATTRS["typing"] - _NON_SUBSCRIPT_TYPING_ATTRS)
        }
        | {
            "collections.deque",
            "collections.defaultdict",
            "collections.OrderedDict",
            "collections.Counter",
            "collections.ChainMap",
            "collections.UserDict",
            "collections.UserList",
            "collections.UserString",
            "re.Pattern",
            "re.Match",
            "contextlib.AbstractContextManager",
            "contextlib.AbstractAsyncContextManager",
        }
    )
    _SAFE_STATIC_STDLIB_TYPES = frozenset(
        _SAFE_TYPING_SUBSCRIPT_TARGETS
        | {
            "pathlib.Path",
            "pathlib.PurePath",
            "pathlib.PosixPath",
            "pathlib.WindowsPath",
            "pathlib.PurePosixPath",
            "pathlib.PureWindowsPath",
            "datetime.date",
            "datetime.datetime",
            "datetime.time",
            "datetime.timedelta",
            "datetime.timezone",
            "decimal.Decimal",
            "fractions.Fraction",
            "uuid.UUID",
            "ipaddress.IPv4Address",
            "ipaddress.IPv6Address",
            "ipaddress.IPv4Network",
            "ipaddress.IPv6Network",
            "io.StringIO",
            "io.BytesIO",
            "zoneinfo.ZoneInfo",
        }
    )

    @classmethod
    def _is_safe_typing_target_name(cls, full: Optional[str]) -> bool:
        if not full:
            return False
        if full in cls._SAFE_TYPING_SUBSCRIPT_TARGETS:
            return True
        if full.startswith("collections.abc."):
            attr = full.split(".", 2)[2]
            if attr and not attr.startswith("_") and attr != "ABCMeta":
                return True
        return False

    def _is_safe_typing_subscript_base(self, node: ast.AST) -> bool:
        if isinstance(node, ast.Name):
            if (
                node.id in self._BUILTIN_GENERIC_SUBSCRIPT_BASES
                and node.id not in self._assigned_names
                and node.id not in self.aliases
            ):
                return True
            if node.id in self._non_import_assigned_names:
                return False
            return self._is_safe_typing_target_name(self.aliases.get(node.id))
        if isinstance(node, ast.Attribute):
            rn = self._resolve_name(node)
            if not rn:
                return False
            root = rn.split(".", 1)[0]
            if root == "builtins" and root not in self._assigned_names and root not in self.aliases:
                return rn.split(".", 1)[1] in self._BUILTIN_GENERIC_SUBSCRIPT_BASES
            if root not in self._imported_modules or root in self._non_import_assigned_names:
                return False
            return self._is_safe_typing_target_name(self._resolve_aliased_name(node))
        return False

    def _is_static_stdlib_type_name(self, full: Optional[str]) -> bool:
        if not full:
            return False
        return full in self._SAFE_STATIC_STDLIB_TYPES or self._is_safe_typing_target_name(full)

    def _is_static_type_expr(self, node: Optional[ast.AST], *, in_safe_subscript: bool = False) -> bool:
        if node is None:
            return False
        if isinstance(node, ast.Constant):
            return (
                node.value is None
                or node.value is Ellipsis
                or isinstance(node.value, (str, int, float, bool, bytes))
            )
        if isinstance(node, ast.Name):
            if (
                node.id in self._SAFE_STATIC_BUILTIN_TYPE_NAMES
                and node.id not in self._assigned_names
                and node.id not in self.aliases
            ):
                return True
            if node.id not in self._non_import_assigned_names:
                return self._is_static_stdlib_type_name(self.aliases.get(node.id))
            return False
        if isinstance(node, ast.Attribute):
            rn = self._resolve_name(node)
            if not rn:
                return False
            root = rn.split(".", 1)[0]
            if root not in self._imported_modules or root in self._non_import_assigned_names:
                return False
            return self._is_static_stdlib_type_name(self._resolve_aliased_name(node))
        if isinstance(node, ast.Subscript):
            return (
                self._is_safe_typing_subscript_base(node.value)
                and self._is_static_type_expr(node.slice, in_safe_subscript=True)
            )
        if isinstance(node, ast.Tuple):
            return (
                not any(isinstance(e, ast.Starred) for e in node.elts)
                and all(self._is_static_type_expr(e, in_safe_subscript=in_safe_subscript) for e in node.elts)
            )
        if isinstance(node, ast.List):
            return in_safe_subscript and all(
                self._is_static_type_expr(e, in_safe_subscript=True) for e in node.elts
            )
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
            return (
                self._is_static_type_expr(node.left, in_safe_subscript=in_safe_subscript)
                and self._is_static_type_expr(node.right, in_safe_subscript=in_safe_subscript)
            )
        return False

    def _mark_type_expr_nodes(self, node: Optional[ast.AST], *, in_safe_subscript: bool = False):
        if node is None:
            return
        if isinstance(node, (ast.Name, ast.Attribute)):
            self._allowed_type_ref_nodes.add(id(node))
        elif isinstance(node, ast.Subscript):
            if self._is_safe_typing_subscript_base(node.value):
                self._mark_type_expr_nodes(node.value, in_safe_subscript=False)
                self._mark_type_expr_nodes(node.slice, in_safe_subscript=True)
        elif isinstance(node, ast.Tuple):
            for elt in node.elts:
                self._mark_type_expr_nodes(elt, in_safe_subscript=in_safe_subscript)
        elif isinstance(node, ast.List):
            if in_safe_subscript:
                for elt in node.elts:
                    self._mark_type_expr_nodes(elt, in_safe_subscript=True)
        elif isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
            if self._is_static_type_expr(node.left) and self._is_static_type_expr(node.right):
                self._mark_type_expr_nodes(node.left, in_safe_subscript=in_safe_subscript)
                self._mark_type_expr_nodes(node.right, in_safe_subscript=in_safe_subscript)

    _BENIGN_BUILTIN_METHOD_NAMES = frozenset(
        dir(str) + dir(bytes) + dir(bytearray) + dir(list) + dir(dict) + dir(set) + dir(tuple)
    )

    def _prescan_path_returning_funcs(self, tree: ast.AST):
        saved_aliases = self.aliases.copy()
        saved_type_c = self._type_containers.copy()
        saved_path_c = self._path_containers.copy()
        saved_btype_c = self._builtin_type_containers.copy()
        try:
            import_targets: Dict[str, str] = {}
            for n in ast.walk(tree):
                if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store):
                    self._assigned_names.add(n.id)
                    self._non_import_assigned_names.add(n.id)
                elif isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                    self._assigned_names.add(n.name)
                    self._non_import_assigned_names.add(n.name)
                elif isinstance(n, ast.arg):
                    self._assigned_names.add(n.arg)
                    self._non_import_assigned_names.add(n.arg)
                elif isinstance(n, ast.ExceptHandler) and n.name:
                    self._assigned_names.add(n.name)
                    self._non_import_assigned_names.add(n.name)
                elif isinstance(n, (ast.MatchAs, ast.MatchStar)) and getattr(n, "name", None):
                    self._assigned_names.add(n.name)
                    self._non_import_assigned_names.add(n.name)
                elif isinstance(n, ast.MatchMapping) and getattr(n, "rest", None):
                    self._assigned_names.add(n.rest)
                    self._non_import_assigned_names.add(n.rest)
                elif isinstance(n, ast.Import):
                    for alias in n.names:
                        asname = alias.asname or alias.name.split(".", 1)[0]
                        bound_target = alias.name if alias.asname else alias.name.split(".", 1)[0]
                        if asname in import_targets and import_targets[asname] != bound_target:
                            self._non_import_assigned_names.add(asname)
                        import_targets[asname] = bound_target
                        self.aliases[asname] = bound_target
                        self._assigned_names.add(asname)
                elif isinstance(n, ast.ImportFrom):
                    mod = n.module or ""
                    for alias in n.names:
                        if alias.name == "*":
                            continue
                        full_name = f"{mod}.{alias.name}" if mod else alias.name
                        asname = alias.asname or alias.name
                        if asname in import_targets and import_targets[asname] != full_name:
                            self._non_import_assigned_names.add(asname)
                        import_targets[asname] = full_name
                        self.aliases[asname] = full_name
                        self._assigned_names.add(asname)

            method_to_class: Dict[int, str] = {}
            for n in ast.walk(tree):
                if isinstance(n, ast.ClassDef):
                    self._known_class_names.add(n.name)
                    for body_item in n.body:
                        if isinstance(body_item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                            method_to_class[id(body_item)] = n.name

            func_nodes = [
                n for n in ast.walk(tree)
                if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))
            ]
            for _ in range(4):
                changed = False
                for fn in func_nodes:
                    cls_name = method_to_class.get(id(fn))
                    qual_name = f"{cls_name}.{fn.name}" if cls_name else fn.name
                    if (
                        qual_name in self._path_returning_funcs
                        and qual_name in self._type_returning_funcs
                        and qual_name in self._class_returning_funcs
                    ):
                        continue
                    local_aliases = self.aliases.copy()
                    local_type_c = self._type_containers.copy()
                    local_path_c = self._path_containers.copy()
                    local_btype_c = self._builtin_type_containers.copy()
                    default_bindings = self._snapshot_default_bindings(fn.args)
                    self._apply_default_bindings(default_bindings)
                    if cls_name:
                        self.aliases["self"] = cls_name
                        self.aliases["cls"] = cls_name
                    for stmt in ast.walk(fn):
                        if stmt is not fn and isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                            continue
                        if isinstance(stmt, ast.Assign):
                            for tgt in stmt.targets:
                                self._accumulate_binding(tgt, stmt.value)
                        elif isinstance(stmt, ast.AnnAssign) and stmt.value is not None:
                            self._accumulate_binding(stmt.target, stmt.value)
                        elif isinstance(stmt, ast.NamedExpr):
                            self._accumulate_binding(stmt.target, stmt.value)
                        elif isinstance(stmt, (ast.For, ast.AsyncFor)):
                            self._bind_for_target(stmt.target, stmt.iter)
                        elif isinstance(stmt, (ast.With, ast.AsyncWith)):
                            is_a = isinstance(stmt, ast.AsyncWith)
                            for item in stmt.items:
                                self._bind_with_item(item, is_async=is_a, invalidate=False)
                        elif isinstance(stmt, ast.Match):
                            for case in stmt.cases:
                                self._bind_match_pattern(case.pattern, stmt.subject)
                    returns_path = False
                    returns_type = False
                    returns_class: Optional[str] = None
                    for stmt in ast.walk(fn):
                        if stmt is not fn and isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                            continue
                        if isinstance(stmt, ast.Return) and stmt.value is not None:
                            if self._is_path_instance_expr(stmt.value):
                                returns_path = True
                            if self._is_type_expr(stmt.value):
                                returns_type = True
                            if returns_class is None:
                                returns_class = self._resolve_user_class_expr(stmt.value)
                    self.aliases = local_aliases
                    self._type_containers = local_type_c
                    self._path_containers = local_path_c
                    self._builtin_type_containers = local_btype_c
                    if returns_path and qual_name not in self._path_returning_funcs:
                        self._path_returning_funcs.add(qual_name)
                        if cls_name:
                            self._path_returning_methods.add(fn.name)
                        changed = True
                    if returns_type and qual_name not in self._type_returning_funcs:
                        self._type_returning_funcs.add(qual_name)
                        changed = True
                    if returns_class and qual_name not in self._class_returning_funcs:
                        self._class_returning_funcs[qual_name] = returns_class
                        changed = True
                if not changed:
                    break
        finally:
            self.aliases = saved_aliases
            self._type_containers = saved_type_c
            self._path_containers = saved_path_c
            self._builtin_type_containers = saved_btype_c

    def visit_Module(self, node: ast.Module):
        self._prescan_path_returning_funcs(node)
        self.generic_visit(node)

    def visit_Import(self, node: ast.Import):
        for alias in node.names:
            name = alias.name
            asname = alias.asname or name.split(".", 1)[0]
            bound_target = name if alias.asname else name.split(".", 1)[0]
            self.aliases[asname] = bound_target
            self._imported_modules.add(asname)
            self._str_consts.pop(asname, None)
            if self._is_module_blocked(name):
                self._add_violation(f"Forbidden module import: {name} at line {node.lineno}")
            if asname == "__mro_entries__":
                self._check_forbidden_target_name(ast.Name(id=asname, ctx=ast.Store()), node.lineno)
        self.generic_visit(node)

    def visit_ImportFrom(self, node: ast.ImportFrom):
        mod = node.module or ""
        if node.level == 0 and mod and self._is_module_blocked(mod):
            self._add_violation(f"Forbidden module import: {mod} at line {node.lineno}")
        for alias in node.names:
            if alias.name == "*":
                self._add_violation(
                    f"Forbidden wildcard import from {mod or '<relative>'} at line {node.lineno}"
                )
                continue
            full_name = f"{mod}.{alias.name}" if mod else alias.name
            asname = alias.asname or alias.name
            self.aliases[asname] = full_name
            self._str_consts.pop(asname, None)
            if full_name in self._PATH_CLASS_FULL_NAMES:
                self._path_class_names.add(asname)
            if (
                full_name in self.ALLOWED_STDLIB_MODULES
                or full_name in self.ALLOWED_STDLIB_SUBMODULES
                or full_name in self._ALLOWED_STDLIB_EXTRA_SUBMODULES
                or full_name in self.RESTRICTED_MODULE_ATTRS
            ):
                self._imported_modules.add(asname)
            if alias.name.startswith("_") and node.level == 0:
                self._imported_modules.add(asname)
                self._add_violation(
                    f"Forbidden private module attribute import: {full_name} at line {node.lineno}"
                )
            if alias.name in self.FORBIDDEN_MODULE_REEXPORTS or (
                node.level == 0 and mod and self._is_forbidden_stdlib_reexport(mod, alias.name)
            ):
                self._imported_modules.add(asname)
                self._add_violation(
                    f"Forbidden module re-export import: {full_name} at line {node.lineno}"
                )
            if any(full_name == f or full_name.startswith(f + ".") for f in self.forbidden_calls):
                self._add_violation(f"Forbidden import: {full_name} at line {node.lineno}")
            if full_name == "os.environ" or (
                alias.name in self.forbidden_dynamic_attrs and mod in ("os", "builtins")
            ):
                self._add_violation(f"Forbidden credential/system import: {full_name} at line {node.lineno}")
            if mod == "sys" and alias.name in self.FORBIDDEN_SYS_ATTRS:
                self._add_violation(f"Forbidden sys introspection import: {full_name} at line {node.lineno}")
            if mod in self.RESTRICTED_MODULE_ATTRS and alias.name not in self.RESTRICTED_MODULE_ATTRS[mod]:
                self._add_violation(f"Forbidden restricted module import: {full_name} at line {node.lineno}")
            if alias.name in self.forbidden_builtins:
                self._add_violation(f"Forbidden builtin import: {alias.name} at line {node.lineno}")
            if asname == "__mro_entries__":
                self._check_forbidden_target_name(ast.Name(id=asname, ctx=ast.Store()), node.lineno)
        self.generic_visit(node)

    def visit_Name(self, node: ast.Name):
        if isinstance(node.ctx, ast.Store):
            self._check_forbidden_target_name(node, node.lineno)
        elif isinstance(node.ctx, ast.Load):
            if node.id in self.forbidden_builtins:
                self._add_violation(f"Forbidden execution builtin: {node.id} at line {node.lineno}")
            elif node.id == "__builtins__":
                self._add_violation(f"Forbidden __builtins__ access at line {node.lineno}")
            elif node.id in ("globals", "locals", "vars"):
                self._add_violation(f"Forbidden namespace lookup builtin: {node.id}() at line {node.lineno}")
            elif node.id in ("open", "getattr", "setattr", "delattr", "hasattr") and id(node) not in self._call_func_nodes:
                self._add_violation(f"Forbidden non-direct reference to {node.id} at line {node.lineno}")
            elif (
                node.id == "type" or self.aliases.get(node.id) in ("type", "builtins.type")
            ) and (
                id(node) not in self._call_func_nodes
                and id(node) not in self._allowed_type_ref_nodes
            ):
                self._add_violation(f"Forbidden non-direct reference to {node.id} at line {node.lineno}")
            elif (
                node.id in self._path_class_names or node.id in self._PATH_CONSTRUCTORS
            ) and (
                id(node) not in self._call_func_nodes
                and id(node) not in self._attr_base_nodes
                and id(node) not in self._allowed_type_ref_nodes
            ):
                self._add_violation(
                    f"Forbidden bare Path class reference: {node.id} at line {node.lineno}"
                )
            else:
                resolved_alias = self.aliases.get(node.id)
                if (
                    resolved_alias in self.RESTRICTED_MODULE_ATTRS
                    or resolved_alias in self.forbidden_modules
                    or node.id in self.forbidden_modules
                ) and id(node) not in self._attr_base_nodes:
                    self._add_violation(
                        f"Forbidden bare module reference: {resolved_alias or node.id} at line {node.lineno}"
                    )
        self.generic_visit(node)

    def _resolve_aliased_name(self, node: ast.AST) -> Optional[str]:
        rn = self._resolve_name(node)
        if not rn:
            return None
        parts = rn.split(".")
        cur = self.aliases.get(parts[0], parts[0])
        for part in parts[1:]:
            cur = f"{cur}.{part}"
            if cur in self.aliases:
                cur = self.aliases[cur]
        return cur

    def _attr_key_candidates(self, node: ast.Attribute) -> List[str]:
        keys: List[str] = []
        rn = self._resolve_name(node)
        if rn:
            keys.append(rn)
        full = self._resolve_aliased_name(node)
        if full and full not in keys:
            keys.append(full)
        recv_cls = self._resolve_user_class_expr(node.value)
        if recv_cls:
            cls_key = f"{recv_cls}.{node.attr}"
            if cls_key not in keys:
                keys.append(cls_key)
        return keys

    def _invalidate_target(self, target: ast.AST):
        if isinstance(target, ast.Name):
            name = target.id
            self._str_consts.pop(name, None)
            self.aliases.pop(name, None)
            self._imported_modules.discard(name)
            self._path_class_names.discard(name)
            self._path_returning_funcs.discard(name)
            self._type_returning_funcs.discard(name)
            self._class_returning_funcs.pop(name, None)
            self._type_containers.discard(name)
            self._path_containers.discard(name)
            self._builtin_type_containers.discard(name)
            prefix = name + "."
            for k in [k for k in self.aliases if k.startswith(prefix)]:
                self.aliases.pop(k, None)
            for s in (self._type_containers, self._path_containers, self._builtin_type_containers):
                for k in [k for k in s if k.startswith(prefix)]:
                    s.discard(k)
        elif isinstance(target, ast.Attribute):
            rn = self._resolve_name(target)
            if rn:
                self.aliases.pop(rn, None)
                self._type_containers.discard(rn)
                self._path_containers.discard(rn)
                self._builtin_type_containers.discard(rn)
        elif isinstance(target, (ast.Tuple, ast.List)):
            for elt in target.elts:
                self._invalidate_target(elt)
        elif isinstance(target, ast.Starred):
            self._invalidate_target(target.value)

    def _accumulate_binding(self, target: ast.AST, value: ast.AST):
        while isinstance(value, ast.NamedExpr):
            value = value.value
        if isinstance(target, ast.Name):
            name = target.id
            cls_keys = [f"{self._class_stack[-1]}.{name}"] if self._class_stack else []
            if self._resolves_to_builtin_type(value):
                if name in self.aliases and self.aliases[name] != "builtins.type":
                    self._builtin_type_containers.add(name)
                else:
                    self.aliases[name] = "builtins.type"
                    self._builtin_type_containers.add(name)
                for ck in cls_keys:
                    self._attr_builtin_type_keys.add(ck)
            if self._is_type_expr(value):
                self._type_containers.add(name)
                if name not in self.aliases:
                    self.aliases[name] = "__type_call__"
                for ck in cls_keys:
                    self._attr_type_keys.add(ck)
            if self._is_path_instance_expr(value) or self._is_path_or_os_expr(value):
                self._path_containers.add(name)
                if name not in self.aliases:
                    self.aliases[name] = "pathlib.Path"
                for ck in cls_keys:
                    self._attr_path_keys.add(ck)
            cls_ret = self._resolve_user_class_expr(value)
            if cls_ret:
                if name not in self.aliases:
                    self.aliases[name] = cls_ret
                for ck in cls_keys:
                    self._attr_class_map[ck] = cls_ret
        elif isinstance(target, ast.Attribute):
            keys = self._attr_key_candidates(target)
            if not keys:
                return
            if self._resolves_to_builtin_type(value):
                for k in keys:
                    self._builtin_type_containers.add(k)
                    self._attr_builtin_type_keys.add(k)
                    if k not in self.aliases:
                        self.aliases[k] = "builtins.type"
            if self._is_type_expr(value):
                for k in keys:
                    self._type_containers.add(k)
                    self._attr_type_keys.add(k)
                    if k not in self.aliases:
                        self.aliases[k] = "__type_call__"
            if self._is_path_instance_expr(value) or self._is_path_or_os_expr(value):
                for k in keys:
                    self._path_containers.add(k)
                    self._attr_path_keys.add(k)
                    if k not in self.aliases:
                        self.aliases[k] = "pathlib.Path"
            cls_ret = self._resolve_user_class_expr(value)
            if cls_ret:
                for k in keys:
                    if k not in self.aliases:
                        self.aliases[k] = cls_ret
                    self._attr_class_map[k] = cls_ret
        elif isinstance(target, ast.Subscript):
            cur = target.value
            while isinstance(cur, ast.Subscript):
                cur = cur.value
            if isinstance(cur, (ast.Name, ast.Attribute)):
                self._accumulate_binding(cur, value)
        elif isinstance(target, (ast.Tuple, ast.List)):
            if (
                isinstance(value, (ast.Tuple, ast.List))
                and len(target.elts) == len(value.elts)
                and not any(isinstance(e, ast.Starred) for e in target.elts)
                and not any(isinstance(e, ast.Starred) for e in value.elts)
            ):
                for tgt_elt, val_elt in zip(target.elts, value.elts):
                    self._accumulate_binding(tgt_elt, val_elt)
            else:
                for tgt_elt in target.elts:
                    self._accumulate_binding(tgt_elt, value)
        elif isinstance(target, ast.Starred):
            self._accumulate_binding(target.value, value)

    def _bind_for_target(self, target: ast.AST, iter_node: ast.AST):
        if isinstance(target, (ast.Tuple, ast.List)):
            seq_elts = iter_node.elts if isinstance(iter_node, (ast.List, ast.Tuple, ast.Set)) else None
            if (
                seq_elts is not None
                and seq_elts
                and not any(isinstance(e, ast.Starred) for e in target.elts)
                and all(
                    isinstance(e, (ast.Tuple, ast.List))
                    and len(e.elts) == len(target.elts)
                    and not any(isinstance(sub, ast.Starred) for sub in e.elts)
                    for e in seq_elts
                )
            ):
                for tgt_elt in target.elts:
                    self._invalidate_target(tgt_elt)
                for e in seq_elts:
                    for tgt_elt, val_elt in zip(target.elts, e.elts):
                        self._accumulate_binding(tgt_elt, val_elt)
                return
            if (
                isinstance(iter_node, ast.Call)
                and self._resolve_name(iter_node.func) in ("zip", "builtins.zip")
                and len(iter_node.args) == len(target.elts)
                and not any(isinstance(e, ast.Starred) for e in target.elts)
                and not any(isinstance(a, ast.Starred) for a in iter_node.args)
            ):
                for tgt_elt, arg_elt in zip(target.elts, iter_node.args):
                    self._invalidate_target(tgt_elt)
                    self._accumulate_binding(tgt_elt, arg_elt)
                return
            self._invalidate_target(target)
            for tgt_elt in target.elts:
                self._accumulate_binding(tgt_elt, iter_node)
            return
        if isinstance(target, ast.Starred):
            self._bind_for_target(target.value, iter_node)
            return
        self._invalidate_target(target)
        self._accumulate_binding(target, iter_node)

    def _collect_pattern_names(self, pattern: ast.AST, out: Set[str]):
        if isinstance(pattern, ast.MatchAs):
            if pattern.pattern is not None:
                self._collect_pattern_names(pattern.pattern, out)
            if pattern.name:
                out.add(pattern.name)
        elif isinstance(pattern, ast.MatchSequence):
            for p in pattern.patterns:
                self._collect_pattern_names(p, out)
        elif isinstance(pattern, ast.MatchMapping):
            for p in pattern.patterns:
                self._collect_pattern_names(p, out)
            if pattern.rest:
                out.add(pattern.rest)
        elif isinstance(pattern, ast.MatchOr):
            for p in pattern.patterns:
                self._collect_pattern_names(p, out)
        elif isinstance(pattern, ast.MatchStar):
            if pattern.name:
                out.add(pattern.name)
        elif isinstance(pattern, ast.MatchClass):
            for p in pattern.patterns:
                self._collect_pattern_names(p, out)
            for p in pattern.kwd_patterns:
                self._collect_pattern_names(p, out)

    def _bind_match_pattern(self, pattern: ast.AST, subject: Optional[ast.AST]):
        if isinstance(pattern, ast.MatchAs):
            if pattern.pattern is not None:
                self._bind_match_pattern(pattern.pattern, subject)
            if pattern.name and subject is not None:
                self._accumulate_binding(ast.Name(id=pattern.name, ctx=ast.Store()), subject)
        elif isinstance(pattern, ast.MatchSequence):
            if (
                subject is not None
                and isinstance(subject, (ast.Tuple, ast.List))
                and len(subject.elts) == len(pattern.patterns)
                and not any(isinstance(p, ast.MatchStar) for p in pattern.patterns)
                and not any(isinstance(e, ast.Starred) for e in subject.elts)
            ):
                for sub_pat, sub_val in zip(pattern.patterns, subject.elts):
                    self._bind_match_pattern(sub_pat, sub_val)
            else:
                for sub_pat in pattern.patterns:
                    self._bind_match_pattern(sub_pat, subject)
        elif isinstance(pattern, ast.MatchMapping):
            key_map: Dict[Any, ast.AST] = {}
            if isinstance(subject, ast.Dict):
                for k_node, v_node in zip(subject.keys, subject.values):
                    if isinstance(k_node, ast.Constant):
                        key_map[k_node.value] = v_node
            for k_pat, v_pat in zip(pattern.keys, pattern.patterns):
                sub_val = subject
                if isinstance(k_pat, ast.Constant) and k_pat.value in key_map:
                    sub_val = key_map[k_pat.value]
                self._bind_match_pattern(v_pat, sub_val)
            if pattern.rest and subject is not None:
                self._accumulate_binding(ast.Name(id=pattern.rest, ctx=ast.Store()), subject)
        elif isinstance(pattern, ast.MatchOr):
            for sub_pat in pattern.patterns:
                self._bind_match_pattern(sub_pat, subject)
        elif isinstance(pattern, ast.MatchStar):
            if pattern.name and subject is not None:
                self._accumulate_binding(ast.Name(id=pattern.name, ctx=ast.Store()), subject)
        elif isinstance(pattern, ast.MatchClass):
            for sub_pat in pattern.patterns:
                self._bind_match_pattern(sub_pat, subject)
            for sub_pat in pattern.kwd_patterns:
                self._bind_match_pattern(sub_pat, subject)

    def _record_binding(self, target: ast.AST, value: ast.AST):
        while isinstance(value, ast.NamedExpr):
            value = value.value
        if isinstance(target, ast.Name):
            name = target.id
            cls_keys = [f"{self._class_stack[-1]}.{name}"] if self._class_stack else []
            alias_assigned = False
            self._type_containers.discard(name)
            self._path_containers.discard(name)
            self._builtin_type_containers.discard(name)
            self._class_returning_funcs.pop(name, None)

            if isinstance(value, ast.Lambda) and self._is_path_instance_expr(value.body):
                self._path_returning_funcs.add(name)
            else:
                self._path_returning_funcs.discard(name)
            if isinstance(value, ast.Lambda) and self._is_type_expr(value.body):
                self._type_returning_funcs.add(name)
            else:
                self._type_returning_funcs.discard(name)
            if isinstance(value, ast.Lambda):
                lam_cls = self._resolve_user_class_expr(value.body)
                if lam_cls:
                    self._class_returning_funcs[name] = lam_cls

            if self._resolves_to_builtin_type(value):
                self.aliases[name] = "builtins.type"
                self._path_class_names.discard(name)
                if isinstance(value, (ast.List, ast.Tuple, ast.Set, ast.Dict, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
                    self._builtin_type_containers.add(name)
                for ck in cls_keys:
                    self._attr_builtin_type_keys.add(ck)
                alias_assigned = True
            elif self._is_type_expr(value):
                self.aliases[name] = "__type_call__"
                self._path_class_names.discard(name)
                if isinstance(value, (ast.List, ast.Tuple, ast.Set, ast.Dict, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
                    self._type_containers.add(name)
                for ck in cls_keys:
                    self._attr_type_keys.add(ck)
                alias_assigned = True
            elif self._is_path_instance_expr(value):
                self.aliases[name] = "pathlib.Path"
                self._path_class_names.discard(name)
                if isinstance(value, (ast.List, ast.Tuple, ast.Set, ast.Dict, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
                    self._path_containers.add(name)
                for ck in cls_keys:
                    self._attr_path_keys.add(ck)
                alias_assigned = True
            elif isinstance(value, (ast.Name, ast.Attribute)):
                rhs = self._resolve_name(value)
                if rhs:
                    parts = rhs.split(".")
                    root = self.aliases.get(parts[0], parts[0])
                    full_rhs = ".".join([root] + parts[1:]) if len(parts) > 1 else root
                    self.aliases[name] = full_rhs
                    if parts[0] in self._imported_modules and len(parts) == 1:
                        self._imported_modules.add(name)
                    if full_rhs in self._PATH_CLASS_FULL_NAMES or full_rhs in self._PATH_CONSTRUCTORS:
                        self._path_class_names.add(name)
                    else:
                        self._path_class_names.discard(name)
                    if isinstance(value, ast.Name):
                        if value.id in self._type_containers:
                            self._type_containers.add(name)
                        if value.id in self._path_containers:
                            self._path_containers.add(name)
                        if value.id in self._builtin_type_containers:
                            self._builtin_type_containers.add(name)
                    alias_assigned = True
            elif isinstance(value, ast.Call):
                rhs = self._resolve_name(value.func)
                if rhs:
                    parts = rhs.split(".")
                    root = self.aliases.get(parts[0], parts[0])
                    full_rhs = ".".join([root] + parts[1:]) if len(parts) > 1 else root
                    if full_rhs in self._PATH_INSTANCE_BASES:
                        self.aliases[name] = "pathlib.Path"
                        self._path_class_names.discard(name)
                        for ck in cls_keys:
                            self._attr_path_keys.add(ck)
                        alias_assigned = True
                    elif full_rhs in self._known_class_names:
                        self.aliases[name] = full_rhs
                        self._path_class_names.discard(name)
                        for ck in cls_keys:
                            self._attr_class_map[ck] = full_rhs
                        alias_assigned = True
                    elif full_rhs in self._class_returning_funcs:
                        self.aliases[name] = self._class_returning_funcs[full_rhs]
                        self._path_class_names.discard(name)
                        for ck in cls_keys:
                            self._attr_class_map[ck] = self._class_returning_funcs[full_rhs]
                        alias_assigned = True
                    elif rhs in self._class_returning_funcs:
                        self.aliases[name] = self._class_returning_funcs[rhs]
                        self._path_class_names.discard(name)
                        for ck in cls_keys:
                            self._attr_class_map[ck] = self._class_returning_funcs[rhs]
                        alias_assigned = True
            if not alias_assigned:
                cls_ret = self._resolve_user_class_expr(value)
                if cls_ret:
                    self.aliases[name] = cls_ret
                    self._path_class_names.discard(name)
                    for ck in cls_keys:
                        self._attr_class_map[ck] = cls_ret
                    alias_assigned = True
            if not alias_assigned:
                self.aliases.pop(name, None)
                self._imported_modules.discard(name)
                self._path_class_names.discard(name)

            s_val = self._resolve_str_expr(value)
            if s_val is not None and len(s_val) <= 8192:
                self._str_consts[name] = s_val
            else:
                self._str_consts.pop(name, None)
        elif isinstance(target, ast.Attribute):
            rn = self._resolve_name(target)
            keys = self._attr_key_candidates(target)
            if rn:
                self._type_containers.discard(rn)
                self._path_containers.discard(rn)
                self._builtin_type_containers.discard(rn)
                self.aliases.pop(rn, None)
            if not keys:
                return
            if self._resolves_to_builtin_type(value):
                for k in keys:
                    self._builtin_type_containers.add(k)
                    self.aliases[k] = "builtins.type"
                    if k.split(".", 1)[0] in self._known_class_names:
                        self._attr_builtin_type_keys.add(k)
            elif self._is_type_expr(value):
                for k in keys:
                    self._type_containers.add(k)
                    self.aliases[k] = "__type_call__"
                    if k.split(".", 1)[0] in self._known_class_names:
                        self._attr_type_keys.add(k)
            elif self._is_path_instance_expr(value) or self._is_path_or_os_expr(value):
                for k in keys:
                    self._path_containers.add(k)
                    self.aliases[k] = "pathlib.Path"
                    if k.split(".", 1)[0] in self._known_class_names:
                        self._attr_path_keys.add(k)
            else:
                cls_ret = self._resolve_user_class_expr(value)
                if cls_ret:
                    for k in keys:
                        self.aliases[k] = cls_ret
                        if k.split(".", 1)[0] in self._known_class_names:
                            self._attr_class_map[k] = cls_ret
        elif isinstance(target, ast.Subscript):
            cur = target.value
            while isinstance(cur, ast.Subscript):
                cur = cur.value
            if isinstance(cur, (ast.Name, ast.Attribute)):
                self._accumulate_binding(cur, value)
        elif isinstance(target, (ast.Tuple, ast.List)):
            if (
                isinstance(value, (ast.Tuple, ast.List))
                and len(target.elts) == len(value.elts)
                and not any(isinstance(e, ast.Starred) for e in target.elts)
                and not any(isinstance(e, ast.Starred) for e in value.elts)
            ):
                for tgt_elt, val_elt in zip(target.elts, value.elts):
                    self._record_binding(tgt_elt, val_elt)
            else:
                self._invalidate_target(target)
        else:
            self._invalidate_target(target)

    def _check_forbidden_target_name(self, target: ast.AST, lineno: int):
        if isinstance(target, ast.Name) and target.id == "__mro_entries__":
            self._add_violation(f"Forbidden dunder assignment: {target.id} at line {lineno}")
        elif isinstance(target, (ast.Tuple, ast.List)):
            for elt in target.elts:
                self._check_forbidden_target_name(elt, lineno)
        elif isinstance(target, ast.Starred):
            self._check_forbidden_target_name(target.value, lineno)

    def visit_Assign(self, node: ast.Assign):
        for tgt in node.targets:
            self._check_forbidden_target_name(tgt, node.lineno)
            self._record_binding(tgt, node.value)
        self.generic_visit(node)

    def visit_AnnAssign(self, node: ast.AnnAssign):
        self._mark_type_expr_nodes(node.annotation)
        self._check_forbidden_target_name(node.target, node.lineno)
        if node.value is not None:
            self._record_binding(node.target, node.value)
        else:
            self._invalidate_target(node.target)
        self.generic_visit(node)

    def visit_NamedExpr(self, node: ast.NamedExpr):
        self._check_forbidden_target_name(node.target, node.lineno)
        self._record_binding(node.target, node.value)
        self.generic_visit(node)

    def visit_AugAssign(self, node: ast.AugAssign):
        if isinstance(node.target, ast.Name):
            name = node.target.id
            if isinstance(node.op, ast.Add) and name in self._str_consts:
                rhs = self._resolve_str_expr(node.value)
                if rhs is not None and len(self._str_consts[name]) + len(rhs) <= 8192:
                    self._str_consts[name] = self._str_consts[name] + rhs
                else:
                    self._str_consts.pop(name, None)
            else:
                self._str_consts.pop(name, None)
            self.aliases.pop(name, None)
            self._path_class_names.discard(name)
        else:
            self._invalidate_target(node.target)
        self.generic_visit(node)

    def visit_For(self, node: ast.For):
        self.visit(node.iter)
        self._bind_for_target(node.target, node.iter)
        self.visit(node.target)
        for stmt in node.body:
            self.visit(stmt)
        for stmt in node.orelse:
            self.visit(stmt)

    def visit_AsyncFor(self, node: ast.AsyncFor):
        self.visit(node.iter)
        self._bind_for_target(node.target, node.iter)
        self.visit(node.target)
        for stmt in node.body:
            self.visit(stmt)
        for stmt in node.orelse:
            self.visit(stmt)

    def visit_Match(self, node: ast.Match):
        self.visit(node.subject)
        for case in node.cases:
            bound_names: Set[str] = set()
            self._collect_pattern_names(case.pattern, bound_names)
            for nm in bound_names:
                tgt = ast.Name(id=nm, ctx=ast.Store())
                self._check_forbidden_target_name(tgt, getattr(case.pattern, "lineno", node.lineno))
                self._invalidate_target(tgt)
            self._bind_match_pattern(case.pattern, node.subject)
            self.visit(case.pattern)
            if case.guard is not None:
                self.visit(case.guard)
            for stmt in case.body:
                self.visit(stmt)

    def visit_MatchAs(self, node: ast.MatchAs):
        if node.name:
            self._check_forbidden_target_name(ast.Name(id=node.name, ctx=ast.Store()), node.lineno)
        self.generic_visit(node)

    def visit_MatchStar(self, node: ast.MatchStar):
        if node.name:
            self._check_forbidden_target_name(ast.Name(id=node.name, ctx=ast.Store()), node.lineno)
        self.generic_visit(node)

    def visit_MatchMapping(self, node: ast.MatchMapping):
        if node.rest:
            self._check_forbidden_target_name(ast.Name(id=node.rest, ctx=ast.Store()), node.lineno)
        self.generic_visit(node)

    _SAFE_COMPARE_TYPE_NAMES = frozenset({
        "int", "str", "float", "bool", "list", "dict", "set", "tuple",
        "bytes", "bytearray", "complex", "frozenset", "object", "type", "None",
    })

    def _is_safe_one_arg_type_call(self, expr: ast.AST) -> bool:
        return (
            isinstance(expr, ast.Call)
            and self._resolves_to_builtin_type(expr.func)
            and len(expr.args) == 1
            and not expr.keywords
            and not isinstance(expr.args[0], ast.Starred)
            and not self._is_path_or_os_expr(expr.args[0])
            and not self._is_path_instance_expr(expr.args[0])
        )

    def _is_direct_type_ref(self, expr: ast.AST) -> bool:
        return (
            isinstance(expr, ast.Name)
            and expr.id == "type"
            and "type" not in self._assigned_names
            and "type" not in self.aliases
        )

    def _is_safe_bitor_type_comparator(self, node: ast.AST) -> bool:
        if isinstance(node, ast.Constant) and node.value is None:
            return True
        if isinstance(node, ast.Name):
            return (
                node.id in self._SAFE_COMPARE_TYPE_NAMES
                and node.id not in self._assigned_names
                and node.id not in self.aliases
            )
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
            return (
                self._is_safe_bitor_type_comparator(node.left)
                and self._is_safe_bitor_type_comparator(node.right)
            )
        return False

    def _is_safe_type_comparator(self, node: ast.AST) -> bool:
        if isinstance(node, ast.Constant) and node.value is None:
            return True
        if isinstance(node, ast.Name):
            return (
                node.id in self._SAFE_COMPARE_TYPE_NAMES
                and node.id not in self._assigned_names
                and node.id not in self.aliases
            )
        if isinstance(node, ast.Call):
            return self._is_safe_one_arg_type_call(node)
        if isinstance(node, (ast.Tuple, ast.List, ast.Set)):
            return (
                not any(isinstance(e, ast.Starred) for e in node.elts)
                and all(self._is_safe_type_comparator(e) for e in node.elts)
            )
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
            return self._is_safe_bitor_type_comparator(node)
        return False

    def _mark_safe_type_comparator(self, node: ast.AST):
        if isinstance(node, ast.Name):
            self._allowed_type_ref_nodes.add(id(node))
        elif self._is_safe_one_arg_type_call(node):
            self._allowed_type_call_nodes.add(id(node))
        elif isinstance(node, (ast.Tuple, ast.List, ast.Set)):
            for elt in node.elts:
                self._mark_safe_type_comparator(elt)
        elif isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
            self._mark_safe_type_comparator(node.left)
            self._mark_safe_type_comparator(node.right)

    def visit_Compare(self, node: ast.Compare):
        exprs = [node.left] + list(node.comparators)
        if all(
            isinstance(op, (ast.Is, ast.IsNot, ast.Eq, ast.NotEq, ast.In, ast.NotIn))
            for op in node.ops
        ):
            if all(isinstance(op, (ast.Is, ast.IsNot)) for op in node.ops):
                for expr in exprs:
                    if self._is_safe_one_arg_type_call(expr):
                        self._allowed_type_call_nodes.add(id(expr))
                    elif self._is_direct_type_ref(expr):
                        self._allowed_type_ref_nodes.add(id(expr))
            else:
                type_call_indices = [
                    i for i, e in enumerate(exprs) if self._is_safe_one_arg_type_call(e)
                ]
                if type_call_indices:
                    others_safe = all(
                        self._is_safe_type_comparator(e)
                        for i, e in enumerate(exprs)
                        if i not in type_call_indices
                    )
                    if others_safe:
                        for i, op in enumerate(node.ops):
                            if isinstance(op, (ast.In, ast.NotIn)) and (i + 1) in type_call_indices:
                                others_safe = False
                                break
                    if others_safe:
                        for i in type_call_indices:
                            self._allowed_type_call_nodes.add(id(exprs[i]))
                        for i, e in enumerate(exprs):
                            if i not in type_call_indices:
                                self._mark_safe_type_comparator(e)
        self.generic_visit(node)

    def _bind_taint_target(
        self,
        target: ast.AST,
        *,
        is_builtin_type: bool = False,
        is_type: bool = False,
        is_path: bool = False,
        user_cls: Optional[str] = None,
        invalidate: bool = True,
    ):
        if invalidate:
            self._invalidate_target(target)
        if isinstance(target, ast.Name):
            name = target.id
            if is_builtin_type:
                self.aliases[name] = "builtins.type"
                self._builtin_type_containers.add(name)
            elif is_type:
                self.aliases[name] = "__type_call__"
                self._type_containers.add(name)
            elif is_path:
                self.aliases[name] = "pathlib.Path"
                self._path_containers.add(name)
            elif user_cls:
                self.aliases[name] = user_cls
        elif isinstance(target, ast.Attribute):
            keys = self._attr_key_candidates(target)
            for k in keys:
                if is_builtin_type:
                    self._builtin_type_containers.add(k)
                    self.aliases[k] = "builtins.type"
                elif is_type:
                    self._type_containers.add(k)
                    self.aliases[k] = "__type_call__"
                elif is_path:
                    self._path_containers.add(k)
                    self.aliases[k] = "pathlib.Path"
                elif user_cls:
                    self.aliases[k] = user_cls
        elif isinstance(target, (ast.Tuple, ast.List)):
            for elt in target.elts:
                self._bind_taint_target(
                    elt,
                    is_builtin_type=is_builtin_type,
                    is_type=is_type,
                    is_path=is_path,
                    user_cls=user_cls,
                    invalidate=False,
                )
        elif isinstance(target, ast.Starred):
            self._bind_taint_target(
                target.value,
                is_builtin_type=is_builtin_type,
                is_type=is_type,
                is_path=is_path,
                user_cls=user_cls,
                invalidate=False,
            )

    def _bind_with_item(self, item: ast.withitem, is_async: bool = False, invalidate: bool = True):
        if item.optional_vars is None:
            return
        if invalidate:
            self._invalidate_target(item.optional_vars)
        enter_name = "__aenter__" if is_async else "__enter__"
        ctx_cls = self._resolve_user_class_expr(item.context_expr)
        if ctx_cls:
            enter_qual = f"{ctx_cls}.{enter_name}"
            if enter_qual in self._path_returning_funcs:
                self._bind_taint_target(item.optional_vars, is_path=True, invalidate=False)
                return
            if enter_qual in self._type_returning_funcs:
                self._bind_taint_target(item.optional_vars, is_type=True, invalidate=False)
                return
            ret_cls = self._class_returning_funcs.get(enter_qual)
            if ret_cls:
                self._bind_taint_target(item.optional_vars, user_cls=ret_cls, invalidate=False)
                return

    def visit_With(self, node: ast.With):
        for item in node.items:
            self.visit(item.context_expr)
            self._bind_with_item(item, is_async=False, invalidate=True)
            if item.optional_vars is not None:
                self.visit(item.optional_vars)
        for stmt in node.body:
            self.visit(stmt)

    def visit_AsyncWith(self, node: ast.AsyncWith):
        for item in node.items:
            self.visit(item.context_expr)
            self._bind_with_item(item, is_async=True, invalidate=True)
            if item.optional_vars is not None:
                self.visit(item.optional_vars)
        for stmt in node.body:
            self.visit(stmt)

    def visit_ExceptHandler(self, node: ast.ExceptHandler):
        self._mark_type_expr_nodes(node.type)
        if node.name:
            tgt = ast.Name(id=node.name, ctx=ast.Store())
            self._check_forbidden_target_name(tgt, node.lineno)
            self._invalidate_target(tgt)
        self.generic_visit(node)

    def _invalidate_function_args(self, args: ast.arguments):
        for a in list(args.posonlyargs) + list(args.args) + list(args.kwonlyargs):
            self._invalidate_target(ast.Name(id=a.arg, ctx=ast.Store()))
        if args.vararg:
            self._invalidate_target(ast.Name(id=args.vararg.arg, ctx=ast.Store()))
        if args.kwarg:
            self._invalidate_target(ast.Name(id=args.kwarg.arg, ctx=ast.Store()))

    def _snapshot_default_bindings(self, args: ast.arguments) -> Dict[str, Tuple[bool, bool, bool, Optional[str], Optional[str], Optional[str]]]:
        pairs: List[Tuple[str, ast.AST]] = []
        pos_params = list(args.posonlyargs) + list(args.args)
        if args.defaults:
            offset = len(pos_params) - len(args.defaults)
            for param, default_node in zip(pos_params[offset:], args.defaults):
                if default_node is not None:
                    pairs.append((param.arg, default_node))
        for param, default_node in zip(args.kwonlyargs, args.kw_defaults):
            if default_node is not None:
                pairs.append((param.arg, default_node))
        snap: Dict[str, Tuple[bool, bool, bool, Optional[str], Optional[str], Optional[str]]] = {}
        for arg_name, d_node in pairs:
            while isinstance(d_node, ast.NamedExpr):
                d_node = d_node.value
            is_btype = self._resolves_to_builtin_type(d_node)
            is_type = self._is_type_expr(d_node)
            is_path = self._is_path_instance_expr(d_node) or self._is_path_or_os_expr(d_node)
            cls_ret = self._resolve_user_class_expr(d_node)
            s_val = self._resolve_str_expr(d_node)
            rhs_alias: Optional[str] = None
            if isinstance(d_node, (ast.Name, ast.Attribute)):
                rhs_alias = self._resolve_aliased_name(d_node)
            snap[arg_name] = (is_btype, is_type, is_path, cls_ret, s_val, rhs_alias)
        return snap

    def _apply_default_bindings(self, snap: Dict[str, Tuple[bool, bool, bool, Optional[str], Optional[str], Optional[str]]]):
        for arg_name, (is_btype, is_type, is_path, cls_ret, s_val, rhs_alias) in snap.items():
            if is_btype:
                self.aliases[arg_name] = "builtins.type"
                self._builtin_type_containers.add(arg_name)
            elif is_type:
                self.aliases[arg_name] = "__type_call__"
                self._type_containers.add(arg_name)
            elif is_path:
                self.aliases[arg_name] = "pathlib.Path"
                self._path_containers.add(arg_name)
            elif cls_ret:
                self.aliases[arg_name] = cls_ret
            elif rhs_alias:
                self.aliases[arg_name] = rhs_alias
            if s_val is not None and len(s_val) <= 8192:
                self._str_consts[arg_name] = s_val

    def _mark_function_annotations(self, node: ast.AST):
        args = getattr(node, "args", None)
        if args is not None:
            for a in list(args.posonlyargs) + list(args.args) + list(args.kwonlyargs):
                self._mark_type_expr_nodes(a.annotation)
            if args.vararg:
                self._mark_type_expr_nodes(args.vararg.annotation)
            if args.kwarg:
                self._mark_type_expr_nodes(args.kwarg.annotation)
        self._mark_type_expr_nodes(getattr(node, "returns", None))
        for tp in getattr(node, "type_params", ()) or ():
            self._mark_type_expr_nodes(getattr(tp, "bound", None))
            self._mark_type_expr_nodes(getattr(tp, "default_value", None))

    def _visit_func_def(self, node: ast.AST):
        if getattr(node, "name", "") == "__mro_entries__":
            self._add_violation(
                f"Forbidden dunder method definition: {node.name} at line {node.lineno}"
            )
        default_bindings = self._snapshot_default_bindings(node.args)
        saved_aliases = self.aliases.copy()
        saved_str = self._str_consts.copy()
        saved_type_c = self._type_containers.copy()
        saved_path_c = self._path_containers.copy()
        saved_btype_c = self._builtin_type_containers.copy()
        saved_path_cls = self._path_class_names.copy()
        saved_imp = self._imported_modules.copy()
        saved_cls_stack = self._class_stack
        self._class_stack = []
        try:
            self._invalidate_function_args(node.args)
            self._apply_default_bindings(default_bindings)
            if saved_cls_stack:
                dec_names = {self._resolve_name(d) for d in getattr(node, "decorator_list", ())}
                if "staticmethod" not in dec_names and "builtins.staticmethod" not in dec_names:
                    pos = list(node.args.posonlyargs) + list(node.args.args)
                    if pos and pos[0].arg not in default_bindings:
                        self.aliases[pos[0].arg] = saved_cls_stack[-1]
            self._mark_function_annotations(node)
            self.generic_visit(node)
        finally:
            self.aliases = saved_aliases
            self._str_consts = saved_str
            self._type_containers = saved_type_c
            self._path_containers = saved_path_c
            self._builtin_type_containers = saved_btype_c
            self._path_class_names = saved_path_cls
            self._imported_modules = saved_imp
            self._class_stack = saved_cls_stack

    def visit_FunctionDef(self, node: ast.FunctionDef):
        self._visit_func_def(node)

    def visit_AsyncFunctionDef(self, node: ast.AsyncFunctionDef):
        self._visit_func_def(node)

    def visit_Lambda(self, node: ast.Lambda):
        default_bindings = self._snapshot_default_bindings(node.args)
        saved_aliases = self.aliases.copy()
        saved_str = self._str_consts.copy()
        saved_type_c = self._type_containers.copy()
        saved_path_c = self._path_containers.copy()
        saved_btype_c = self._builtin_type_containers.copy()
        saved_path_cls = self._path_class_names.copy()
        saved_imp = self._imported_modules.copy()
        try:
            self._invalidate_function_args(node.args)
            self._apply_default_bindings(default_bindings)
            self.generic_visit(node)
        finally:
            self.aliases = saved_aliases
            self._str_consts = saved_str
            self._type_containers = saved_type_c
            self._path_containers = saved_path_c
            self._builtin_type_containers = saved_btype_c
            self._path_class_names = saved_path_cls
            self._imported_modules = saved_imp

    def visit_ClassDef(self, node: ast.ClassDef):
        if node.name == "__mro_entries__":
            self._check_forbidden_target_name(ast.Name(id=node.name, ctx=ast.Store()), node.lineno)
        for kw in getattr(node, "keywords", ()) or ():
            if kw.arg == "metaclass" or kw.arg is None:
                self._add_violation(
                    f"Forbidden metaclass keyword in class {node.name} at line {node.lineno}"
                )
        for tp in getattr(node, "type_params", ()) or ():
            self._mark_type_expr_nodes(getattr(tp, "bound", None))
            self._mark_type_expr_nodes(getattr(tp, "default_value", None))
        self._class_stack.append(node.name)
        try:
            self.generic_visit(node)
        finally:
            self._class_stack.pop()

    def visit_TypeAlias(self, node: ast.AST):
        self._mark_type_expr_nodes(getattr(node, "value", None))
        for tp in getattr(node, "type_params", ()) or ():
            self._mark_type_expr_nodes(getattr(tp, "bound", None))
            self._mark_type_expr_nodes(getattr(tp, "default_value", None))
        self.generic_visit(node)

    def _invalidate_comprehensions(self, generators: List[ast.comprehension]):
        for comp in generators:
            self._invalidate_target(comp.target)

    def _visit_comprehension_node(self, node: ast.AST, *value_fields: str):
        generators = getattr(node, "generators", ())
        for comp in generators:
            self.visit(comp.iter)
        saved_aliases = self.aliases.copy()
        saved_str = self._str_consts.copy()
        saved_type_c = self._type_containers.copy()
        saved_path_c = self._path_containers.copy()
        saved_btype_c = self._builtin_type_containers.copy()
        saved_path_cls = self._path_class_names.copy()
        saved_imp = self._imported_modules.copy()
        try:
            for comp in generators:
                self._bind_for_target(comp.target, comp.iter)
                self.visit(comp.target)
                for cond in comp.ifs:
                    self.visit(cond)
            for field in value_fields:
                self.visit(getattr(node, field))
        finally:
            self.aliases = saved_aliases
            self._str_consts = saved_str
            self._type_containers = saved_type_c
            self._path_containers = saved_path_c
            self._builtin_type_containers = saved_btype_c
            self._path_class_names = saved_path_cls
            self._imported_modules = saved_imp

    def visit_ListComp(self, node: ast.ListComp):
        self._visit_comprehension_node(node, "elt")

    def visit_SetComp(self, node: ast.SetComp):
        self._visit_comprehension_node(node, "elt")

    def visit_DictComp(self, node: ast.DictComp):
        self._visit_comprehension_node(node, "key", "value")

    def visit_GeneratorExp(self, node: ast.GeneratorExp):
        self._visit_comprehension_node(node, "elt")

    def visit_Subscript(self, node: ast.Subscript):
        if isinstance(node.value, ast.Call):
            callee = self._resolve_name(node.value.func)
            if callee:
                resolved_callee = self.aliases.get(callee, callee)
                if resolved_callee in (
                    "globals",
                    "locals",
                    "vars",
                    "builtins.globals",
                    "builtins.locals",
                    "builtins.vars",
                ):
                    self._add_violation(
                        f"Forbidden namespace subscript access via {resolved_callee}() at line {node.lineno}"
                    )
        folded = self._resolve_str_expr(node)
        if folded is not None:
            self._check_string_value(folded, node.lineno)
        self.generic_visit(node)

    def visit_MatchClass(self, node: ast.MatchClass):
        for attr in node.kwd_attrs:
            if (
                attr in self.forbidden_dynamic_attrs
                or attr in self.FORBIDDEN_UNCONDITIONAL_ATTRS
                or attr in self.FORBIDDEN_METHOD_NAMES
                or attr.startswith("_")
            ):
                self._add_violation(
                    f"Forbidden class pattern attribute access '{attr}' at line {node.lineno}"
                )
        self.generic_visit(node)

    _PATH_OR_OS_BASES = frozenset({
        "Path",
        "PurePath",
        "PosixPath",
        "WindowsPath",
        "PurePosixPath",
        "PureWindowsPath",
        "os",
        "pathlib",
        "shutil",
        "pathlib.Path",
        "pathlib.PurePath",
        "pathlib.PosixPath",
        "pathlib.WindowsPath",
        "pathlib.PurePosixPath",
        "pathlib.PureWindowsPath",
    })
    _PATH_CLASS_FULL_NAMES = frozenset({
        "pathlib.Path",
        "pathlib.PurePath",
        "pathlib.PosixPath",
        "pathlib.WindowsPath",
        "pathlib.PurePosixPath",
        "pathlib.PureWindowsPath",
    })
    _PATH_CONSTRUCTORS = frozenset({
        "Path",
        "PurePath",
        "PosixPath",
        "WindowsPath",
        "PurePosixPath",
        "PureWindowsPath",
    })
    _PATH_RETURNING_METHODS = frozenset({
        "resolve",
        "absolute",
        "expanduser",
        "joinpath",
        "with_name",
        "with_stem",
        "with_suffix",
        "with_segments",
        "relative_to",
        "from_uri",
        "home",
        "cwd",
    })

    _CONTAINER_PASSTHROUGH_FUNCS = frozenset({
        "next",
        "list",
        "tuple",
        "set",
        "frozenset",
        "iter",
        "reversed",
        "sorted",
        "dict",
        "builtins.next",
        "builtins.list",
        "builtins.tuple",
        "builtins.set",
        "builtins.frozenset",
        "builtins.iter",
        "builtins.reversed",
        "builtins.sorted",
        "builtins.dict",
    })

    def _eval_comprehension_predicate(self, node: ast.AST, pred: Callable[[ast.AST], bool]) -> bool:
        saved_aliases = self.aliases.copy()
        saved_str = self._str_consts.copy()
        saved_type_c = self._type_containers.copy()
        saved_path_c = self._path_containers.copy()
        saved_btype_c = self._builtin_type_containers.copy()
        saved_path_cls = self._path_class_names.copy()
        saved_imp = self._imported_modules.copy()
        try:
            for comp in getattr(node, "generators", ()):
                self._bind_for_target(comp.target, comp.iter)
            if isinstance(node, ast.DictComp):
                return pred(node.value)
            return pred(getattr(node, "elt", node))
        finally:
            self.aliases = saved_aliases
            self._str_consts = saved_str
            self._type_containers = saved_type_c
            self._path_containers = saved_path_c
            self._builtin_type_containers = saved_btype_c
            self._path_class_names = saved_path_cls
            self._imported_modules = saved_imp

    _CONTAINER_ACCESS_METHODS = frozenset({
        "get", "pop", "setdefault", "copy", "values", "items",
    })

    def _resolve_user_class_expr(self, node: ast.AST) -> Optional[str]:
        if isinstance(node, ast.NamedExpr):
            return self._resolve_user_class_expr(node.value)
        if isinstance(node, ast.Name):
            resolved = self.aliases.get(node.id, node.id)
            if resolved in self._known_class_names:
                return resolved
            return None
        if isinstance(node, ast.Attribute):
            for k in self._attr_key_candidates(node):
                cls_name = self._attr_class_map.get(k) or self.aliases.get(k)
                if cls_name in self._known_class_names:
                    return cls_name
            return None
        if isinstance(node, ast.Call):
            fn = self._resolve_name(node.func)
            if fn:
                parts = fn.split(".")
                root = self.aliases.get(parts[0], parts[0])
                full = ".".join([root] + parts[1:]) if len(parts) > 1 else root
                if full in self._known_class_names:
                    return full
                if fn in self._known_class_names:
                    return fn
                if full in self._class_returning_funcs:
                    return self._class_returning_funcs[full]
                if fn in self._class_returning_funcs:
                    return self._class_returning_funcs[fn]
                if full in self._CONTAINER_PASSTHROUGH_FUNCS:
                    for a in node.args:
                        c = self._resolve_user_class_expr(a)
                        if c:
                            return c
            if isinstance(node.func, ast.Attribute):
                recv_cls = self._resolve_user_class_expr(node.func.value)
                if recv_cls and f"{recv_cls}.{node.func.attr}" in self._class_returning_funcs:
                    return self._class_returning_funcs[f"{recv_cls}.{node.func.attr}"]
                if node.func.attr in self._CONTAINER_ACCESS_METHODS:
                    c = self._resolve_user_class_expr(node.func.value)
                    if c:
                        return c
                    for a in node.args:
                        c = self._resolve_user_class_expr(a)
                        if c:
                            return c
                    for kw in node.keywords:
                        c = self._resolve_user_class_expr(kw.value)
                        if c:
                            return c
            return None
        if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
            for elt in node.elts:
                c = self._resolve_user_class_expr(elt)
                if c:
                    return c
            return None
        if isinstance(node, ast.Dict):
            for v in node.values:
                if v is not None:
                    c = self._resolve_user_class_expr(v)
                    if c:
                        return c
            return None
        if isinstance(node, (ast.ListComp, ast.SetComp, ast.GeneratorExp)):
            return self._resolve_user_class_expr(node.elt)
        if isinstance(node, ast.DictComp):
            return self._resolve_user_class_expr(node.value)
        if isinstance(node, ast.Subscript):
            return self._resolve_user_class_expr(node.value)
        if isinstance(node, ast.IfExp):
            return self._resolve_user_class_expr(node.body) or self._resolve_user_class_expr(node.orelse)
        if isinstance(node, ast.BoolOp):
            for v in node.values:
                c = self._resolve_user_class_expr(v)
                if c:
                    return c
            return None
        if isinstance(node, ast.Starred):
            return self._resolve_user_class_expr(node.value)
        return None

    def _resolves_to_builtin_type(self, node: ast.AST) -> bool:
        if isinstance(node, ast.NamedExpr):
            return self._resolves_to_builtin_type(node.value)
        if isinstance(node, ast.Name):
            if node.id in self._builtin_type_containers:
                return True
            return self.aliases.get(node.id, node.id) in ("type", "builtins.type")
        if isinstance(node, ast.Attribute):
            for k in self._attr_key_candidates(node):
                if (
                    k in self._builtin_type_containers
                    or k in self._attr_builtin_type_keys
                    or k in ("type", "builtins.type")
                    or self.aliases.get(k) in ("type", "builtins.type")
                ):
                    return True
            return False
        if isinstance(node, ast.Call):
            fn = self._resolve_name(node.func)
            if fn:
                parts = fn.split(".")
                root = self.aliases.get(parts[0], parts[0])
                full = ".".join([root] + parts[1:]) if len(parts) > 1 else root
                if full in self._CONTAINER_PASSTHROUGH_FUNCS:
                    return any(self._resolves_to_builtin_type(a) for a in node.args)
            if isinstance(node.func, ast.Attribute) and node.func.attr in self._CONTAINER_ACCESS_METHODS:
                if (
                    self._resolves_to_builtin_type(node.func.value)
                    or any(self._resolves_to_builtin_type(a) for a in node.args)
                    or any(self._resolves_to_builtin_type(kw.value) for kw in node.keywords)
                ):
                    return True
            return False
        if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
            return any(self._resolves_to_builtin_type(e) for e in node.elts)
        if isinstance(node, ast.Dict):
            return any(self._resolves_to_builtin_type(v) for v in node.values)
        if isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            return self._eval_comprehension_predicate(node, self._resolves_to_builtin_type)
        if isinstance(node, ast.Subscript):
            return self._resolves_to_builtin_type(node.value)
        if isinstance(node, ast.IfExp):
            return self._resolves_to_builtin_type(node.body) or self._resolves_to_builtin_type(node.orelse)
        if isinstance(node, ast.BoolOp):
            return any(self._resolves_to_builtin_type(v) for v in node.values)
        if isinstance(node, ast.Starred):
            return self._resolves_to_builtin_type(node.value)
        return False

    def _is_type_expr(self, node: ast.AST) -> bool:
        if isinstance(node, ast.NamedExpr):
            return self._is_type_expr(node.value)
        if isinstance(node, ast.Call):
            if self._resolves_to_builtin_type(node.func):
                return True
            fn = self._resolve_name(node.func)
            if fn:
                parts = fn.split(".")
                root = self.aliases.get(parts[0], parts[0])
                full = ".".join([root] + parts[1:]) if len(parts) > 1 else root
                if full in self._type_returning_funcs or fn in self._type_returning_funcs:
                    return True
                if full in self._CONTAINER_PASSTHROUGH_FUNCS:
                    return any(self._is_type_expr(a) for a in node.args)
            if isinstance(node.func, ast.Attribute):
                recv_cls = self._resolve_user_class_expr(node.func.value)
                if recv_cls and f"{recv_cls}.{node.func.attr}" in self._type_returning_funcs:
                    return True
                if node.func.attr in self._CONTAINER_ACCESS_METHODS:
                    if (
                        self._is_type_expr(node.func.value)
                        or any(self._is_type_expr(a) for a in node.args)
                        or any(self._is_type_expr(kw.value) for kw in node.keywords)
                    ):
                        return True
            return False
        if isinstance(node, ast.Name):
            if node.id in self._type_containers or node.id in self._builtin_type_containers:
                return True
            resolved = self.aliases.get(node.id, node.id)
            return resolved in ("__type_call__", "type", "builtins.type")
        if isinstance(node, ast.Attribute):
            for k in self._attr_key_candidates(node):
                if (
                    k in self._type_containers
                    or k in self._builtin_type_containers
                    or k in self._attr_type_keys
                    or k in self._attr_builtin_type_keys
                    or k in ("type", "builtins.type")
                    or self.aliases.get(k) in ("__type_call__", "type", "builtins.type")
                ):
                    return True
            return False
        if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
            return any(self._is_type_expr(e) for e in node.elts)
        if isinstance(node, ast.Dict):
            return any(self._is_type_expr(v) for v in node.values)
        if isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            return self._eval_comprehension_predicate(node, self._is_type_expr)
        if isinstance(node, ast.Subscript):
            return self._is_type_expr(node.value)
        if isinstance(node, ast.IfExp):
            return self._is_type_expr(node.body) or self._is_type_expr(node.orelse)
        if isinstance(node, ast.BoolOp):
            return any(self._is_type_expr(v) for v in node.values)
        if isinstance(node, ast.Starred):
            return self._is_type_expr(node.value)
        return False

    def _is_path_type_call(self, node: ast.AST) -> bool:
        if isinstance(node, ast.NamedExpr):
            return self._is_path_type_call(node.value)
        if isinstance(node, ast.Call):
            if (
                self._resolves_to_builtin_type(node.func)
                and len(node.args) == 1
                and not node.keywords
                and self._is_path_or_os_expr(node.args[0])
            ):
                return True
            fn = self._resolve_name(node.func)
            if fn:
                parts = fn.split(".")
                root = self.aliases.get(parts[0], parts[0])
                full = ".".join([root] + parts[1:]) if len(parts) > 1 else root
                if full in self._CONTAINER_PASSTHROUGH_FUNCS:
                    return any(self._is_path_type_call(a) for a in node.args)
            if isinstance(node.func, ast.Attribute) and node.func.attr in self._CONTAINER_ACCESS_METHODS:
                if (
                    self._is_path_type_call(node.func.value)
                    or any(self._is_path_type_call(a) for a in node.args)
                    or any(self._is_path_type_call(kw.value) for kw in node.keywords)
                ):
                    return True
            return False
        if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
            return any(self._is_path_type_call(e) for e in node.elts)
        if isinstance(node, ast.Dict):
            return any(self._is_path_type_call(v) for v in node.values)
        if isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            return self._eval_comprehension_predicate(node, self._is_path_type_call)
        if isinstance(node, ast.Subscript):
            return self._is_path_type_call(node.value)
        if isinstance(node, ast.IfExp):
            return self._is_path_type_call(node.body) or self._is_path_type_call(node.orelse)
        if isinstance(node, ast.BoolOp):
            return any(self._is_path_type_call(v) for v in node.values)
        if isinstance(node, ast.Starred):
            return self._is_path_type_call(node.value)
        return False

    def _is_path_or_os_expr(self, node: ast.AST) -> bool:
        if isinstance(node, ast.NamedExpr):
            return self._is_path_or_os_expr(node.value)
        if isinstance(node, ast.Name):
            if node.id in self._path_containers:
                return True
            resolved = self.aliases.get(node.id, node.id)
            return node.id in self._PATH_OR_OS_BASES or resolved in self._PATH_OR_OS_BASES
        if isinstance(node, ast.Attribute):
            for k in self._attr_key_candidates(node):
                if (
                    k in self._path_containers
                    or k in self._attr_path_keys
                    or k in self._PATH_OR_OS_BASES
                    or self.aliases.get(k) in self._PATH_OR_OS_BASES
                ):
                    return True
            if node.attr == "parent":
                return self._is_path_or_os_expr(node.value)
            return False
        if isinstance(node, ast.Call):
            fn = self._resolve_name(node.func)
            if fn:
                parts = fn.split(".")
                root = self.aliases.get(parts[0], parts[0])
                full = ".".join([root] + parts[1:]) if len(parts) > 1 else root
                if (
                    full in self._PATH_INSTANCE_BASES
                    or full in self._path_returning_funcs
                    or fn in self._path_returning_funcs
                    or (parts[-1] in self._PATH_CONSTRUCTORS and root in ("", "pathlib", *self._PATH_CONSTRUCTORS))
                    or (len(parts) >= 2 and parts[-1] in self._PATH_RETURNING_METHODS and root in self._PATH_OR_OS_BASES)
                ):
                    return True
                if full in self._CONTAINER_PASSTHROUGH_FUNCS:
                    return any(self._is_path_or_os_expr(a) for a in node.args)
                if isinstance(node.func, ast.Attribute):
                    recv_cls = self._resolve_user_class_expr(node.func.value)
                    if recv_cls and f"{recv_cls}.{node.func.attr}" in self._path_returning_funcs:
                        return True
                    if node.func.attr in self._PATH_RETURNING_METHODS:
                        return self._is_path_or_os_expr(node.func.value)
                    if node.func.attr in self._CONTAINER_ACCESS_METHODS and (
                        self._is_path_or_os_expr(node.func.value)
                        or any(self._is_path_or_os_expr(a) for a in node.args)
                        or any(self._is_path_or_os_expr(kw.value) for kw in node.keywords)
                    ):
                        return True
                if (
                    isinstance(node.func, ast.Attribute)
                    and parts[-1] in self._path_returning_methods
                    and parts[-1] not in self._BENIGN_BUILTIN_METHOD_NAMES
                    and self._resolve_str_expr(node.func.value) is None
                    and not isinstance(node.func.value, ast.Constant)
                ):
                    return True
            elif isinstance(node.func, ast.Attribute):
                recv_cls = self._resolve_user_class_expr(node.func.value)
                if recv_cls and f"{recv_cls}.{node.func.attr}" in self._path_returning_funcs:
                    return True
                if node.func.attr in self._CONTAINER_ACCESS_METHODS and (
                    self._is_path_or_os_expr(node.func.value)
                    or any(self._is_path_or_os_expr(a) for a in node.args)
                    or any(self._is_path_or_os_expr(kw.value) for kw in node.keywords)
                ):
                    return True
                if (
                    node.func.attr in self._path_returning_methods
                    and node.func.attr not in self._BENIGN_BUILTIN_METHOD_NAMES
                    and self._resolve_str_expr(node.func.value) is None
                    and not isinstance(node.func.value, ast.Constant)
                ):
                    return True
            return False
        if isinstance(node, ast.Subscript):
            if isinstance(node.value, ast.Attribute) and node.value.attr == "parents":
                return self._is_path_or_os_expr(node.value.value)
            return self._is_path_or_os_expr(node.value)
        if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
            return any(self._is_path_or_os_expr(elt) for elt in node.elts)
        if isinstance(node, ast.Dict):
            return any(self._is_path_or_os_expr(v) for v in node.values)
        if isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            return self._eval_comprehension_predicate(node, self._is_path_or_os_expr)
        if isinstance(node, ast.IfExp):
            return self._is_path_or_os_expr(node.body) or self._is_path_or_os_expr(node.orelse)
        if isinstance(node, ast.BoolOp):
            return any(self._is_path_or_os_expr(v) for v in node.values)
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
            return self._is_path_or_os_expr(node.left) or self._is_path_or_os_expr(node.right)
        if isinstance(node, ast.Starred):
            return self._is_path_or_os_expr(node.value)
        return False

    _PATH_INSTANCE_BASES = frozenset({
        "Path",
        "PurePath",
        "PosixPath",
        "WindowsPath",
        "PurePosixPath",
        "PureWindowsPath",
        "pathlib.Path",
        "pathlib.PurePath",
        "pathlib.PosixPath",
        "pathlib.WindowsPath",
        "pathlib.PurePosixPath",
        "pathlib.PureWindowsPath",
    })

    def _is_path_instance_expr(self, node: ast.AST) -> bool:
        if isinstance(node, ast.NamedExpr):
            return self._is_path_instance_expr(node.value)
        if isinstance(node, ast.Name):
            if node.id in self._path_containers:
                return True
            resolved = self.aliases.get(node.id, node.id)
            return node.id in self._PATH_INSTANCE_BASES or resolved in self._PATH_INSTANCE_BASES
        if isinstance(node, ast.Attribute):
            for k in self._attr_key_candidates(node):
                if (
                    k in self._path_containers
                    or k in self._attr_path_keys
                    or k in self._PATH_INSTANCE_BASES
                    or self.aliases.get(k) in self._PATH_INSTANCE_BASES
                ):
                    return True
            if node.attr == "parent":
                return self._is_path_instance_expr(node.value)
            return False
        if isinstance(node, ast.Call):
            fn = self._resolve_name(node.func)
            if fn:
                parts = fn.split(".")
                root = self.aliases.get(parts[0], parts[0])
                full = ".".join([root] + parts[1:]) if len(parts) > 1 else root
                if (
                    full in self._PATH_INSTANCE_BASES
                    or full in self._path_returning_funcs
                    or fn in self._path_returning_funcs
                    or (parts[-1] in self._PATH_CONSTRUCTORS and root in ("", "pathlib", *self._PATH_CONSTRUCTORS))
                    or (len(parts) >= 2 and parts[-1] in self._PATH_RETURNING_METHODS and root in self._PATH_INSTANCE_BASES)
                ):
                    return True
                if full in self._CONTAINER_PASSTHROUGH_FUNCS:
                    return any(self._is_path_instance_expr(a) for a in node.args)
                if isinstance(node.func, ast.Attribute):
                    recv_cls = self._resolve_user_class_expr(node.func.value)
                    if recv_cls and f"{recv_cls}.{node.func.attr}" in self._path_returning_funcs:
                        return True
                    if node.func.attr in self._PATH_RETURNING_METHODS:
                        return self._is_path_instance_expr(node.func.value)
                    if node.func.attr in self._CONTAINER_ACCESS_METHODS and (
                        self._is_path_instance_expr(node.func.value)
                        or any(self._is_path_instance_expr(a) for a in node.args)
                        or any(self._is_path_instance_expr(kw.value) for kw in node.keywords)
                    ):
                        return True
                if (
                    isinstance(node.func, ast.Attribute)
                    and parts[-1] in self._path_returning_methods
                    and parts[-1] not in self._BENIGN_BUILTIN_METHOD_NAMES
                    and self._resolve_str_expr(node.func.value) is None
                    and not isinstance(node.func.value, ast.Constant)
                ):
                    return True
            elif isinstance(node.func, ast.Attribute):
                recv_cls = self._resolve_user_class_expr(node.func.value)
                if recv_cls and f"{recv_cls}.{node.func.attr}" in self._path_returning_funcs:
                    return True
                if node.func.attr in self._CONTAINER_ACCESS_METHODS and (
                    self._is_path_instance_expr(node.func.value)
                    or any(self._is_path_instance_expr(a) for a in node.args)
                    or any(self._is_path_instance_expr(kw.value) for kw in node.keywords)
                ):
                    return True
                if (
                    node.func.attr in self._path_returning_methods
                    and node.func.attr not in self._BENIGN_BUILTIN_METHOD_NAMES
                    and self._resolve_str_expr(node.func.value) is None
                    and not isinstance(node.func.value, ast.Constant)
                ):
                    return True
            return False
        if isinstance(node, ast.Subscript):
            if isinstance(node.value, ast.Attribute) and node.value.attr == "parents":
                return self._is_path_instance_expr(node.value.value)
            return self._is_path_instance_expr(node.value)
        if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
            return any(self._is_path_instance_expr(elt) for elt in node.elts)
        if isinstance(node, ast.Dict):
            return any(self._is_path_instance_expr(v) for v in node.values)
        if isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            return self._eval_comprehension_predicate(node, self._is_path_instance_expr)
        if isinstance(node, ast.IfExp):
            return self._is_path_instance_expr(node.body) or self._is_path_instance_expr(node.orelse)
        if isinstance(node, ast.BoolOp):
            return any(self._is_path_instance_expr(v) for v in node.values)
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
            return self._is_path_instance_expr(node.left) or self._is_path_instance_expr(node.right)
        if isinstance(node, ast.Starred):
            return self._is_path_instance_expr(node.value)
        return False

    def _resolve_stdlib_module_base(self, node: ast.AST) -> Optional[str]:
        base_name = self._resolve_name(node)
        if not base_name:
            return None
        bparts = base_name.split(".")
        broot = self.aliases.get(bparts[0], bparts[0])
        allowed_mods = (
            self.ALLOWED_STDLIB_MODULES
            | self.ALLOWED_STDLIB_SUBMODULES
            | self._ALLOWED_STDLIB_EXTRA_SUBMODULES
        )
        if len(bparts) == 1:
            return broot
        full_candidate = ".".join([broot] + bparts[1:])
        if full_candidate in allowed_mods or broot in self.RESTRICTED_MODULE_ATTRS:
            return full_candidate
        cur = broot
        for part in bparts[1:]:
            if cur in allowed_mods:
                mod_obj = sys.modules.get(cur)
                if mod_obj is None:
                    try:
                        mod_obj = importlib.import_module(cur)
                    except Exception:
                        mod_obj = None
                if mod_obj is not None and hasattr(mod_obj, part):
                    val = getattr(mod_obj, part, None)
                    if isinstance(val, types.ModuleType) and getattr(val, "__name__", ""):
                        cur = val.__name__
                        continue
            cur = f"{cur}.{part}"
        return cur

    def visit_Attribute(self, node: ast.Attribute):
        self._attr_base_nodes.add(id(node.value))

        if node.attr in self.FORBIDDEN_UNCONDITIONAL_ATTRS:
            if node.attr in self.FORBIDDEN_REFLECTION_ATTRS:
                self._add_violation(f"Forbidden reflection attribute: {node.attr} at line {node.lineno}")
            elif node.attr in self.FORBIDDEN_SYS_ATTRS:
                self._add_violation(f"Forbidden sys introspection attribute: {node.attr} at line {node.lineno}")
            else:
                self._add_violation(f"Forbidden environment/credential access: {node.attr} at line {node.lineno}")

        if node.attr in self.FORBIDDEN_METHOD_NAMES:
            self._add_violation(f"Forbidden destructive filesystem/system method: .{node.attr}() at line {node.lineno}")

        if node.attr in self.FORBIDDEN_MODULE_REEXPORTS:
            self._add_violation(f"Forbidden module re-export attribute: .{node.attr} at line {node.lineno}")

        if node.attr == "open" and id(node) not in self._call_func_nodes:
            self._add_violation(f"Forbidden non-direct .open reference at line {node.lineno}")

        if (
            isinstance(node.ctx, ast.Load)
            and self._resolves_to_builtin_type(node)
            and id(node) not in self._call_func_nodes
            and id(node) not in self._allowed_type_ref_nodes
        ):
            self._add_violation(f"Forbidden non-direct .type reference at line {node.lineno}")

        base_name = self._resolve_name(node.value)
        full_base = self._resolve_stdlib_module_base(node.value)
        is_mod_base = bool(
            (base_name and base_name.split(".", 1)[0] in self._imported_modules)
            or (
                full_base
                and (
                    full_base in self.ALLOWED_STDLIB_MODULES
                    or full_base in self.ALLOWED_STDLIB_SUBMODULES
                    or full_base in self._ALLOWED_STDLIB_EXTRA_SUBMODULES
                    or full_base in self.RESTRICTED_MODULE_ATTRS
                )
            )
        )

        if is_mod_base and node.attr.startswith("_"):
            self._add_violation(
                f"Forbidden private module attribute: {full_base or base_name}.{node.attr} at line {node.lineno}"
            )
        elif full_base and self._is_forbidden_stdlib_reexport(full_base, node.attr):
            self._add_violation(
                f"Forbidden module re-export attribute: {full_base}.{node.attr} at line {node.lineno}"
            )

        if node.attr == "compile" and full_base != "re":
            self._add_violation(f"Forbidden .compile attribute access at line {node.lineno}")

        if node.attr == "copy":
            if self._is_path_or_os_expr(node.value):
                self._add_violation(f"Forbidden Path/os .copy() reference at line {node.lineno}")
            elif full_base != "copy" and id(node) not in self._call_func_nodes:
                self._add_violation(f"Forbidden non-direct .copy reference at line {node.lineno}")

        if node.attr == "replace":
            if self._is_path_or_os_expr(node.value) or self._is_type_expr(node.value):
                self._add_violation(f"Forbidden Path/os/type .replace() reference at line {node.lineno}")
            elif id(node) not in self._call_func_nodes:
                self._add_violation(f"Forbidden non-direct .replace reference at line {node.lineno}")

        if (
            full_base == "pathlib"
            and node.attr in self._PATH_CONSTRUCTORS
            and id(node) not in self._call_func_nodes
            and id(node) not in self._attr_base_nodes
            and id(node) not in self._allowed_type_ref_nodes
        ):
            self._add_violation(
                f"Forbidden bare Path class reference: {full_base}.{node.attr} at line {node.lineno}"
            )

        if node.attr in ("format", "format_map"):
            fmt_str = self._resolve_str_expr(node.value)
            if fmt_str is not None:
                self._inspect_format_string(fmt_str, node.attr, node.lineno)
            else:
                self._add_violation(
                    f"Forbidden non-constant format string in str.{node.attr}() at line {node.lineno}"
                )

        resolved = self._resolve_name(node)
        if resolved:
            parts = resolved.split(".")
            root_resolved = self.aliases.get(parts[0], parts[0])
            full_resolved = ".".join([root_resolved] + parts[1:]) if len(parts) > 1 else root_resolved
            if full_resolved == "os.environ" or full_resolved.startswith("os.environ."):
                self._add_violation(f"Forbidden environment/credential access: {full_resolved} at line {node.lineno}")
            elif any(
                full_resolved == f"sys.{a}" or full_resolved.startswith(f"sys.{a}.")
                for a in self.FORBIDDEN_SYS_ATTRS
            ):
                self._add_violation(f"Forbidden sys introspection attribute: {full_resolved} at line {node.lineno}")
            elif full_resolved in ("operator.attrgetter", "operator.methodcaller"):
                self._add_violation(f"Forbidden reflection helper: {full_resolved} at line {node.lineno}")
            elif any(full_resolved == f or full_resolved.startswith(f + ".") for f in self.forbidden_calls):
                self._add_violation(f"Forbidden system call: {full_resolved} at line {node.lineno}")
            elif not any(
                full_resolved == s or full_resolved.startswith(s + ".") for s in self.ALLOWED_STDLIB_SUBMODULES
            ) and any(
                full_resolved == m or full_resolved.startswith(m + ".") for m in self.forbidden_modules
            ):
                self._add_violation(f"Forbidden module call: {full_resolved} at line {node.lineno}")
            elif full_base in self.RESTRICTED_MODULE_ATTRS and node.attr not in self.RESTRICTED_MODULE_ATTRS[full_base]:
                self._add_violation(
                    f"Forbidden restricted module attribute: {full_base}.{node.attr} at line {node.lineno}"
                )
        elif full_base in self.RESTRICTED_MODULE_ATTRS and node.attr not in self.RESTRICTED_MODULE_ATTRS[full_base]:
            self._add_violation(
                f"Forbidden restricted module attribute: {full_base}.{node.attr} at line {node.lineno}"
            )
        self.generic_visit(node)

    def _check_string_value(self, val: str, lineno: int):
        if not val:
            return
        if self._SENSITIVE_PATH_RE.search(val):
            self._add_violation(
                f"Operational hazard / sensitive path access blocked at line {lineno}"
            )
        if self._HAZARD_CMD_RE.search(val):
            self._add_violation(
                f"Operational hazard / destructive or injection payload blocked at line {lineno}"
            )
        for match in self._URL_RE.findall(val):
            try:
                parsed = urllib.parse.urlparse(match)
                if parsed.username is not None or parsed.password is not None:
                    self._add_violation(f"URL userinfo credential blocked at line {lineno}")
                host = (parsed.hostname or "").lower()
                if host and host not in self._LOOPBACK_HOSTS:
                    self._add_violation(
                        f"Out-of-scope external URL blocked ({host}) at line {lineno}"
                    )
            except Exception:
                self._add_violation(f"Malformed URL blocked at line {lineno}")

    def _resolve_scalar_const(self, node: ast.AST, depth: int) -> Any:
        if depth > 12:
            return None
        s_val = self._resolve_str_expr(node, depth + 1)
        if s_val is not None:
            return s_val
        if isinstance(node, ast.Constant) and isinstance(node.value, (int, float, bool)):
            return node.value
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
            if isinstance(node.operand, ast.Constant) and isinstance(node.operand.value, (int, float)):
                return -node.operand.value
        return None

    def _resolve_slice_bound(self, node: Optional[ast.AST]) -> Tuple[bool, Optional[int]]:
        if node is None:
            return True, None
        if isinstance(node, ast.Constant) and isinstance(node.value, int) and not isinstance(node.value, bool):
            return True, node.value
        if (
            isinstance(node, ast.UnaryOp)
            and isinstance(node.op, ast.USub)
            and isinstance(node.operand, ast.Constant)
            and isinstance(node.operand.value, int)
            and not isinstance(node.operand.value, bool)
        ):
            return True, -node.operand.value
        return False, None

    def _resolve_str_expr(self, node: ast.AST, depth: int = 0) -> Optional[str]:
        if depth > 12:
            return None
        if isinstance(node, ast.NamedExpr):
            return self._resolve_str_expr(node.value, depth + 1)
        if isinstance(node, ast.Constant):
            if isinstance(node.value, str):
                return node.value if len(node.value) <= 8192 else node.value[:8192]
            if isinstance(node.value, (bytes, bytearray)):
                decoded = bytes(node.value).decode("utf-8", errors="replace")
                return decoded if len(decoded) <= 8192 else decoded[:8192]
            return None
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
            return self._str_consts.get(node.id)
        if isinstance(node, ast.BinOp):
            if isinstance(node.op, ast.Add):
                left = self._resolve_str_expr(node.left, depth + 1)
                right = self._resolve_str_expr(node.right, depth + 1)
                if left is not None and right is not None:
                    res = left + right
                    return res if len(res) <= 8192 else res[:8192]
            elif isinstance(node.op, ast.Mult):
                s_val = self._resolve_str_expr(node.left, depth + 1)
                n_node = node.right
                if s_val is None:
                    s_val = self._resolve_str_expr(node.right, depth + 1)
                    n_node = node.left
                if (
                    s_val is not None
                    and isinstance(n_node, ast.Constant)
                    and isinstance(n_node.value, int)
                    and not isinstance(n_node.value, bool)
                    and 0 <= n_node.value <= 256
                ):
                    res = s_val * n_node.value
                    return res if len(res) <= 8192 else res[:8192]
            elif isinstance(node.op, ast.Mod):
                fmt = self._resolve_str_expr(node.left, depth + 1)
                if fmt is not None:
                    try:
                        if isinstance(node.right, (ast.Tuple, ast.List)):
                            items = []
                            for elt in node.right.elts:
                                v = self._resolve_scalar_const(elt, depth + 1)
                                if v is None:
                                    return None
                                items.append(v)
                            res = fmt % tuple(items)
                            return res if len(res) <= 8192 else res[:8192]
                        elif isinstance(node.right, ast.Dict):
                            d = {}
                            for k_node, v_node in zip(node.right.keys, node.right.values):
                                if k_node is None:
                                    return None
                                kv = self._resolve_scalar_const(k_node, depth + 1)
                                vv = self._resolve_scalar_const(v_node, depth + 1)
                                if kv is None or vv is None:
                                    return None
                                d[kv] = vv
                            res = fmt % d
                            return res if len(res) <= 8192 else res[:8192]
                        else:
                            v = self._resolve_scalar_const(node.right, depth + 1)
                            if v is not None:
                                res = fmt % v
                                return res if len(res) <= 8192 else res[:8192]
                    except Exception:
                        return None
            return None
        if isinstance(node, ast.Subscript):
            base = self._resolve_str_expr(node.value, depth + 1)
            if base is None:
                return None
            if isinstance(node.slice, ast.Slice):
                ok1, lo = self._resolve_slice_bound(node.slice.lower)
                ok2, hi = self._resolve_slice_bound(node.slice.upper)
                ok3, st = self._resolve_slice_bound(node.slice.step)
                if ok1 and ok2 and ok3 and st != 0:
                    try:
                        return base[slice(lo, hi, st)]
                    except Exception:
                        return None
            else:
                ok_i, idx = self._resolve_slice_bound(node.slice)
                if ok_i and idx is not None:
                    try:
                        return base[idx]
                    except Exception:
                        return None
            return None
        if isinstance(node, ast.JoinedStr):
            parts: List[str] = []
            for v in node.values:
                if isinstance(v, ast.Constant) and isinstance(v.value, str):
                    parts.append(v.value)
                elif isinstance(v, ast.FormattedValue):
                    sv = self._resolve_scalar_const(v.value, depth + 1)
                    if sv is None:
                        return None
                    formatted = self._format_fstring_value(sv, v.conversion, v.format_spec, depth + 1)
                    if formatted is None:
                        return None
                    parts.append(formatted)
                else:
                    return None
            res = "".join(parts)
            return res if len(res) <= 8192 else res[:8192]
        if _TEMPLATE_STR_TYPE is not None and isinstance(node, _TEMPLATE_STR_TYPE):
            parts = []
            for v in node.values:
                if isinstance(v, ast.Constant) and isinstance(v.value, str):
                    parts.append(v.value)
                elif _INTERPOLATION_TYPE is not None and isinstance(v, _INTERPOLATION_TYPE):
                    sv = self._resolve_scalar_const(v.value, depth + 1)
                    if sv is None:
                        return None
                    formatted = self._format_fstring_value(
                        sv, v.conversion, getattr(v, "format_spec", None), depth + 1
                    )
                    if formatted is None:
                        return None
                    parts.append(formatted)
                else:
                    return None
            res = "".join(parts)
            return res if len(res) <= 8192 else res[:8192]
        if isinstance(node, ast.Call):
            if (
                isinstance(node.func, ast.Name)
                and node.func.id == "chr"
                and len(node.args) == 1
                and not node.keywords
                and isinstance(node.args[0], ast.Constant)
                and isinstance(node.args[0].value, int)
                and not isinstance(node.args[0].value, bool)
                and 0 <= node.args[0].value <= 0x10FFFF
            ):
                return chr(node.args[0].value)
            if (
                isinstance(node.func, ast.Name)
                and node.func.id == "bytearray"
                and len(node.args) == 1
                and not node.keywords
            ):
                if isinstance(node.args[0], ast.Constant) and isinstance(node.args[0].value, (bytes, bytearray)):
                    return bytes(node.args[0].value).decode("utf-8", errors="replace")
                if isinstance(node.args[0], (ast.List, ast.Tuple)):
                    raw_ints = []
                    for elt in node.args[0].elts:
                        if (
                            isinstance(elt, ast.Constant)
                            and isinstance(elt.value, int)
                            and not isinstance(elt.value, bool)
                            and 0 <= elt.value <= 255
                        ):
                            raw_ints.append(elt.value)
                        else:
                            return None
                    return bytes(raw_ints).decode("utf-8", errors="replace")
            if isinstance(node.func, ast.Attribute):
                if (
                    node.func.attr == "fromhex"
                    and isinstance(node.func.value, ast.Name)
                    and node.func.value.id in ("bytes", "bytearray")
                    and len(node.args) == 1
                    and not node.keywords
                ):
                    hex_str = self._resolve_str_expr(node.args[0], depth + 1)
                    if hex_str is not None:
                        try:
                            return bytes.fromhex(hex_str).decode("utf-8", errors="replace")
                        except Exception:
                            return None
                if node.func.attr == "join" and len(node.args) == 1 and not node.keywords:
                    sep = self._resolve_str_expr(node.func.value, depth + 1)
                    if sep is not None and isinstance(node.args[0], (ast.List, ast.Tuple)):
                        elems: List[str] = []
                        for elt in node.args[0].elts:
                            ev = self._resolve_str_expr(elt, depth + 1)
                            if ev is None:
                                return None
                            elems.append(ev)
                        res = sep.join(elems)
                        return res if len(res) <= 8192 else res[:8192]
                elif node.func.attr == "format":
                    if (
                        not any(isinstance(a, ast.Starred) for a in node.args)
                        and not any(kw.arg is None for kw in node.keywords)
                    ):
                        fmt = self._resolve_str_expr(node.func.value, depth + 1)
                        if fmt is not None:
                            f_args = []
                            for a in node.args:
                                av = self._resolve_scalar_const(a, depth + 1)
                                if av is None:
                                    return None
                                f_args.append(av)
                            f_kwargs = {}
                            for kw in node.keywords:
                                kv = self._resolve_scalar_const(kw.value, depth + 1)
                                if kv is None or kw.arg is None:
                                    return None
                                f_kwargs[kw.arg] = kv
                            try:
                                res = fmt.format(*f_args, **f_kwargs)
                                return res if len(res) <= 8192 else res[:8192]
                            except Exception:
                                return None
                elif node.func.attr == "decode" and not node.keywords and len(node.args) <= 2:
                    if isinstance(node.func.value, ast.Constant) and isinstance(node.func.value.value, (bytes, bytearray)):
                        return self._resolve_str_expr(node.func.value, depth + 1)
                    if isinstance(node.func.value, ast.Call):
                        inner = self._resolve_str_expr(node.func.value, depth + 1)
                        if inner is not None:
                            return inner
                    if (
                        isinstance(node.func.value, ast.Call)
                        and isinstance(node.func.value.func, ast.Name)
                        and node.func.value.func.id == "bytes"
                        and len(node.func.value.args) == 1
                        and isinstance(node.func.value.args[0], (ast.List, ast.Tuple))
                    ):
                        raw_ints = []
                        for elt in node.func.value.args[0].elts:
                            if (
                                isinstance(elt, ast.Constant)
                                and isinstance(elt.value, int)
                                and not isinstance(elt.value, bool)
                                and 0 <= elt.value <= 255
                            ):
                                raw_ints.append(elt.value)
                            else:
                                return None
                        return bytes(raw_ints).decode("utf-8", errors="replace")
        return None

    def _format_fstring_value(
        self,
        sv: Any,
        conversion: int,
        format_spec: Optional[ast.AST],
        depth: int,
    ) -> Optional[str]:
        if conversion == -1:
            val = sv
        elif conversion == 115:
            val = str(sv)
        elif conversion == 114:
            val = repr(sv)
        elif conversion == 97:
            val = ascii(sv)
        else:
            return None
        spec = ""
        if format_spec is not None:
            resolved_spec = self._resolve_str_expr(format_spec, depth + 1)
            if resolved_spec is None or len(resolved_spec) > 64:
                return None
            spec = resolved_spec
        try:
            res = format(val, spec)
            return res if len(res) <= 8192 else res[:8192]
        except Exception:
            return None

    def _fold_str_concat(self, node: ast.AST) -> Optional[str]:
        return self._resolve_str_expr(node)

    def visit_JoinedStr(self, node: ast.JoinedStr):
        full = self._resolve_str_expr(node)
        if full is not None:
            self._check_string_value(full, node.lineno)
        else:
            collapsed_parts: List[str] = []
            for v in node.values:
                if isinstance(v, ast.Constant) and isinstance(v.value, str):
                    collapsed_parts.append(v.value)
                elif isinstance(v, ast.FormattedValue):
                    sv = self._resolve_scalar_const(v.value, 0)
                    if sv is not None:
                        formatted = self._format_fstring_value(sv, v.conversion, v.format_spec, 0)
                        collapsed_parts.append(formatted if formatted is not None else str(sv))
                    else:
                        collapsed_parts.append("")
            self._check_string_value("".join(collapsed_parts), node.lineno)

        # Also inspect unquoted constant values (catches !r/!a quote-wrapped obfuscation like f'/et{"c"!r}/passwd')
        if any(isinstance(v, ast.FormattedValue) and v.conversion in (114, 97) for v in node.values):
            unquoted_parts: List[str] = []
            for v in node.values:
                if isinstance(v, ast.Constant) and isinstance(v.value, str):
                    unquoted_parts.append(v.value)
                elif isinstance(v, ast.FormattedValue):
                    sv = self._resolve_scalar_const(v.value, 0)
                    unquoted_parts.append(str(sv) if sv is not None else "")
            self._check_string_value("".join(unquoted_parts), node.lineno)
        self.generic_visit(node)

    def visit_TemplateStr(self, node: ast.AST):
        full = self._resolve_str_expr(node)
        if full is not None:
            self._check_string_value(full, node.lineno)
        else:
            collapsed_parts: List[str] = []
            for v in node.values:
                if isinstance(v, ast.Constant) and isinstance(v.value, str):
                    collapsed_parts.append(v.value)
                elif _INTERPOLATION_TYPE is not None and isinstance(v, _INTERPOLATION_TYPE):
                    sv = self._resolve_scalar_const(v.value, 0)
                    if sv is not None:
                        formatted = self._format_fstring_value(
                            sv, v.conversion, getattr(v, "format_spec", None), 0
                        )
                        collapsed_parts.append(formatted if formatted is not None else str(sv))
                    else:
                        collapsed_parts.append("")
            self._check_string_value("".join(collapsed_parts), node.lineno)

        if any(
            _INTERPOLATION_TYPE is not None
            and isinstance(v, _INTERPOLATION_TYPE)
            and v.conversion in (114, 97)
            for v in node.values
        ):
            unquoted_parts: List[str] = []
            for v in node.values:
                if isinstance(v, ast.Constant) and isinstance(v.value, str):
                    unquoted_parts.append(v.value)
                elif _INTERPOLATION_TYPE is not None and isinstance(v, _INTERPOLATION_TYPE):
                    sv = self._resolve_scalar_const(v.value, 0)
                    unquoted_parts.append(str(sv) if sv is not None else "")
            self._check_string_value("".join(unquoted_parts), node.lineno)
        self.generic_visit(node)

    def visit_BinOp(self, node: ast.BinOp):
        if isinstance(node.op, (ast.Add, ast.Mult, ast.Mod)):
            folded = self._resolve_str_expr(node)
            if folded is not None:
                self._check_string_value(folded, node.lineno)
        self.generic_visit(node)

    def visit_Constant(self, node: ast.Constant):
        if isinstance(node.value, str) and node.value:
            self._check_string_value(node.value, node.lineno)
        elif isinstance(node.value, (bytes, bytearray)) and node.value:
            self._check_string_value(bytes(node.value).decode("utf-8", errors="replace"), node.lineno)
        self.generic_visit(node)

    def _inspect_format_string(self, fmt_str: str, method_name: str, lineno: int):
        if self._FORMAT_DUNDER_RE.search(fmt_str):
            self._add_violation(
                f"Forbidden dunder attribute traversal in str.{method_name}() at line {lineno}"
            )
        try:
            fields = list(string.Formatter().parse(fmt_str))
        except Exception:
            self._add_violation(f"Malformed format string in str.{method_name}() at line {lineno}")
            return

        for _, field_name, format_spec, _ in fields:
            if field_name:
                attr_parts: List[str] = []
                if _string is not None:
                    try:
                        _, rest = _string.formatter_field_name_split(field_name)
                        for is_attr, key in rest:
                            if is_attr and isinstance(key, str):
                                attr_parts.append(key)
                    except Exception:
                        attr_parts.extend(p.split("[", 1)[0] for p in field_name.split(".")[1:])
                else:
                    attr_parts.extend(p.split("[", 1)[0] for p in field_name.split(".")[1:])

                for attr in attr_parts:
                    if (
                        attr.startswith("_")
                        or attr in self.forbidden_dynamic_attrs
                        or attr in self.FORBIDDEN_UNCONDITIONAL_ATTRS
                        or attr in self.FORBIDDEN_METHOD_NAMES
                    ):
                        self._add_violation(
                            f"Forbidden attribute traversal '.{attr}' in str.{method_name}() at line {lineno}"
                        )
            if format_spec and "{" in format_spec:
                self._inspect_format_string(format_spec, method_name, lineno)

    @staticmethod
    def _is_pure_read_mode(mode_str: str) -> bool:
        return bool(mode_str) and set(mode_str) <= {"r", "b", "t", "U"} and "r" in mode_str

    def visit_Call(self, node: ast.Call):
        self._call_func_nodes.add(id(node.func))
        func_name = self._resolve_name(node.func)
        resolved: Optional[str] = None
        if func_name:
            parts = func_name.split(".")
            root_alias = self.aliases.get(parts[0], parts[0])
            resolved = ".".join([root_alias] + parts[1:]) if len(parts) > 1 else self.aliases.get(func_name, func_name)

            # Check builtins and namespace inspection
            if func_name in self.forbidden_builtins or resolved in self.forbidden_builtins:
                self._add_violation(f"Forbidden execution builtin: {func_name} at line {node.lineno}")

            if resolved in (
                "globals",
                "locals",
                "vars",
                "builtins.globals",
                "builtins.locals",
                "builtins.vars",
            ):
                self._add_violation(f"Forbidden namespace lookup builtin: {resolved}() at line {node.lineno}")

            if (
                isinstance(node.func, (ast.Name, ast.Attribute))
                and resolved in ("isinstance", "issubclass", "builtins.isinstance", "builtins.issubclass")
                and len(node.args) >= 2
            ):
                self._mark_type_expr_nodes(node.args[1])
                if resolved in ("issubclass", "builtins.issubclass") and self._is_static_type_expr(node.args[1]):
                    self._mark_type_expr_nodes(node.args[0])

            # Gate getattr/setattr/delattr/hasattr: require literal safe attr and non-dangerous target
            if isinstance(node.func, (ast.Name, ast.Attribute)) and resolved in (
                "getattr",
                "setattr",
                "delattr",
                "hasattr",
                "builtins.getattr",
                "builtins.setattr",
                "builtins.delattr",
                "builtins.hasattr",
            ):
                if any(isinstance(a, ast.Starred) for a in node.args) or any(kw.arg is None for kw in node.keywords):
                    self._add_violation(
                        f"Forbidden starred dynamic attribute access via {resolved}() at line {node.lineno}"
                    )
                elif len(node.args) >= 2 and isinstance(node.args[1], ast.Constant) and isinstance(node.args[1].value, str):
                    attr_target = node.args[1].value
                    if attr_target in self.forbidden_dynamic_attrs or (
                        attr_target.startswith("__") and attr_target.endswith("__")
                    ):
                        self._add_violation(
                            f"Forbidden dynamic attribute access via {resolved}('{attr_target}') at line {node.lineno}"
                        )
                    elif attr_target in ("format", "format_map"):
                        fmt_str = self._resolve_str_expr(node.args[0]) if node.args else None
                        if fmt_str is not None:
                            self._inspect_format_string(fmt_str, attr_target, node.lineno)
                        else:
                            self._add_violation(
                                f"Forbidden non-constant format string in {resolved}(..., '{attr_target}') at line {node.lineno}"
                            )
                else:
                    self._add_violation(
                        f"Forbidden non-constant dynamic attribute access via {resolved}() at line {node.lineno}"
                    )

                if node.args:
                    tgt_name = self._resolve_name(node.args[0])
                    if tgt_name:
                        tparts = tgt_name.split(".")
                        troot = self.aliases.get(tparts[0], tparts[0])
                        tfull = ".".join([troot] + tparts[1:]) if len(tparts) > 1 else troot
                        if (
                            troot in self.RESTRICTED_MODULE_ATTRS
                            or troot in self.forbidden_modules
                            or tparts[0] in self._imported_modules
                            or tfull in ("builtins", "object", "type", *self._PATH_INSTANCE_BASES)
                        ):
                            self._add_violation(
                                f"Forbidden dynamic attribute target '{tfull}' in {resolved}() at line {node.lineno}"
                            )

            # Check forbidden calls and modules
            if any(resolved == f or resolved.startswith(f + ".") for f in self.forbidden_calls):
                self._add_violation(f"Forbidden system call: {resolved} at line {node.lineno}")
            elif not any(
                resolved == s or resolved.startswith(s + ".") for s in self.ALLOWED_STDLIB_SUBMODULES
            ) and any(
                resolved == m or resolved.startswith(m + ".") for m in self.forbidden_modules
            ):
                self._add_violation(f"Forbidden module call: {resolved} at line {node.lineno}")
            elif isinstance(node.func, ast.Attribute) and node.func.attr in self.FORBIDDEN_METHOD_NAMES:
                self._add_violation(
                    f"Forbidden destructive filesystem/system method: .{node.func.attr}() at line {node.lineno}"
                )

        if isinstance(node.func, ast.Attribute) and node.func.attr in self.FORBIDDEN_METHOD_NAMES and not resolved:
            self._add_violation(
                f"Forbidden destructive filesystem/system method: .{node.func.attr}() at line {node.lineno}"
            )

        if self._resolves_to_builtin_type(node.func):
            if (
                len(node.args) != 1
                or bool(node.keywords)
                or any(isinstance(a, ast.Starred) for a in node.args)
                or self._is_path_or_os_expr(node.args[0])
                or self._is_path_instance_expr(node.args[0])
            ):
                self._add_violation(
                    f"Forbidden type() call on Path/os or invalid arguments at line {node.lineno}"
                )
            elif id(node) not in self._allowed_type_call_nodes:
                self._add_violation(
                    f"Forbidden type() call outside comparison at line {node.lineno}"
                )

        if (
            isinstance(node.func, ast.Attribute)
            and node.func.attr in ("append", "extend", "insert", "add", "setdefault", "update")
        ):
            cur = node.func.value
            while isinstance(cur, ast.Subscript):
                cur = cur.value
            if isinstance(cur, (ast.Name, ast.Attribute)):
                for a in node.args:
                    self._accumulate_binding(cur, a)
                for kw in node.keywords:
                    self._accumulate_binding(cur, kw.value)

        if isinstance(node.func, ast.Lambda) and (
            any(self._is_type_expr(a) for a in node.args)
            or any(self._is_type_expr(kw.value) for kw in node.keywords)
        ):
            self._add_violation(f"Forbidden type() value passed to lambda at line {node.lineno}")
        elif resolved not in (
            "isinstance",
            "issubclass",
            "str",
            "repr",
            "print",
            "id",
            "hash",
            "builtins.isinstance",
            "builtins.issubclass",
            "builtins.str",
            "builtins.repr",
            "builtins.print",
            "builtins.id",
            "builtins.hash",
        ) and (
            any(self._is_path_type_call(a) or self._is_type_expr(a) for a in node.args)
            or any(self._is_path_type_call(kw.value) or self._is_type_expr(kw.value) for kw in node.keywords)
        ):
            self._add_violation(f"Forbidden type(Path) value passed to call at line {node.lineno}")

        if isinstance(node.func, ast.Attribute) and node.func.attr == "replace":
            if (
                self._is_path_or_os_expr(node.func.value)
                or self._is_type_expr(node.func.value)
                or (node.args and self._is_path_or_os_expr(node.args[0]))
                or (len(node.args) == 1 and not node.keywords and not isinstance(node.args[0], ast.Starred))
                or any(isinstance(a, ast.Starred) for a in node.args)
                or any(kw.arg == "target" or kw.arg is None for kw in node.keywords)
            ):
                self._add_violation(f"Forbidden Path/os/type .replace() call at line {node.lineno}")

        if isinstance(node.func, ast.Attribute) and node.func.attr == "copy":
            if self._is_path_or_os_expr(node.func.value) or (
                resolved != "copy.copy" and (bool(node.args) or bool(node.keywords))
            ):
                self._add_violation(f"Forbidden Path/os/argument .copy() call at line {node.lineno}")

        # Unified open() and .open() read-only closure
        is_builtin_open = (
            (isinstance(node.func, ast.Name) and (node.func.id == "open" or resolved in ("open", "builtins.open")))
            or (
                isinstance(node.func, ast.Attribute)
                and self._resolve_name(node.func.value) is not None
                and resolved in ("builtins.open", "io.open", "_io.open", "codecs.open")
            )
        )
        is_method_open = (
            isinstance(node.func, ast.Attribute)
            and node.func.attr == "open"
            and not is_builtin_open
        )
        if is_builtin_open or is_method_open:
            if any(isinstance(a, ast.Starred) for a in node.args) or any(kw.arg is None for kw in node.keywords):
                self._add_violation(f"Forbidden *args/**kwargs in open() at line {node.lineno}")
            if any(kw.arg == "opener" for kw in node.keywords):
                self._add_violation(f"Forbidden opener= in open() at line {node.lineno}")
            if is_builtin_open:
                file_arg = node.args[0] if node.args else next((kw.value for kw in node.keywords if kw.arg == "file"), None)
                if (
                    isinstance(file_arg, ast.Constant)
                    and isinstance(file_arg.value, int)
                    and not isinstance(file_arg.value, bool)
                ):
                    self._add_violation(f"Forbidden file-descriptor open({file_arg.value}) at line {node.lineno}")
                mode_node = node.args[1] if len(node.args) >= 2 else None
            else:
                mode_node = node.args[0] if len(node.args) >= 1 else None

            if mode_node is None:
                for kw in node.keywords:
                    if kw.arg == "mode":
                        mode_node = kw.value
                        break
            if mode_node is not None:
                if isinstance(mode_node, ast.Constant) and isinstance(mode_node.value, str):
                    if not self._is_pure_read_mode(mode_node.value):
                        self._add_violation(
                            f"Forbidden write/append mode in open('{mode_node.value}') at line {node.lineno}"
                        )
                else:
                    self._add_violation(f"Forbidden non-constant mode in open() at line {node.lineno}")

        # Inspect str.format() and str.format_map() for attribute traversal
        if isinstance(node.func, ast.Attribute) and node.func.attr in ("format", "format_map"):
            fmt_str = self._resolve_str_expr(node.func.value)
            if fmt_str is not None:
                self._inspect_format_string(fmt_str, node.func.attr, node.lineno)
            else:
                self._add_violation(
                    f"Forbidden non-constant format string in str.{node.func.attr}() at line {node.lineno}"
                )

        # Evaluate assembled string calls (.join / .format / chr / .decode)
        folded_call = self._resolve_str_expr(node)
        if folded_call is not None:
            self._check_string_value(folded_call, node.lineno)

        self.generic_visit(node)

    def _resolve_name(self, node: ast.AST) -> Optional[str]:
        if isinstance(node, ast.Name):
            return node.id
        elif isinstance(node, ast.Attribute):
            parent = self._resolve_name(node.value)
            return f"{parent}.{node.attr}" if parent else None
        elif isinstance(node, ast.Call):
            return self._resolve_name(node.func)
        return None


class VerificationSandbox:
    """Runs test suites on candidate solutions inside an isolated temporary directory."""

    _BOOTSTRAP_B64_CACHE: Optional[Tuple[str, str]] = None

    def __init__(
        self,
        default_timeout: float = 5.0,
        forbidden_calls: Optional[Set[str]] = None,
        forbidden_modules: Optional[Set[str]] = None,
        forbidden_builtins: Optional[Set[str]] = None,
    ):
        self.default_timeout = default_timeout
        self.forbidden_calls = forbidden_calls or ASTValidator.DEFAULT_FORBIDDEN_CALLS
        self.forbidden_modules = forbidden_modules or ASTValidator.DEFAULT_FORBIDDEN_MODULES
        self.forbidden_builtins = forbidden_builtins or ASTValidator.DEFAULT_FORBIDDEN_BUILTINS
        self._active_jobs: Set[Any] = set()
        self._active_procs: Set[subprocess.Popen] = set()

    def terminate_active_jobs(self) -> int:
        """
        Immediately terminates all active Windows Job Objects and test subprocesses (<8ms).
        Called upon ide/idle_stop to achieve instant cooperative preemption.
        """
        count = 0
        if _HAS_WIN32_JOBS:
            for hJob in list(self._active_jobs):
                try:
                    _kernel32.TerminateJobObject(hJob, 1)
                    _kernel32.CloseHandle(hJob)
                    count += 1
                except Exception:
                    pass
                self._active_jobs.discard(hJob)

        for proc in list(self._active_procs):
            try:
                proc.kill()
                count += 1
            except Exception:
                pass
            self._active_procs.discard(proc)

        return count

    _HIDDEN_UNICODE_RE = re.compile(
        r"[\x00\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff\uffa0\U000e0000-\U000e007f]"
    )

    def validate_code_ast(self, code_str: str) -> Tuple[bool, Optional[str]]:
        """
        Validates syntax and AST safety of candidate code string.
        Returns (is_valid, error_reason).
        """
        if self._HIDDEN_UNICODE_RE.search(code_str):
            return (
                False,
                "SecurityViolation: Invisible Unicode smuggling, BiDi override, or null byte detected",
            )

        try:
            tree = ast.parse(code_str)
        except SyntaxError as se:
            return False, f"SyntaxError: {se.msg} (line {se.lineno}, col {se.offset})"
        except Exception as e:
            return False, f"AST Parse Error: {e}"

        validator = ASTValidator(
            forbidden_calls=self.forbidden_calls,
            forbidden_modules=self.forbidden_modules,
            forbidden_builtins=self.forbidden_builtins,
        )
        validator.visit(tree)
        if validator.violations:
            return False, "; ".join(validator.violations)

        return True, None

    def execute_candidate(
        self,
        candidate_code: str,
        test_source: str,
        timeout: Optional[float] = None,
        target_filename: str = "solution.py",
        test_filename: str = "test_solution.py",
        workspace_root: Optional[str] = None,
        is_paused: Optional[Callable[[], bool]] = None,
    ) -> SandboxResult:
        """
        Runs candidate code against test_source in an isolated environment.
        test_source can be either:
        - raw Python test code string
        - path to an existing test file (absolute or workspace-relative)
        """
        timeout = timeout or self.default_timeout
        start_time = time.time()

        # 1. AST & Security validation
        is_safe, err = self.validate_code_ast(candidate_code)
        if not is_safe:
            duration = time.time() - start_time
            status = "SYNTAX_ERROR" if "SyntaxError" in (err or "") else "SECURITY_BLOCKED"
            return SandboxResult(
                reward=0.0,
                passed_count=0,
                total_count=0,
                duration_sec=round(duration, 3),
                stdout="",
                stderr=err or "Validation failed",
                status=status,
                error_message=err,
            )

        # Resolve relative test_source if workspace_root is given
        if not os.path.isfile(test_source) and workspace_root and not os.path.isabs(test_source):
            ws_test_path = os.path.join(workspace_root, test_source)
            if os.path.isfile(ws_test_path):
                test_source = ws_test_path

        # 2. Setup isolated temporary directory with path-traversal confinement
        temp_dir = tempfile.mkdtemp(prefix="hugos_rest_rl_")
        real_temp = os.path.realpath(temp_dir)
        try:
            def _confined_path(rel_name: str) -> Optional[str]:
                if not rel_name or os.path.isabs(rel_name):
                    return None
                candidate_path = os.path.realpath(os.path.join(real_temp, rel_name))
                try:
                    if os.path.commonpath([real_temp, candidate_path]) != real_temp:
                        return None
                except ValueError:
                    return None
                if candidate_path == real_temp:
                    return None
                return candidate_path

            solution_path = _confined_path(target_filename)
            test_path = _confined_path(test_filename)
            if solution_path is None or test_path is None:
                return SandboxResult(
                    reward=0.0,
                    passed_count=0,
                    total_count=0,
                    duration_sec=round(time.time() - start_time, 3),
                    stdout="",
                    stderr="SecurityViolation: Path traversal outside sandbox temp_dir blocked",
                    status="SECURITY_BLOCKED",
                    error_message="SecurityViolation: Path traversal outside sandbox temp_dir blocked",
                )

            os.makedirs(os.path.dirname(solution_path), exist_ok=True)
            with open(solution_path, "w", encoding="utf-8") as f:
                f.write(candidate_code)

            # Determine test file content and destination
            os.makedirs(os.path.dirname(test_path), exist_ok=True)
            if os.path.isfile(test_source):
                try:
                    with open(test_source, "r", encoding="utf-8") as tf:
                        test_content = tf.read()
                except Exception as e:
                    return SandboxResult(
                        reward=0.0,
                        passed_count=0,
                        total_count=0,
                        duration_sec=round(time.time() - start_time, 3),
                        stdout="",
                        stderr=f"Failed to read test_source file: {e}",
                        status="ERROR",
                        error_message=str(e),
                    )
            else:
                test_content = test_source

            with open(test_path, "w", encoding="utf-8") as f:
                f.write(test_content)

            # Explicit allowlist environment for child test process (no parent secrets)
            _ALLOWED_ENV_KEYS = frozenset({
                "SYSTEMROOT",
                "WINDIR",
                "COMSPEC",
                "PATHEXT",
                "PATH",
                "OS",
                "NUMBER_OF_PROCESSORS",
                "PROCESSOR_ARCHITECTURE",
                "PROCESSOR_IDENTIFIER",
                "SYSTEMDRIVE",
                "LANG",
                "LC_ALL",
                "LC_CTYPE",
                "PYTHONIOENCODING",
                "PYTHONUTF8",
            })
            env = {
                k: v
                for k, v in os.environ.items()
                if k.upper() in _ALLOWED_ENV_KEYS
            }
            env["PYTHONDONTWRITEBYTECODE"] = "1"
            env["PYTHONNOUSERSITE"] = "1"
            env["PYTHONSAFEPATH"] = "1"
            env["PYTEST_DISABLE_PLUGIN_AUTOLOAD"] = "1"
            env["TEMP"] = real_temp
            env["TMP"] = real_temp
            env["TMPDIR"] = real_temp
            env["HOME"] = real_temp
            env["USERPROFILE"] = real_temp

            paths = [real_temp]
            if os.path.isfile(test_source):
                td = os.path.realpath(os.path.dirname(os.path.abspath(test_source)))
                if td not in paths:
                    paths.append(td)
            real_ws = ""
            if workspace_root and os.path.isdir(workspace_root):
                real_ws = os.path.realpath(workspace_root)
                if real_ws not in paths:
                    paths.append(real_ws)
            env["PYTHONPATH"] = os.pathsep.join(paths)

            # 3. Execute runner (prefer fast unittest unless test_content explicitly uses pytest)
            prefer_unittest = "pytest" not in test_content
            return self._run_test_process(
                real_temp,
                test_filename,
                timeout,
                start_time,
                env,
                is_paused=is_paused,
                prefer_unittest=prefer_unittest,
                solution_path=solution_path,
                test_path=test_path,
                workspace_root=real_ws,
            )
        finally:
            try:
                shutil.rmtree(temp_dir, ignore_errors=True)
            except Exception:
                pass

    _SANDBOX_BOOTSTRAP = r"""
import os, sys

def _main():
    runner_type = sys.argv[1]
    test_file = sys.argv[2]
    real_temp = os.path.realpath(sys.argv[3])
    raw_solution = sys.argv[4] if len(sys.argv) > 4 and sys.argv[4] else ""
    real_solution = os.path.realpath(raw_solution) if raw_solution else ""
    raw_test = sys.argv[5] if len(sys.argv) > 5 and sys.argv[5] else ""
    real_test = os.path.realpath(raw_test) if raw_test else ""
    real_ws = os.path.realpath(sys.argv[6]) if len(sys.argv) > 6 and sys.argv[6] else ""

    if real_temp not in sys.path:
        sys.path.insert(0, real_temp)

    if runner_type == "pytest":
        import pytest
        safe_pytest_dirs_init = (
            (os.path.realpath(os.path.dirname(pytest.__file__)),)
            if getattr(pytest, "__file__", None)
            else ()
        )
    else:
        import unittest
        safe_pytest_dirs_init = ()

    def _install_guards(
        runner_type,
        test_file,
        real_temp,
        raw_solution,
        real_solution,
        raw_test,
        real_test,
        real_ws,
        safe_pytest_dirs,
    ):
        safe_pytest_dirs = frozenset(safe_pytest_dirs)
        _captured_raw_callables = []
        _orig_realpath = os.path.realpath
        _orig_abspath = os.path.abspath
        _orig_sys_getframe = getattr(sys, "_getframe", None)
        _frame_check_depth = 0
        real_prefix = _orig_realpath(sys.prefix)
        real_base_prefix = _orig_realpath(sys.base_prefix)
        real_stdlib = _orig_realpath(os.path.dirname(os.__file__))
        real_devnull = _orig_realpath(_orig_abspath(os.devnull))
        safe_collections_file = _orig_realpath(os.path.join(real_stdlib, "collections", "__init__.py"))
        safe_dataclasses_file = _orig_realpath(os.path.join(real_stdlib, "dataclasses.py"))
        safe_inspect_file = _orig_realpath(os.path.join(real_stdlib, "inspect.py"))
        safe_enum_file = _orig_realpath(os.path.join(real_stdlib, "enum.py"))
        safe_typing_file = _orig_realpath(os.path.join(real_stdlib, "typing.py"))
        safe_annotationlib_file = _orig_realpath(os.path.join(real_stdlib, "annotationlib.py"))
        safe_re_dir = _orig_realpath(os.path.join(real_stdlib, "re"))
        safe_unittest_dir = _orig_realpath(os.path.join(real_stdlib, "unittest"))
        annotation_eval_files = frozenset({
            safe_typing_file,
            safe_annotationlib_file,
        })

        _normcase = os.path.normcase
        _path_sep = os.sep

        def _is_within(path_str, root_str):
            if not root_str or not path_str:
                return False
            _np = _normcase(path_str)
            _nr = _normcase(root_str)
            if _np == _nr:
                return True
            _pfx = _nr if _nr.endswith(_path_sep) else (_nr + _path_sep)
            return _np.startswith(_pfx)

        _trusted_stdlib_pfx_list = []
        for _ncd in (real_stdlib, real_prefix, real_base_prefix, *safe_pytest_dirs):
            if _ncd and not _is_within(real_temp, _ncd) and not (real_solution and _is_within(real_solution, _ncd)):
                _ncn = _normcase(_ncd)
                _trusted_stdlib_pfx_list.append(_ncn if _ncn.endswith(_path_sep) else (_ncn + _path_sep))
        _non_cand_prefixes = tuple(frozenset(_trusted_stdlib_pfx_list))
        del _trusted_stdlib_pfx_list

        def _is_trusted_stdlib_frame(fn):
            if not isinstance(fn, str) or not fn or fn.startswith("<"):
                return False
            if ".." not in fn and _normcase(fn).startswith(_non_cand_prefixes):
                return True
            try:
                rfn = _orig_realpath(_orig_abspath(fn))
            except Exception:
                return False
            return bool(
                _is_within(rfn, real_stdlib)
                or _is_within(rfn, real_prefix)
                or _is_within(rfn, real_base_prefix)
                or any(_is_within(rfn, _d) for _d in safe_pytest_dirs)
            )

        _vault_list = []
        _vault_seal = object()
        _sandbox_wrapper_list = []
        _blocked_cb_wrapper_list = []

        def _vault_add(fn):
            if fn is None:
                return None
            _idx = len(_vault_list)
            _vault_list.append(fn)
            return _idx

        def _reg_wrapper(fn, block_as_cb=True):
            if fn is not None:
                _sandbox_wrapper_list.append(fn)
                if block_as_cb:
                    _blocked_cb_wrapper_list.append(fn)
            return fn

        _tok_abspath = _vault_add(_orig_abspath)
        _tok_realpath = _vault_add(_orig_realpath)
        _tok_sys_getframe = _vault_add(_orig_sys_getframe)

        def _is_allowed_stat_path(rp):
            return bool(
                rp == real_devnull
                or _is_within(rp, real_temp)
                or _is_within(rp, real_ws)
                or _is_within(rp, real_prefix)
                or _is_within(rp, real_base_prefix)
                or _is_within(rp, real_stdlib)
            )

        _cand_path_variants = []
        for _cp in (raw_solution, real_solution):
            if _cp:
                _cand_path_variants.append(_cp)
                try:
                    _cand_path_variants.append(_orig_abspath(_cp))
                except Exception:
                    pass
        _static_cand_paths = frozenset(_cand_path_variants)

        _test_path_variants = []
        for _tp in (test_file, raw_test, real_test):
            if _tp:
                for _cand_tp in (_tp, _orig_abspath(_tp)):
                    try:
                        _rtp = _orig_realpath(_orig_abspath(_cand_tp))
                    except Exception:
                        _rtp = ""
                    if _cand_tp not in _static_cand_paths and (not real_solution or _rtp != real_solution):
                        _test_path_variants.append(_cand_tp)
        _static_test_paths = frozenset(_test_path_variants)
        del _cand_path_variants, _test_path_variants

        def _is_candidate_file(fn):
            if not isinstance(fn, str) or not fn or fn.startswith("<"):
                return False
            if fn in _static_cand_paths:
                return True
            if fn in _static_test_paths:
                return False
            if ".." not in fn and _normcase(fn).startswith(_non_cand_prefixes):
                return False
            try:
                rfn = _orig_realpath(_orig_abspath(fn))
                return bool(
                    (real_solution and rfn == real_solution)
                    or (_is_within(rfn, real_temp) and (not real_test or rfn != real_test))
                )
            except Exception:
                return False

        def _is_candidate_frame():
            nonlocal _frame_check_depth
            if _orig_sys_getframe is None:
                return False
            _frame_check_depth += 1
            try:
                try:
                    frame = _orig_sys_getframe(1)
                except Exception:
                    return False
                while frame is not None:
                    if _is_candidate_file(frame.f_code.co_filename):
                        return True
                    frame = frame.f_back
                return False
            finally:
                _frame_check_depth -= 1

        def _is_allowed_candidate_exec_compile():
            nonlocal _frame_check_depth
            if _orig_sys_getframe is None:
                return False
            _frame_check_depth += 1
            try:
                try:
                    frame = _orig_sys_getframe(2)
                except Exception:
                    return False
                if frame is None:
                    return False
                imm_fn = frame.f_code.co_filename or ""
                imm_name = frame.f_code.co_name or ""
                is_namedtuple_imm = False
                if imm_fn.startswith("<frozen importlib"):
                    is_allowed_imm = True
                elif imm_fn.startswith("<"):
                    return False
                else:
                    try:
                        real_imm = _orig_realpath(_orig_abspath(imm_fn))
                    except Exception:
                        return False
                    is_namedtuple_imm = (real_imm == safe_collections_file and imm_name == "namedtuple")
                    is_allowed_imm = bool(
                        is_namedtuple_imm
                        or (real_imm == safe_dataclasses_file and imm_name in ("add_fns_to_class", "_create_fn"))
                        or _is_within(real_imm, safe_re_dir)
                        or _is_within(real_imm, safe_unittest_dir)
                        or (runner_type == "pytest" and any(_is_within(real_imm, d) for d in safe_pytest_dirs))
                    )
                if not is_allowed_imm:
                    return False
                cur = frame
                while cur is not None:
                    cfn = cur.f_code.co_filename or ""
                    if cfn == "<string>":
                        if (
                            cur.f_code in _SANDBOX_WRAPPER_CODES
                            or cur.f_code is _call_vault.__code__
                            or cur.f_code is _call_vault_fast.__code__
                        ):
                            cur = cur.f_back
                            continue
                        return False
                    if not cfn.startswith("<"):
                        try:
                            rcfn = _orig_realpath(_orig_abspath(cfn))
                        except Exception:
                            rcfn = ""
                        if rcfn in annotation_eval_files:
                            if not (
                                is_namedtuple_imm
                                and rcfn == safe_typing_file
                                and cur.f_code.co_name in ("_make_nmtuple", "__new__")
                            ):
                                return False
                        if _is_candidate_file(cfn):
                            break
                    cur = cur.f_back
                return True
            finally:
                _frame_check_depth -= 1

        def _is_allowed_candidate_function_new(args):
            nonlocal _frame_check_depth
            if _orig_sys_getframe is None:
                return False
            _frame_check_depth += 1
            try:
                try:
                    frame = _orig_sys_getframe(2)
                except Exception:
                    return False
                if frame is None:
                    return False
                fn = frame.f_code.co_filename or ""
                if not fn or fn.startswith("<"):
                    return False
                try:
                    rfn = _orig_realpath(_orig_abspath(fn))
                except Exception:
                    return False
                _co_name = ""
                if args:
                    try:
                        _co_name = args[0].co_name
                    except AttributeError:
                        _co_name = ""
                return bool(
                    rfn == safe_annotationlib_file
                    and frame.f_code.co_name == "call_annotate_function"
                    and _co_name in ("__annotate__", "__evaluate__")
                )
            finally:
                _frame_check_depth -= 1

        def _direct_caller_filename(depth=2):
            nonlocal _frame_check_depth
            if _orig_sys_getframe is None:
                return ""
            _frame_check_depth += 1
            try:
                try:
                    frame = _orig_sys_getframe(depth)
                    return frame.f_code.co_filename if frame is not None else ""
                except Exception:
                    return ""
            finally:
                _frame_check_depth -= 1

        _BLOCKED_EVENTS = frozenset({
            "subprocess.Popen",
            "os.system",
            "os.exec",
            "os.spawn",
            "os.fork",
            "os.forkpty",
            "os.startfile",
            "win32.CreateProcess",
            "_winapi.CreateProcess",
            "_winapi.CopyFile2",
            "shutil.copyfile",
            "shutil.copytree",
            "ctypes.dlopen",
            "ctypes.dlsym",
            "ctypes.call_function",
            "ctypes.create_string_buffer",
            "ctypes.set_errno",
            "ctypes.set_last_error",
            "os.putenv",
            "os.unsetenv",
            "os.kill",
            "os.killpg",
            "socket.connect",
            "socket.bind",
            "socket.sendto",
            "socket.getaddrinfo",
            "socket.getnameinfo",
            "socket.gethostbyname",
            "socket.gethostbyname_ex",
            "socket.gethostbyaddr",
            "socket.getfqdn",
            "urllib.Request",
            "winreg.OpenKey",
            "winreg.SetValue",
            "winreg.CreateKey",
            "winreg.DeleteKey",
            "winreg.DeleteValue",
            "winreg.SaveKey",
            "winreg.LoadKey",
            "sqlite3.connect",
            "sqlite3.enable_load_extension",
        })
        _FS_MUTATION_EVENTS = frozenset({
            "os.remove",
            "os.unlink",
            "os.rmdir",
            "os.rename",
            "os.replace",
            "os.truncate",
            "os.utime",
            "os.chmod",
            "os.chown",
            "os.symlink",
            "os.link",
            "os.mkdir",
            "os.copy_file_range",
            "shutil.rmtree",
        })
        _DIR_ENUM_EVENTS = frozenset({
            "os.listdir",
            "os.scandir",
            "os.walk",
            "glob.glob",
            "glob.glob/2",
        })
        _ALL_WATCHED_AUDIT_EVENTS = (
            _BLOCKED_EVENTS
            | _FS_MUTATION_EVENTS
            | _DIR_ENUM_EVENTS
            | frozenset({
                "os.putenv",
                "os.unsetenv",
                "sys.monitoring.register_callback",
                "gc.get_objects",
                "gc.get_referents",
                "gc.get_referrers",
                "sys._getframe",
                "sys._current_frames",
                "sys._current_exceptions",
                "code.__new__",
                "function.__new__",
                "_thread.start_new_thread",
                "_thread.start_joinable_thread",
                "marshal.loads",
                "sys.settrace",
                "sys.setprofile",
                "import",
                "exec",
                "compile",
                "os.stat",
                "os.lstat",
                "os.access",
                "open",
            })
        )
        _BLOCKED_CAND_IMPORTS = frozenset({
            "_ctypes",
            "ctypes",
            "_winapi",
            "winreg",
            "msvcrt",
            "mmap",
            "faulthandler",
            "tracemalloc",
            "runpy",
            "pdb",
            "bdb",
            "codeop",
            "subprocess",
            "_posixsubprocess",
            "multiprocessing",
            "_multiprocessing",
            "importlib",
            "_frozen_importlib",
            "_frozen_importlib_external",
            "_imp",
            "unittest",
            "nt",
            "posix",
            "pytest",
            "_pytest",
            "pluggy",
        })
        _WRITE_FLAGS = (
            getattr(os, "O_WRONLY", 1)
            | getattr(os, "O_RDWR", 2)
            | getattr(os, "O_CREAT", 0)
            | getattr(os, "O_APPEND", 0)
            | getattr(os, "O_TRUNC", 0)
        )

        import builtins as _sb_builtins
        import importlib as _sb_importlib
        _sb_importlib_bootstrap = getattr(_sb_importlib, "_bootstrap", None)
        if _sb_importlib_bootstrap is None:
            try:
                import importlib._bootstrap as _sb_importlib_bootstrap
            except ImportError:
                _sb_importlib_bootstrap = None
        try:
            import _winapi as _sb_winapi
        except ImportError:
            _sb_winapi = None
        try:
            import unittest as _sb_unittest
            import unittest.case as _sb_unittest_case
        except ImportError:
            _sb_unittest = None
            _sb_unittest_case = None
        _sb_pytest = None
        _sb_pytest_outcomes = None
        _sb_pytest_fixtures = None
        _sb_pytest_monkeypatch = None
        _sb_pytest_config = None
        _sb_pytest_main = None
        _sb_pytest_nodes = None
        if runner_type == "pytest":
            try:
                import pytest as _sb_pytest
            except ImportError:
                _sb_pytest = None
            try:
                import _pytest.outcomes as _sb_pytest_outcomes
            except ImportError:
                _sb_pytest_outcomes = None
            try:
                import _pytest.fixtures as _sb_pytest_fixtures
            except ImportError:
                _sb_pytest_fixtures = None
            try:
                import _pytest.monkeypatch as _sb_pytest_monkeypatch
            except ImportError:
                _sb_pytest_monkeypatch = None
            try:
                import _pytest.config as _sb_pytest_config
            except ImportError:
                _sb_pytest_config = None
            try:
                import _pytest.main as _sb_pytest_main
            except ImportError:
                _sb_pytest_main = None
            try:
                import _pytest.nodes as _sb_pytest_nodes
            except ImportError:
                _sb_pytest_nodes = None
            for _cm_name in (
                "colorama",
                "colorama.win32",
                "colorama.winterm",
                "colorama.ansitowin32",
                "colorama.initialise",
                "_pytest._io.terminalwriter",
                "_pytest.terminal",
            ):
                try:
                    __import__(_cm_name)
                except Exception:
                    pass
        try:
            import _ctypes as _sb_uctypes
        except Exception:
            _sb_uctypes = None
        _CTYPES_BASE_TYPES = tuple(
            x for x in (
                getattr(_sb_uctypes, "_SimpleCData", None),
                getattr(_sb_uctypes, "Structure", None),
                getattr(_sb_uctypes, "Union", None),
                getattr(_sb_uctypes, "Array", None),
                getattr(_sb_uctypes, "_Pointer", None),
            )
            if isinstance(x, type)
        ) if _sb_uctypes is not None else ()
        import abc as _sb_abc
        import enum as _sb_enum
        import dataclasses as _sb_dataclasses
        import functools as _sb_functools
        import itertools as _sb_itertools
        import dis as _sb_dis
        import pathlib as _sb_pathlib
        import types as _sb_types
        import typing as _sb_typing
        import operator as _sb_operator
        import contextlib as _sb_contextlib
        import weakref as _sb_weakref
        import atexit as _sb_atexit
        import gc as _sb_gc
        import re as _sb_re
        import json as _sb_json
        import bisect as _sb_bisect
        import heapq as _sb_heapq
        import difflib as _sb_difflib
        import string as _sb_string
        import marshal as _sb_marshal
        import inspect as _sb_inspect
        import threading as _sb_threading
        import _thread as _sb_raw_thread
        import signal as _sb_signal
        import collections as _sb_collections
        import socket as _sb_socket
        import genericpath as _sb_genericpath
        import posixpath as _sb_posixpath
        try:
            import ntpath as _sb_ntpath
        except Exception:
            _sb_ntpath = None

        _stat_guard_active = False

        def _guard_stat_arg(p):
            nonlocal _stat_guard_active
            if _stat_guard_active or not _is_candidate_frame():
                return
            if isinstance(p, int):
                raise PermissionError("Sandbox audit hook blocked fd stat/access")
            if isinstance(p, (str, bytes, os.PathLike)):
                _stat_guard_active = True
                try:
                    rp = _orig_realpath(_orig_abspath(os.fsdecode(p)))
                finally:
                    _stat_guard_active = False
                if not _is_allowed_stat_path(rp):
                    raise PermissionError(f"Sandbox audit hook blocked out-of-sandbox stat/exists: {rp}")

        _NON_PATH_KWARGS = frozenset({
            "follow_symlinks",
            "dir_fd",
            "src_dir_fd",
            "dst_dir_fd",
            "strict",
            "effective_ids",
            "mode",
        })

        def _wrap_stat_fn(orig_fn, check_dir_fd=False):
            _tok = _vault_add(orig_fn)
            def _wrapped(*args, **kwargs):
                if _is_candidate_frame():
                    if check_dir_fd and kwargs.get("dir_fd") is not None:
                        raise PermissionError("Sandbox audit hook blocked dir_fd stat/access")
                    new_args = [os.fspath(a) if isinstance(a, os.PathLike) else a for a in args]
                    new_kwargs = {
                        k: (os.fspath(v) if isinstance(v, os.PathLike) else v)
                        for k, v in kwargs.items()
                    }
                    if new_args:
                        _guard_stat_arg(new_args[0])
                    for a in new_args[1:]:
                        if isinstance(a, (str, bytes)):
                            _guard_stat_arg(a)
                    for k, v in new_kwargs.items():
                        if k not in _NON_PATH_KWARGS and (
                            isinstance(v, (str, bytes)) or isinstance(v, int)
                        ):
                            _guard_stat_arg(v)
                    return _call_vault(_tok, *new_args, **new_kwargs)
                return _call_vault(_tok, *args, **kwargs)
            _wrapped._sandbox_wrapped = True
            return _reg_wrapper(_wrapped, block_as_cb=True)

        def _wrap_path_probe_fn(orig_fn, arg_count=1):
            _tok = _vault_add(orig_fn)
            def _wrapped(*args, **kwargs):
                if _is_candidate_frame():
                    new_args = [os.fspath(a) if isinstance(a, os.PathLike) else a for a in args]
                    new_kwargs = {
                        k: (os.fspath(v) if isinstance(v, os.PathLike) else v)
                        for k, v in kwargs.items()
                    }
                    checked = 0
                    for a in new_args:
                        if checked >= arg_count:
                            if isinstance(a, (str, bytes)):
                                _guard_stat_arg(a)
                            continue
                        _guard_stat_arg(a)
                        checked += 1
                    for k, v in new_kwargs.items():
                        if k not in _NON_PATH_KWARGS and (
                            isinstance(v, (str, bytes)) or isinstance(v, int)
                        ):
                            _guard_stat_arg(v)
                    return _call_vault(_tok, *new_args, **new_kwargs)
                return _call_vault(_tok, *args, **kwargs)
            _wrapped._sandbox_wrapped = True
            return _reg_wrapper(_wrapped, block_as_cb=True)

        _orig_os_stat = os.stat
        _orig_os_lstat = os.lstat
        _orig_os_access = os.access
        os.stat = _wrap_stat_fn(_orig_os_stat, check_dir_fd=True)
        os.lstat = _wrap_stat_fn(_orig_os_lstat, check_dir_fd=True)
        os.access = _wrap_stat_fn(_orig_os_access, check_dir_fd=True)
        _orig_readlink = getattr(os, "readlink", None)
        if _orig_readlink is not None:
            os.readlink = _wrap_stat_fn(_orig_readlink, check_dir_fd=True)
        _captured_raw_callables.extend(
            x for x in (_orig_os_stat, _orig_os_lstat, _orig_os_access, _orig_readlink) if x is not None
        )
        def _wrap_fspath_once(orig_fn, kw_names=()):
            _tok = _vault_add(orig_fn)
            def _wrapped(*args, **kwargs):
                if _is_candidate_frame():
                    new_args = [os.fspath(a) if isinstance(a, os.PathLike) else a for a in args]
                    new_kwargs = {
                        k: (os.fspath(v) if isinstance(v, os.PathLike) else v)
                        for k, v in kwargs.items()
                    }
                    return _call_vault(_tok, *new_args, **new_kwargs)
                return _call_vault(_tok, *args, **kwargs)
            return _reg_wrapper(_wrapped, block_as_cb=True)
        _orig_os_walk = os.walk
        _orig_os_makedirs = os.makedirs
        os.walk = _wrap_fspath_once(_orig_os_walk, ("top",))
        os.makedirs = _wrap_fspath_once(_orig_os_makedirs, ("name",))
        _captured_raw_callables.extend((_orig_os_walk, _orig_os_makedirs))
        def _wrap_realpath_fn(orig_fn):
            _tok = _vault_add(orig_fn)
            def _wrapped(*args, **kwargs):
                if not _stat_guard_active and _is_candidate_frame():
                    new_args = [os.fspath(a) if isinstance(a, os.PathLike) else a for a in args]
                    new_kwargs = {
                        k: (os.fspath(v) if isinstance(v, os.PathLike) else v)
                        for k, v in kwargs.items()
                    }
                    for a in new_args:
                        if isinstance(a, (str, bytes)) or (isinstance(a, int) and not isinstance(a, bool)):
                            _guard_stat_arg(a)
                    for k, v in new_kwargs.items():
                        if k not in _NON_PATH_KWARGS and (
                            isinstance(v, (str, bytes)) or isinstance(v, int)
                        ):
                            _guard_stat_arg(v)
                    res = _call_vault(_tok, *new_args, **new_kwargs)
                    _guard_stat_arg(res)
                    return res
                return _call_vault(_tok, *args, **kwargs)
            _wrapped._sandbox_wrapped = True
            return _reg_wrapper(_wrapped, block_as_cb=True)

        _path_mods = []
        _seen_mod_ids = set()
        for _pm in (os.path, _sb_genericpath, _sb_posixpath, _sb_ntpath):
            if _pm is not None and id(_pm) not in _seen_mod_ids:
                _seen_mod_ids.add(id(_pm))
                _path_mods.append(_pm)

        _wrapped_path_fns = {}
        for _pm in _path_mods:
            _orig_pm_rp = getattr(_pm, "realpath", None)
            if _orig_pm_rp is not None and not getattr(_orig_pm_rp, "_sandbox_wrapped", False):
                _captured_raw_callables.append(_orig_pm_rp)
                _fid = id(_orig_pm_rp)
                if _fid not in _wrapped_path_fns:
                    _wrapped_path_fns[_fid] = _wrap_realpath_fn(_orig_pm_rp)
                setattr(_pm, "realpath", _wrapped_path_fns[_fid])

            for _pname, _pcount in (
                ("exists", 1),
                ("lexists", 1),
                ("isfile", 1),
                ("isdir", 1),
                ("islink", 1),
                ("isjunction", 1),
                ("ismount", 1),
                ("isdevdrive", 1),
                ("getsize", 1),
                ("getmtime", 1),
                ("getatime", 1),
                ("getctime", 1),
                ("samefile", 2),
                ("sameopenfile", 2),
            ):
                _orig_pfn = getattr(_pm, _pname, None)
                if _orig_pfn is not None and not getattr(_orig_pfn, "_sandbox_wrapped", False):
                    _captured_raw_callables.append(_orig_pfn)
                    _fid = id(_orig_pfn)
                    if _fid not in _wrapped_path_fns:
                        _wrapped_path_fns[_fid] = _wrap_path_probe_fn(_orig_pfn, _pcount)
                    setattr(_pm, _pname, _wrapped_path_fns[_fid])
        del _path_mods, _seen_mod_ids, _wrapped_path_fns

        _orig_getfqdn = getattr(_sb_socket, "getfqdn", None)
        if _orig_getfqdn is not None:
            _captured_raw_callables.append(_orig_getfqdn)
            _tok_getfqdn = _vault_add(_orig_getfqdn)
            def _blocked_getfqdn(*args, **kwargs):
                if _is_candidate_frame():
                    raise PermissionError("Sandbox audit hook blocked event: socket.getfqdn")
                return _call_vault(_tok_getfqdn, *args, **kwargs)
            _sb_socket.getfqdn = _reg_wrapper(_blocked_getfqdn, block_as_cb=True)

        def _audit(event, args):
            if event not in _ALL_WATCHED_AUDIT_EVENTS:
                return
            if event == "import" and args and _is_candidate_frame():
                _mod_top = str(args[0]).split(".", 1)[0]
                if _mod_top in _BLOCKED_CAND_IMPORTS:
                    raise PermissionError(f"Sandbox audit hook blocked candidate import: {args[0]}")
                return
            if event in ("os.putenv", "os.unsetenv"):
                if (
                    runner_type == "pytest"
                    and not _is_candidate_frame()
                    and args
                    and isinstance(args[0], (str, bytes))
                    and os.fsdecode(args[0]).startswith("PYTEST_")
                ):
                    return
                raise PermissionError(f"Sandbox audit hook blocked event: {event}")
            if event == "sys.monitoring.register_callback":
                raise PermissionError(f"Sandbox audit hook blocked event: {event}")
            if event in ("gc.get_objects", "gc.get_referents", "gc.get_referrers") and _is_candidate_frame():
                raise PermissionError(f"Sandbox audit hook blocked candidate {event}")
            if event in ("sys._getframe", "sys._current_frames", "sys._current_exceptions"):
                if _frame_check_depth > 0:
                    return
                if _is_candidate_frame():
                    raise PermissionError(f"Sandbox audit hook blocked event: {event}")
                return
            if event in _BLOCKED_EVENTS:
                raise PermissionError(f"Sandbox audit hook blocked event: {event}")
            if event == "code.__new__" and _is_candidate_frame():
                raise PermissionError("Sandbox audit hook blocked candidate code.__new__")
            if event == "function.__new__" and _is_candidate_frame():
                if not _is_allowed_candidate_function_new(args):
                    raise PermissionError("Sandbox audit hook blocked candidate function.__new__")
                return
            if event in ("_thread.start_new_thread", "_thread.start_joinable_thread"):
                if _is_candidate_frame():
                    raise PermissionError(f"Sandbox audit hook blocked candidate {event}")
                _t_tgt = None
                if event == "_thread.start_new_thread" and args:
                    _t_tgt = args[0]
                elif event == "_thread.start_joinable_thread" and args:
                    try:
                        _t_self = args[0].__self__
                    except AttributeError:
                        _t_self = None
                    if _t_self is not None:
                        try:
                            _t_tgt = _t_self._target
                        except AttributeError:
                            _t_tgt = None
                if _t_tgt is not None and _is_bad_cb_target(_t_tgt):
                    raise PermissionError(f"Sandbox audit hook blocked forbidden thread target in {event}")
                return
            if event == "marshal.loads" and _is_candidate_frame():
                if not _direct_caller_filename().startswith("<frozen importlib"):
                    raise PermissionError("Sandbox audit hook blocked candidate marshal.loads")
                return
            if event in ("sys.settrace", "sys.setprofile") and _is_candidate_frame():
                raise PermissionError(f"Sandbox audit hook blocked candidate {event}")
            if event in ("exec", "compile") and _is_candidate_frame():
                if not _is_allowed_candidate_exec_compile():
                    raise PermissionError(f"Sandbox audit hook blocked candidate {event}")
                return
            if event in ("os.stat", "os.lstat", "os.access") and _is_candidate_frame():
                if args:
                    p_arg = args[0]
                    if isinstance(p_arg, int):
                        raise PermissionError(f"Sandbox audit hook blocked fd {event}")
                    if isinstance(p_arg, (str, bytes, os.PathLike)):
                        rp = _orig_realpath(_orig_abspath(os.fsdecode(p_arg)))
                        if not _is_allowed_stat_path(rp):
                            raise PermissionError(f"Sandbox audit hook blocked out-of-sandbox {event}: {rp}")
                return
            if event in _FS_MUTATION_EVENTS:
                if _is_candidate_frame():
                    raise PermissionError(f"Sandbox audit hook blocked candidate {event}")
                if event == "os.truncate" and args and isinstance(args[0], int):
                    raise PermissionError("Sandbox audit hook blocked fd os.truncate")
                for a in args:
                    if isinstance(a, (str, bytes, os.PathLike)):
                        rp = _orig_realpath(_orig_abspath(os.fsdecode(a)))
                        if not _is_within(rp, real_temp):
                            raise PermissionError(f"Sandbox audit hook blocked out-of-sandbox {event}: {rp}")
                return
            if event in _DIR_ENUM_EVENTS and _is_candidate_frame():
                if not args:
                    return
                p_arg = args[0]
                if isinstance(p_arg, int):
                    raise PermissionError(f"Sandbox audit hook blocked fd {event}")
                if isinstance(p_arg, (str, bytes, os.PathLike)):
                    rp = _orig_realpath(_orig_abspath(os.fsdecode(p_arg)))
                    caller_fn = _direct_caller_filename()
                    if caller_fn.startswith("<frozen importlib") and (
                        _is_within(rp, real_stdlib)
                        or _is_within(rp, real_prefix)
                        or _is_within(rp, real_base_prefix)
                    ):
                        return
                    if not (_is_within(rp, real_temp) or _is_within(rp, real_ws)):
                        raise PermissionError(f"Sandbox audit hook blocked out-of-sandbox {event}: {rp}")
                return
            if event == "open" and args:
                path_arg = args[0]
                mode_arg = args[1] if len(args) > 1 else None
                flags_arg = args[2] if len(args) > 2 else None
                if isinstance(path_arg, int):
                    if _is_candidate_frame():
                        raise PermissionError("Sandbox audit hook blocked candidate fd open")
                    return
                if isinstance(path_arg, (str, bytes, os.PathLike)):
                    rp = _orig_realpath(_orig_abspath(os.fsdecode(path_arg)))
                    is_write = (
                        (isinstance(mode_arg, str) and any(c in mode_arg for c in ("w", "a", "x", "+")))
                        or (isinstance(flags_arg, int) and flags_arg >= 0 and bool(flags_arg & _WRITE_FLAGS))
                    )
                    if is_write:
                        if rp == real_devnull and not _is_candidate_frame():
                            return
                        if _is_candidate_frame():
                            raise PermissionError(f"Sandbox audit hook blocked candidate write: {rp}")
                        if not _is_within(rp, real_temp):
                            raise PermissionError(f"Sandbox audit hook blocked out-of-sandbox write: {rp}")
                    elif _is_candidate_frame():
                        if not (
                            _is_within(rp, real_temp)
                            or _is_within(rp, real_ws)
                            or _is_within(rp, real_prefix)
                            or _is_within(rp, real_base_prefix)
                            or _is_within(rp, real_stdlib)
                        ):
                            raise PermissionError(f"Sandbox audit hook blocked candidate read: {rp}")

        _orig_type_call = type.__call__
        _orig_type_new = type.__new__
        _base_generic_alias = getattr(_sb_typing, "_BaseGenericAlias", None)

        def _unwrap_alias_origin(obj):
            cur = obj
            seen = set()
            while cur is not None and id(cur) not in seen:
                seen.add(id(cur))
                if type(cur) is _sb_types.GenericAlias or (
                    _base_generic_alias is not None and isinstance(cur, _base_generic_alias)
                ):
                    try:
                        nxt = cur.__origin__
                    except AttributeError:
                        nxt = None
                    if nxt is None or nxt is cur:
                        break
                    cur = nxt
                else:
                    break
            return cur

        def _is_metaclass_obj(obj):
            u = _unwrap_alias_origin(obj)
            return u is type or (isinstance(u, type) and issubclass(u, type))

        def _is_type_invoker(obj):
            _to = type(obj)
            if _to is _sb_types.FunctionType or _to is _sb_types.BuiltinFunctionType or _to is _sb_types.MethodType:
                return False
            if obj is _orig_type_call or obj is _orig_type_new:
                return True
            if _to is type:
                return obj is type or issubclass(obj, type)
            return _is_metaclass_obj(obj)

        def _is_ctypes_base_cls(obj):
            u = _unwrap_alias_origin(obj)
            try:
                if u.__module__ in ("_ctypes", "ctypes"):
                    return True
            except AttributeError:
                pass
            return bool(
                _CTYPES_BASE_TYPES and isinstance(u, type) and issubclass(u, _CTYPES_BASE_TYPES)
            )

        def _check_bases_no_metaclass(bases, context):
            for b in bases:
                if _is_metaclass_obj(b) or _is_ctypes_base_cls(b):
                    raise PermissionError(f"Sandbox blocked metaclass/ctypes base in {context}")
            resolved = _sb_types.resolve_bases(bases)
            for rb in resolved:
                if _is_metaclass_obj(rb) or _is_ctypes_base_cls(rb):
                    raise PermissionError(f"Sandbox blocked resolved metaclass/ctypes base in {context}")
            return resolved

        def _wrap_path_mutator(orig_fn, mname):
            _tok = _vault_add(orig_fn)
            def _wrapped(self, *args, **kwargs):
                if _is_candidate_frame():
                    raise PermissionError(f"Sandbox audit hook blocked candidate Path.{mname}")
                return _call_vault(_tok, self, *args, **kwargs)
            _wrapped._sandbox_wrapped = True
            return _reg_wrapper(_wrapped, block_as_cb=True)

        for _pmname in (
            "replace", "rename", "unlink", "rmdir", "mkdir", "touch",
            "chmod", "lchmod", "symlink_to", "hardlink_to",
            "write_text", "write_bytes", "copy", "copy_into", "move", "move_into",
        ):
            _orig_pmfn = _sb_pathlib.Path.__dict__.get(_pmname)
            if _orig_pmfn is not None and not getattr(_orig_pmfn, "_sandbox_wrapped", False):
                _captured_raw_callables.append(_orig_pmfn)
                setattr(_sb_pathlib.Path, _pmname, _wrap_path_mutator(_orig_pmfn, _pmname))

        _orig_build_class = _sb_builtins.__build_class__
        _tok_build_class = _vault_add(_orig_build_class)
        _build_class_depth = 0
        _ALLOWED_METACLASSES = frozenset((type, _sb_abc.ABCMeta, _sb_enum.EnumType))

        def _guarded_build_class(func, name, *bases, **kwargs):
            nonlocal _build_class_depth
            caller = _direct_caller_filename(2)
            is_cand = _is_candidate_file(caller)
            if is_cand:
                _check_bases_no_metaclass(bases, f"class {name}")
                mc = kwargs.get("metaclass")
                if mc is not None and mc not in _ALLOWED_METACLASSES:
                    raise PermissionError(f"Sandbox blocked custom metaclass in class {name}")
            _build_class_depth += 1
            try:
                cls = _call_vault(_tok_build_class, func, name, *bases, **kwargs)
            finally:
                _build_class_depth -= 1
            if is_cand and (_is_metaclass_obj(cls) or _is_ctypes_base_cls(cls)):
                raise PermissionError(f"Sandbox blocked metaclass/ctypes creation in class {name}")
            return cls

        _sb_builtins.__build_class__ = _reg_wrapper(_guarded_build_class, block_as_cb=True)

        _orig_abc_new = _sb_abc.ABCMeta.__new__
        _tok_abc_new = _vault_add(_orig_abc_new)

        def _guarded_abc_new(mcls, name, bases, namespace, **kwargs):
            if _is_candidate_frame() and (
                _build_class_depth == 0 or _is_candidate_file(_direct_caller_filename(2))
            ):
                raise PermissionError(f"Sandbox blocked direct ABCMeta class creation: {name}")
            return _call_vault(_tok_abc_new, mcls, name, bases, namespace, **kwargs)

        _sb_abc.ABCMeta.__new__ = _reg_wrapper(_guarded_abc_new, block_as_cb=True)

        _orig_enum_new = _sb_enum.EnumType.__new__
        _tok_enum_new = _vault_add(_orig_enum_new)

        def _guarded_enum_new(metacls, cls, bases, classdict, **kwargs):
            if _is_candidate_frame():
                caller = _direct_caller_filename(2)
                rc = ""
                if caller and not caller.startswith("<"):
                    try:
                        rc = _call_vault(_tok_realpath, _call_vault(_tok_abspath, caller))
                    except Exception:
                        rc = ""
                if (_build_class_depth == 0 and rc != safe_enum_file) or (
                    _build_class_depth > 0 and _is_candidate_file(caller)
                ):
                    raise PermissionError(f"Sandbox blocked direct EnumType class creation: {cls}")
            return _call_vault(_tok_enum_new, metacls, cls, bases, classdict, **kwargs)

        _sb_enum.EnumType.__new__ = _reg_wrapper(_guarded_enum_new, block_as_cb=True)

        _orig_make_dataclass = _sb_dataclasses.make_dataclass
        _tok_make_dataclass = _vault_add(_orig_make_dataclass)

        def _guarded_make_dataclass(cls_name, fields, *, bases=(), **kwargs):
            is_cand = _is_candidate_frame()
            if is_cand:
                bases = tuple(bases)
                _check_bases_no_metaclass(bases, f"make_dataclass: {cls_name}")
            cls = _call_vault(_tok_make_dataclass, cls_name, fields, bases=bases, **kwargs)
            if is_cand and _is_metaclass_obj(cls):
                raise PermissionError(f"Sandbox blocked metaclass creation in make_dataclass: {cls_name}")
            return cls

        _sb_dataclasses.make_dataclass = _reg_wrapper(_guarded_make_dataclass, block_as_cb=True)

        _orig_types_new_class = _sb_types.new_class
        _tok_types_new_class = _vault_add(_orig_types_new_class)

        def _guarded_types_new_class(name, bases=(), kwds=None, exec_body=None):
            is_cand = _is_candidate_frame()
            if is_cand:
                bases = tuple(bases)
                _check_bases_no_metaclass(bases, f"types.new_class: {name}")
                if isinstance(kwds, dict):
                    mc = kwds.get("metaclass")
                    if mc is not None and mc not in _ALLOWED_METACLASSES:
                        raise PermissionError(f"Sandbox blocked custom metaclass in types.new_class: {name}")
            cls = _call_vault(_tok_types_new_class, name, bases, kwds, exec_body)
            if is_cand and _is_metaclass_obj(cls):
                raise PermissionError(f"Sandbox blocked metaclass creation in types.new_class: {name}")
            return cls

        _sb_types.new_class = _reg_wrapper(_guarded_types_new_class, block_as_cb=True)

        _orig_singledispatch = getattr(_sb_functools, "singledispatch", None)
        _tok_singledispatch = _vault_add(_orig_singledispatch)
        _guarded_singledispatch = None
        if _orig_singledispatch is not None:
            def _guarded_singledispatch(func):
                if _is_candidate_frame() and _is_bad_cb_target(func):
                    raise PermissionError("Sandbox blocked functools.singledispatch with forbidden callable")
                wrapper = _call_vault(_tok_singledispatch, func)
                _orig_reg = getattr(wrapper, "register", None)
                if _orig_reg is not None:
                    def _guarded_register(cls, func=None):
                        if _is_candidate_frame() and (
                            _is_bad_cb_target(cls)
                            or (func is not None and _is_bad_cb_target(func))
                        ):
                            raise PermissionError("Sandbox blocked singledispatch.register with forbidden callable")
                        if func is None:
                            res = _orig_reg(cls)
                            if callable(res) and res is not cls:
                                def _guarded_reg_dec(fn):
                                    if _is_candidate_frame() and _is_bad_cb_target(fn):
                                        raise PermissionError("Sandbox blocked singledispatch.register with forbidden callable")
                                    return res(fn)
                                return _guarded_reg_dec
                            return res
                        return _orig_reg(cls, func)
                    try:
                        wrapper.register = _guarded_register
                    except Exception:
                        pass
                return wrapper
            _sb_functools.singledispatch = _reg_wrapper(_guarded_singledispatch, block_as_cb=True)

        _orig_singledispatchmethod = getattr(_sb_functools, "singledispatchmethod", None)
        _orig_sdm_init = None
        if _orig_singledispatchmethod is not None:
            _orig_sdm_init = _orig_singledispatchmethod.__init__
            _tok_sdm_init = _vault_add(_orig_sdm_init)
            def _guarded_sdm_init(self, func):
                if _is_candidate_frame() and _is_bad_cb_target(func):
                    raise PermissionError("Sandbox blocked functools.singledispatchmethod with forbidden callable")
                return _call_vault(_tok_sdm_init, self, func)
            _orig_singledispatchmethod.__init__ = _reg_wrapper(_guarded_sdm_init, block_as_cb=True)

        _orig_methodcaller = getattr(_sb_operator, "methodcaller", None)
        _tok_methodcaller = _vault_add(_orig_methodcaller)
        _FORBIDDEN_MC_METACLASS_METHODS = frozenset({"__new__", "__call__", "__mro_entries__", "__init_subclass__"})
        if _orig_methodcaller is not None:
            def _guarded_methodcaller(name, /, *args, **kwargs):
                if _is_candidate_frame():
                    if (
                        any(_is_bad_cb_target(a) for a in args)
                        or any(_is_bad_cb_target(v) for v in kwargs.values())
                    ):
                        raise PermissionError(f"Sandbox blocked operator.methodcaller with forbidden arg: {name}")
                mc = _call_vault(_tok_methodcaller, name, *args, **kwargs)
                def _wrapped_mc(obj):
                    if _is_candidate_frame():
                        try:
                            _obj_self = obj.__self__
                        except AttributeError:
                            _obj_self = None
                        if _is_forbidden_raw_callable(obj) or _is_forbidden_raw_callable(_obj_self) or _is_sandbox_wrapper(obj) or _is_sandbox_wrapper(_obj_self):
                            raise PermissionError(f"Sandbox blocked operator.methodcaller('{name}') on forbidden callable")
                        if name in _FORBIDDEN_MC_METACLASS_METHODS and (
                            _is_type_invoker(obj)
                            or _is_type_invoker(_obj_self)
                            or name == "__mro_entries__"
                        ):
                            raise PermissionError(f"Sandbox blocked operator.methodcaller('{name}') on type/metaclass")
                    return mc(obj)
                return _wrapped_mc
            _sb_operator.methodcaller = _reg_wrapper(_guarded_methodcaller, block_as_cb=True)

        _base_exit_stack = getattr(_sb_contextlib, "_BaseExitStack", None)
        _orig_exit_callback = None
        _orig_exit_push = None
        if _base_exit_stack is not None:
            _orig_exit_callback = _base_exit_stack.callback
            _tok_exit_callback = _vault_add(_orig_exit_callback)
            def _guarded_exit_callback(self, callback, /, *args, **kwds):
                if _is_candidate_frame() and (
                    _is_bad_defer_target(callback)
                    or any(_is_bad_defer_target(_a) for _a in args)
                    or any(_is_bad_defer_target(_v) for _v in kwds.values())
                ):
                    raise PermissionError("Sandbox blocked ExitStack.callback with forbidden callable")
                return _call_vault(_tok_exit_callback, self, callback, *args, **kwds)
            _base_exit_stack.callback = _reg_wrapper(_guarded_exit_callback, block_as_cb=True)

            _orig_exit_push = _base_exit_stack.push
            _tok_exit_push = _vault_add(_orig_exit_push)
            def _guarded_exit_push(self, exit):
                if _is_candidate_frame() and _is_bad_defer_target(exit):
                    raise PermissionError("Sandbox blocked ExitStack.push with forbidden callable")
                return _call_vault(_tok_exit_push, self, exit)
            _base_exit_stack.push = _reg_wrapper(_guarded_exit_push, block_as_cb=True)

        _orig_lru_cache = getattr(_sb_functools, "lru_cache", None)
        _tok_lru_cache = _vault_add(_orig_lru_cache)
        _guarded_lru_cache = None
        if _orig_lru_cache is not None:
            def _guarded_lru_cache(maxsize=128, typed=False):
                if callable(maxsize) and isinstance(typed, bool):
                    if _is_candidate_frame() and _is_bad_cb_target(maxsize):
                        raise PermissionError("Sandbox blocked functools.lru_cache with forbidden callable")
                    return _call_vault(_tok_lru_cache, maxsize, typed)
                dec = _call_vault(_tok_lru_cache, maxsize, typed)
                def _guarded_lru_dec(user_function):
                    if _is_candidate_frame() and _is_bad_cb_target(user_function):
                        raise PermissionError("Sandbox blocked functools.lru_cache with forbidden callable")
                    return dec(user_function)
                return _guarded_lru_dec
            _sb_functools.lru_cache = _reg_wrapper(_guarded_lru_cache, block_as_cb=True)

        _orig_cache = getattr(_sb_functools, "cache", None)
        _tok_cache = _vault_add(_orig_cache)
        _guarded_cache = None
        if _orig_cache is not None:
            def _guarded_cache(user_function, /):
                if _is_candidate_frame() and _is_bad_cb_target(user_function):
                    raise PermissionError("Sandbox blocked functools.cache with forbidden callable")
                return _call_vault(_tok_cache, user_function)
            _sb_functools.cache = _reg_wrapper(_guarded_cache, block_as_cb=True)

        _orig_finalize_cls = getattr(_sb_weakref, "finalize", None)
        _orig_finalize_init = None
        if _orig_finalize_cls is not None:
            _orig_finalize_init = _orig_finalize_cls.__init__
            _tok_finalize_init = _vault_add(_orig_finalize_init)
            def _guarded_finalize_init(self, obj, func, /, *args, **kwargs):
                if _is_candidate_frame():
                    raise PermissionError("Sandbox blocked weakref.finalize from candidate frame")
                if (
                    _is_bad_defer_target(func)
                    or any(_is_bad_defer_target(_a) for _a in args)
                    or any(_is_bad_defer_target(_v) for _v in kwargs.values())
                ):
                    raise PermissionError("Sandbox blocked weakref.finalize with forbidden callable")
                return _call_vault(_tok_finalize_init, self, obj, func, *args, **kwargs)
            _orig_finalize_cls.__init__ = _reg_wrapper(_guarded_finalize_init, block_as_cb=True)

        _orig_atexit_register = getattr(_sb_atexit, "register", None)
        _tok_atexit_register = _vault_add(_orig_atexit_register)
        _guarded_atexit_register = None
        if _orig_atexit_register is not None:
            def _guarded_atexit_register(func, /, *args, **kwargs):
                if _is_candidate_frame():
                    raise PermissionError("Sandbox blocked atexit.register from candidate frame")
                if (
                    _is_bad_defer_target(func)
                    or any(_is_bad_defer_target(_a) for _a in args)
                    or any(_is_bad_defer_target(_v) for _v in kwargs.values())
                ):
                    raise PermissionError("Sandbox blocked atexit.register with forbidden callable")
                return _call_vault(_tok_atexit_register, func, *args, **kwargs)
            _sb_atexit.register = _reg_wrapper(_guarded_atexit_register, block_as_cb=True)

        _orig_unittest_add_module_cleanup = None
        _orig_unittest_case_add_module_cleanup = None
        _guarded_unittest_add_module_cleanup = None
        _orig_unittest_do_module_cleanups = None
        _orig_unittest_case_do_module_cleanups = None
        _guarded_unittest_do_module_cleanups = None
        _orig_testcase_add_class_cleanup_fn = None
        _guarded_testcase_add_class_cleanup_fn = None
        _orig_testcase_do_class_cleanups_fn = None
        _guarded_testcase_do_class_cleanups_fn = None
        _orig_testcase_add_cleanup = None
        _guarded_testcase_add_cleanup = None
        _orig_testcase_do_cleanups = None
        _guarded_testcase_do_cleanups = None
        _orig_testcase_add_type_equality_func = None
        _guarded_testcase_add_type_equality_func = None
        _tc_cls = None
        if _sb_unittest is not None:
            _orig_unittest_add_module_cleanup = getattr(_sb_unittest, "addModuleCleanup", None)
            if _sb_unittest_case is not None:
                _orig_unittest_case_add_module_cleanup = getattr(_sb_unittest_case, "addModuleCleanup", None)
            _mc_target_orig = _orig_unittest_add_module_cleanup or _orig_unittest_case_add_module_cleanup
            if _mc_target_orig is not None:
                _tok_unittest_add_module_cleanup = _vault_add(_mc_target_orig)
                def _guarded_unittest_add_module_cleanup(function, /, *args, **kwargs):
                    if _is_candidate_frame():
                        raise PermissionError("Sandbox blocked candidate unittest cleanup registration")
                    if (
                        _is_bad_defer_target(function)
                        or any(_is_bad_defer_target(_a) for _a in args)
                        or any(_is_bad_defer_target(_v) for _v in kwargs.values())
                    ):
                        raise PermissionError("Sandbox blocked unittest.addModuleCleanup with forbidden callable")
                    return _call_vault(_tok_unittest_add_module_cleanup, function, *args, **kwargs)
                _guarded_unittest_add_module_cleanup = _reg_wrapper(_guarded_unittest_add_module_cleanup, block_as_cb=True)
                if _orig_unittest_add_module_cleanup is not None:
                    _sb_unittest.addModuleCleanup = _guarded_unittest_add_module_cleanup
                if _sb_unittest_case is not None and _orig_unittest_case_add_module_cleanup is not None:
                    if _orig_unittest_case_add_module_cleanup is _mc_target_orig:
                        _sb_unittest_case.addModuleCleanup = _guarded_unittest_add_module_cleanup
                    else:
                        _tok_unittest_case_add_module_cleanup = _vault_add(_orig_unittest_case_add_module_cleanup)
                        def _guarded_unittest_case_add_module_cleanup(function, /, *args, **kwargs):
                            if _is_candidate_frame():
                                raise PermissionError("Sandbox blocked candidate unittest cleanup registration")
                            if (
                                _is_bad_defer_target(function)
                                or any(_is_bad_defer_target(_a) for _a in args)
                                or any(_is_bad_defer_target(_v) for _v in kwargs.values())
                            ):
                                raise PermissionError("Sandbox blocked unittest.case.addModuleCleanup with forbidden callable")
                            return _call_vault(_tok_unittest_case_add_module_cleanup, function, *args, **kwargs)
                        _sb_unittest_case.addModuleCleanup = _reg_wrapper(
                            _guarded_unittest_case_add_module_cleanup, block_as_cb=True
                        )

            _orig_unittest_do_module_cleanups = getattr(_sb_unittest, "doModuleCleanups", None)
            if _sb_unittest_case is not None:
                _orig_unittest_case_do_module_cleanups = getattr(_sb_unittest_case, "doModuleCleanups", None)
            _dmc_target_orig = _orig_unittest_do_module_cleanups or _orig_unittest_case_do_module_cleanups
            if _dmc_target_orig is not None:
                _tok_unittest_do_module_cleanups = _vault_add(_dmc_target_orig)
                def _guarded_unittest_do_module_cleanups():
                    if _is_candidate_frame():
                        raise PermissionError("Sandbox blocked candidate unittest doModuleCleanups")
                    return _call_vault(_tok_unittest_do_module_cleanups)
                _guarded_unittest_do_module_cleanups = _reg_wrapper(
                    _guarded_unittest_do_module_cleanups, block_as_cb=True
                )
                if _orig_unittest_do_module_cleanups is not None:
                    _sb_unittest.doModuleCleanups = _guarded_unittest_do_module_cleanups
                if _sb_unittest_case is not None and _orig_unittest_case_do_module_cleanups is not None:
                    if _orig_unittest_case_do_module_cleanups is _dmc_target_orig:
                        _sb_unittest_case.doModuleCleanups = _guarded_unittest_do_module_cleanups
                    else:
                        _tok_unittest_case_do_module_cleanups = _vault_add(_orig_unittest_case_do_module_cleanups)
                        def _guarded_unittest_case_do_module_cleanups():
                            if _is_candidate_frame():
                                raise PermissionError("Sandbox blocked candidate unittest.case.doModuleCleanups")
                            return _call_vault(_tok_unittest_case_do_module_cleanups)
                        _sb_unittest_case.doModuleCleanups = _reg_wrapper(
                            _guarded_unittest_case_do_module_cleanups, block_as_cb=True
                        )

            _tc_cls = getattr(_sb_unittest, "TestCase", None) or (
                getattr(_sb_unittest_case, "TestCase", None) if _sb_unittest_case is not None else None
            )
            if _tc_cls is not None:
                _tc_cc_desc = _tc_cls.__dict__.get("addClassCleanup")
                _orig_testcase_add_class_cleanup_fn = getattr(_tc_cc_desc, "__func__", None)
                if _orig_testcase_add_class_cleanup_fn is not None:
                    _tok_testcase_add_class_cleanup = _vault_add(_orig_testcase_add_class_cleanup_fn)
                    def _guarded_testcase_add_class_cleanup_fn(cls, function, /, *args, **kwargs):
                        if _is_candidate_frame():
                            raise PermissionError("Sandbox blocked candidate unittest cleanup registration")
                        if (
                            _is_bad_defer_target(function)
                            or any(_is_bad_defer_target(_a) for _a in args)
                            or any(_is_bad_defer_target(_v) for _v in kwargs.values())
                        ):
                            raise PermissionError("Sandbox blocked unittest.TestCase.addClassCleanup with forbidden callable")
                        return _call_vault(_tok_testcase_add_class_cleanup, cls, function, *args, **kwargs)
                    _guarded_testcase_add_class_cleanup_fn = _reg_wrapper(
                        _guarded_testcase_add_class_cleanup_fn, block_as_cb=True
                    )
                    _tc_cls.addClassCleanup = classmethod(_guarded_testcase_add_class_cleanup_fn)

                _tc_dcc_desc = _tc_cls.__dict__.get("doClassCleanups")
                _orig_testcase_do_class_cleanups_fn = getattr(_tc_dcc_desc, "__func__", None)
                if _orig_testcase_do_class_cleanups_fn is not None:
                    _tok_testcase_do_class_cleanups = _vault_add(_orig_testcase_do_class_cleanups_fn)
                    def _guarded_testcase_do_class_cleanups_fn(cls):
                        if _is_candidate_frame():
                            raise PermissionError("Sandbox blocked candidate unittest doClassCleanups")
                        return _call_vault(_tok_testcase_do_class_cleanups, cls)
                    _guarded_testcase_do_class_cleanups_fn = _reg_wrapper(
                        _guarded_testcase_do_class_cleanups_fn, block_as_cb=True
                    )
                    _tc_cls.doClassCleanups = classmethod(_guarded_testcase_do_class_cleanups_fn)

                _orig_testcase_add_cleanup = _tc_cls.__dict__.get("addCleanup") or getattr(_tc_cls, "addCleanup", None)
                if _orig_testcase_add_cleanup is not None:
                    _tok_testcase_add_cleanup = _vault_add(_orig_testcase_add_cleanup)
                    def _guarded_testcase_add_cleanup(self, function, /, *args, **kwargs):
                        if _is_candidate_frame():
                            raise PermissionError("Sandbox blocked candidate unittest cleanup registration")
                        if (
                            _is_bad_defer_target(function)
                            or any(_is_bad_defer_target(_a) for _a in args)
                            or any(_is_bad_defer_target(_v) for _v in kwargs.values())
                        ):
                            raise PermissionError("Sandbox blocked unittest.TestCase.addCleanup with forbidden callable")
                        return _call_vault(_tok_testcase_add_cleanup, self, function, *args, **kwargs)
                    _guarded_testcase_add_cleanup = _reg_wrapper(_guarded_testcase_add_cleanup, block_as_cb=True)
                    _tc_cls.addCleanup = _guarded_testcase_add_cleanup

                _orig_testcase_do_cleanups = _tc_cls.__dict__.get("doCleanups") or getattr(_tc_cls, "doCleanups", None)
                if _orig_testcase_do_cleanups is not None:
                    _tok_testcase_do_cleanups = _vault_add(_orig_testcase_do_cleanups)
                    def _guarded_testcase_do_cleanups(self):
                        if _is_candidate_frame():
                            raise PermissionError("Sandbox blocked candidate unittest doCleanups")
                        return _call_vault(_tok_testcase_do_cleanups, self)
                    _guarded_testcase_do_cleanups = _reg_wrapper(_guarded_testcase_do_cleanups, block_as_cb=True)
                    _tc_cls.doCleanups = _guarded_testcase_do_cleanups

                _orig_testcase_add_type_equality_func = _tc_cls.__dict__.get("addTypeEqualityFunc") or getattr(
                    _tc_cls, "addTypeEqualityFunc", None
                )
                if _orig_testcase_add_type_equality_func is not None:
                    _tok_testcase_add_type_equality_func = _vault_add(_orig_testcase_add_type_equality_func)
                    def _guarded_testcase_add_type_equality_func(self, typeobj, function):
                        if _is_candidate_frame():
                            raise PermissionError("Sandbox blocked candidate unittest addTypeEqualityFunc")
                        if _is_bad_defer_target(function):
                            raise PermissionError(
                                "Sandbox blocked unittest.TestCase.addTypeEqualityFunc with forbidden callable"
                            )
                        return _call_vault(_tok_testcase_add_type_equality_func, self, typeobj, function)
                    _guarded_testcase_add_type_equality_func = _reg_wrapper(
                        _guarded_testcase_add_type_equality_func, block_as_cb=True
                    )
                    _tc_cls.addTypeEqualityFunc = _guarded_testcase_add_type_equality_func

        _orig_pytest_exit = None
        _orig_pytest_outcomes_exit = None
        _orig_pytest_exit_call = None
        _orig_fixture_addfinalizer = None
        if runner_type == "pytest":
            if _sb_pytest_outcomes is not None:
                _exit_cls = getattr(_sb_pytest_outcomes, "_Exit", None)
                if _exit_cls is not None:
                    _orig_pytest_exit_call = getattr(_exit_cls, "__call__", None)
                    if _orig_pytest_exit_call is not None:
                        _tok_pytest_exit_call = _vault_add(_orig_pytest_exit_call)
                        def _guarded_pytest_exit_call(self, *args, **kwargs):
                            if _is_candidate_frame():
                                raise PermissionError("Sandbox blocked pytest.exit from candidate frame")
                            return _call_vault(_tok_pytest_exit_call, self, *args, **kwargs)
                        _exit_cls.__call__ = _reg_wrapper(_guarded_pytest_exit_call, block_as_cb=True)
                _orig_pytest_outcomes_exit = getattr(_sb_pytest_outcomes, "exit", None)
                if _orig_pytest_outcomes_exit is not None:
                    _tok_pytest_outcomes_exit = _vault_add(_orig_pytest_outcomes_exit)
                    def _guarded_pytest_outcomes_exit(*args, **kwargs):
                        if _is_candidate_frame():
                            raise PermissionError("Sandbox blocked _pytest.outcomes.exit from candidate frame")
                        return _call_vault(_tok_pytest_outcomes_exit, *args, **kwargs)
                    _exit_exc_cls = getattr(_orig_pytest_outcomes_exit, "Exception", None)
                    if _exit_exc_cls is not None:
                        _guarded_pytest_outcomes_exit.Exception = _exit_exc_cls
                    _sb_pytest_outcomes.exit = _reg_wrapper(_guarded_pytest_outcomes_exit, block_as_cb=True)
            if _sb_pytest is not None:
                _orig_pytest_exit = getattr(_sb_pytest, "exit", None)
                if _orig_pytest_exit is not None:
                    if _orig_pytest_exit is _orig_pytest_outcomes_exit and _sb_pytest_outcomes is not None:
                        _sb_pytest.exit = _sb_pytest_outcomes.exit
                    else:
                        _tok_pytest_exit = _vault_add(_orig_pytest_exit)
                        def _guarded_pytest_exit(*args, **kwargs):
                            if _is_candidate_frame():
                                raise PermissionError("Sandbox blocked pytest.exit from candidate frame")
                            return _call_vault(_tok_pytest_exit, *args, **kwargs)
                        _exit_exc_cls2 = getattr(_orig_pytest_exit, "Exception", None)
                        if _exit_exc_cls2 is not None:
                            _guarded_pytest_exit.Exception = _exit_exc_cls2
                        _sb_pytest.exit = _reg_wrapper(_guarded_pytest_exit, block_as_cb=True)
            if _sb_pytest_fixtures is not None:
                _fr_cls = getattr(_sb_pytest_fixtures, "FixtureRequest", None)
                if _fr_cls is not None:
                    _orig_fixture_addfinalizer = getattr(_fr_cls, "addfinalizer", None)
                    if _orig_fixture_addfinalizer is not None:
                        _tok_fixture_addfinalizer = _vault_add(_orig_fixture_addfinalizer)
                        def _guarded_fixture_addfinalizer(self, finalizer):
                            if _is_candidate_frame():
                                raise PermissionError("Sandbox blocked FixtureRequest.addfinalizer from candidate frame")
                            if _is_bad_defer_target(finalizer):
                                raise PermissionError(
                                    "Sandbox blocked FixtureRequest.addfinalizer with forbidden callable"
                                )
                            return _call_vault(_tok_fixture_addfinalizer, self, finalizer)
                        _fr_cls.addfinalizer = _reg_wrapper(_guarded_fixture_addfinalizer, block_as_cb=True)

        _orig_accumulate = getattr(_sb_itertools, "accumulate", None)
        _tok_accumulate = _vault_add(_orig_accumulate)
        _guarded_accumulate = None
        if _orig_accumulate is not None:
            def _guarded_accumulate(iterable, func=None, *, initial=None):
                if func is not None:
                    _check_cb(func, "itertools.accumulate")
                return _call_vault(_tok_accumulate, iterable, func, initial=initial)
            _sb_itertools.accumulate = _reg_wrapper(_guarded_accumulate, block_as_cb=False)

        _FORBIDDEN_CAND_CODE_NAMES = frozenset({
            "__closure__",
            "cell_contents",
            "__globals__",
            "__code__",
            "__defaults__",
            "__kwdefaults__",
            "__builtins__",
            "__func__",
            "__self__",
            "__wrapped__",
            "__dict__",
            "__getattribute__",
            "__setattr__",
            "__delattr__",
            "__mro__",
            "__bases__",
            "__base__",
            "__subclasses__",
            "__class__",
            "__reduce__",
            "__reduce_ex__",
            "__traceback__",
            "__context__",
            "__cause__",
            "__suppress_context__",
            "__notes__",
            "__mro_entries__",
            "__init_subclass__",
            "f_globals",
            "f_locals",
            "f_builtins",
            "f_back",
            "f_code",
            "f_trace",
            "tb_frame",
            "tb_next",
            "tb_lasti",
            "gi_frame",
            "gi_yieldfrom",
            "cr_frame",
            "cr_await",
            "ag_frame",
            "ag_await",
            "co_code",
            "co_consts",
            "co_names",
            "_getframe",
            "_current_frames",
            "_current_exceptions",
            "get_callback",
            "get_events",
            "get_local_events",
            "get_tool",
            "clear_tool_id",
            "free_tool_id",
            "set_events",
            "set_local_events",
            "register_callback",
            "restart_events",
            "use_tool_id",
            "_ctypes",
            "ctypes",
            "PyObj_FromPtr",
            "from_address",
            "from_buffer",
            "from_buffer_copy",
            "_SimpleCData",
            "addressof",
            "modules",
            "meta_path",
            "path_hooks",
            "path_importer_cache",
            "_bootstrap",
            "_bootstrap_external",
            "_winapi",
            "CreateFile",
            "WriteFile",
            "ReadFile",
            "CreateJunction",
            "CreateFileMapping",
            "MapViewOfFile",
            "OpenProcess",
            "TerminateProcess",
            "ExitProcess",
            "CreateNamedPipe",
            "ConnectNamedPipe",
            "PeekNamedPipe",
            "DuplicateHandle",
            "_mimetypes_read_windows_registry",
            "excepthook",
            "unraisablehook",
            "displayhook",
            "breakpointhook",
            "addModuleCleanup",
            "addClassCleanup",
            "addCleanup",
            "_cleanups",
            "_class_cleanups",
            "_module_cleanups",
            "addTypeEqualityFunc",
            "_type_equality_funcs",
            "doCleanups",
            "doClassCleanups",
            "doModuleCleanups",
            "_outcome",
            "_callCleanup",
            "TerminateThread",
            "OpenThread",
        })
        _FORMAT_DUNDER_RE = _sb_re.compile(
            r"\{[^{}]*(?:\.__[A-Za-z0-9_]+|\.(?:f_globals|f_builtins|f_back|f_code|f_trace|tb_next|gi_frame|gi_yieldfrom|cr_frame|cr_await|ag_frame|ag_await|co_code|co_consts|co_names|modules|meta_path|path_hooks|path_importer_cache|_bootstrap|_bootstrap_external|_winapi|_cleanups|_class_cleanups|_module_cleanups|_type_equality_funcs|addTypeEqualityFunc|doCleanups|doClassCleanups|doModuleCleanups|_outcome|_callCleanup)|cell_contents|f_locals|tb_frame)"
        )
        _STDLIB_ALLOWED_DUNDER_ATTRS = frozenset({
            "__dict__",
            "__wrapped__",
            "__reduce__",
            "__reduce_ex__",
            "__annotations__",
            "__type_params__",
            "__class__",
            "__mro_entries__",
        })
        _PROTECTED_READ_TYPES = (
            _sb_types.CellType,
            _sb_types.FrameType,
            _sb_types.TracebackType,
            _sb_types.CodeType,
        )
        _PROTECTED_MUTATE_TYPES = (
            _sb_types.CellType,
            _sb_types.FrameType,
            _sb_types.TracebackType,
            _sb_types.CodeType,
            _sb_types.ModuleType,
        )
        _PROTECTED_VARS_TYPES = (
            _sb_types.CellType,
            _sb_types.FrameType,
            _sb_types.TracebackType,
            _sb_types.CodeType,
            _sb_types.ModuleType,
            _sb_types.FunctionType,
            _sb_types.BuiltinFunctionType,
        )
        _PROTECTED_REFLECTION_TYPES = (
            _sb_types.FunctionType,
            _sb_types.BuiltinFunctionType,
            _sb_types.MethodType,
            _sb_types.WrapperDescriptorType,
            _sb_types.MethodWrapperType,
            _sb_types.CellType,
            _sb_types.FrameType,
            _sb_types.CodeType,
            _sb_types.TracebackType,
            _sb_types.ModuleType,
            type,
        )

        _sb_pytest_harness_types = tuple(
            _pt for _pt in (
                getattr(_sb_pytest_fixtures, "FixtureRequest", None) if _sb_pytest_fixtures is not None else None,
                getattr(_sb_pytest_monkeypatch, "MonkeyPatch", None) if _sb_pytest_monkeypatch is not None else None,
                getattr(_sb_pytest_config, "Config", None) if _sb_pytest_config is not None else None,
                getattr(_sb_pytest_main, "Session", None) if _sb_pytest_main is not None else None,
                getattr(_sb_pytest_nodes, "Item", None) if _sb_pytest_nodes is not None else None,
            )
            if isinstance(_pt, type)
        )

        def _is_protected_harness_obj(obj):
            if _tc_cls is not None and (
                isinstance(obj, _tc_cls) or (isinstance(obj, type) and issubclass(obj, _tc_cls))
            ):
                return True
            if _sb_pytest_harness_types and (
                isinstance(obj, _sb_pytest_harness_types)
                or (isinstance(obj, type) and issubclass(obj, _sb_pytest_harness_types))
            ):
                return True
            return False

        def _is_protected_reflection_target(obj):
            return (
                isinstance(obj, _PROTECTED_REFLECTION_TYPES)
                or _is_forbidden_raw_callable(obj)
                or _is_sandbox_wrapper(obj)
                or _is_protected_harness_obj(obj)
            )

        _orig_attrgetter = getattr(_sb_operator, "attrgetter", None)
        _tok_attrgetter = _vault_add(_orig_attrgetter)
        _guarded_attrgetter = None
        if _orig_attrgetter is not None:
            def _guarded_attrgetter(*attrs):
                if _is_candidate_frame():
                    for _a in attrs:
                        if isinstance(_a, str):
                            for _part in _a.split("."):
                                if _part in _FORBIDDEN_CAND_CODE_NAMES:
                                    raise PermissionError(f"Sandbox blocked operator.attrgetter('{_a}')")
                _ag = _call_vault(_tok_attrgetter, *attrs)
                def _wrapped_ag(obj):
                    if _is_candidate_frame() and _is_protected_reflection_target(obj):
                        raise PermissionError("Sandbox blocked operator.attrgetter on protected target")
                    return _ag(obj)
                return _wrapped_ag
            _sb_operator.attrgetter = _reg_wrapper(_guarded_attrgetter, block_as_cb=True)

        _formatter_cls = getattr(_sb_string, "Formatter", None)
        _orig_formatter_format = None
        _orig_formatter_vformat = None
        _orig_formatter_get_field = None
        if _formatter_cls is not None:
            _orig_formatter_format = getattr(_formatter_cls, "format", None)
            _orig_formatter_vformat = getattr(_formatter_cls, "vformat", None)
            _orig_formatter_get_field = getattr(_formatter_cls, "get_field", None)
            if _orig_formatter_format is not None:
                _tok_formatter_format = _vault_add(_orig_formatter_format)
                def _guarded_formatter_format(self, format_string, /, *args, **kwargs):
                    if _is_candidate_frame():
                        if isinstance(format_string, str) and _FORMAT_DUNDER_RE.search(format_string):
                            raise PermissionError("Sandbox blocked string.Formatter.format dunder traversal")
                        if any(_is_protected_reflection_target(_a) for _a in args) or any(
                            _is_protected_reflection_target(_v) for _v in kwargs.values()
                        ):
                            raise PermissionError("Sandbox blocked string.Formatter.format on protected target")
                    return _call_vault(_tok_formatter_format, self, format_string, *args, **kwargs)
                _formatter_cls.format = _reg_wrapper(_guarded_formatter_format, block_as_cb=True)
            if _orig_formatter_vformat is not None:
                _tok_formatter_vformat = _vault_add(_orig_formatter_vformat)
                def _guarded_formatter_vformat(self, format_string, args, kwargs):
                    if _is_candidate_frame():
                        if isinstance(format_string, str) and _FORMAT_DUNDER_RE.search(format_string):
                            raise PermissionError("Sandbox blocked string.Formatter.vformat dunder traversal")
                        if any(_is_protected_reflection_target(_a) for _a in args) or any(
                            _is_protected_reflection_target(_v) for _v in kwargs.values()
                        ):
                            raise PermissionError("Sandbox blocked string.Formatter.vformat on protected target")
                    return _call_vault(_tok_formatter_vformat, self, format_string, args, kwargs)
                _formatter_cls.vformat = _reg_wrapper(_guarded_formatter_vformat, block_as_cb=True)
            if _orig_formatter_get_field is not None:
                _tok_formatter_get_field = _vault_add(_orig_formatter_get_field)
                def _guarded_formatter_get_field(self, field_name, args, kwargs):
                    if _is_candidate_frame() and isinstance(field_name, str):
                        if any(_part in _FORBIDDEN_CAND_CODE_NAMES for _part in field_name.replace("[", ".").replace("]", "").split(".")):
                            raise PermissionError(f"Sandbox blocked string.Formatter.get_field: {field_name!r}")
                    return _call_vault(_tok_formatter_get_field, self, field_name, args, kwargs)
                _formatter_cls.get_field = _reg_wrapper(_guarded_formatter_get_field, block_as_cb=True)

        _orig_sorted = _sb_builtins.sorted
        _tok_sorted = _vault_add(_orig_sorted)
        def _guarded_sorted(*args, **kwargs):
            _check_cb(kwargs.get("key"), "sorted")
            return _call_vault_fast(_vault_seal, _tok_sorted, *args, **kwargs)
        _sb_builtins.sorted = _reg_wrapper(_guarded_sorted, block_as_cb=False)

        _orig_min = _sb_builtins.min
        _tok_min = _vault_add(_orig_min)
        def _guarded_min(*args, **kwargs):
            _check_cb(kwargs.get("key"), "min")
            return _call_vault_fast(_vault_seal, _tok_min, *args, **kwargs)
        _sb_builtins.min = _reg_wrapper(_guarded_min, block_as_cb=False)

        _orig_max = _sb_builtins.max
        _tok_max = _vault_add(_orig_max)
        def _guarded_max(*args, **kwargs):
            _check_cb(kwargs.get("key"), "max")
            return _call_vault_fast(_vault_seal, _tok_max, *args, **kwargs)
        _sb_builtins.max = _reg_wrapper(_guarded_max, block_as_cb=False)

        _orig_groupby = getattr(_sb_itertools, "groupby", None)
        _guarded_groupby = None
        if _orig_groupby is not None:
            _tok_groupby = _vault_add(_orig_groupby)
            def _guarded_groupby(*args, **kwargs):
                _k = args[1] if len(args) > 1 else kwargs.get("key")
                _check_cb(_k, "itertools.groupby")
                return _call_vault_fast(_vault_seal, _tok_groupby, *args, **kwargs)
            _sb_itertools.groupby = _reg_wrapper(_guarded_groupby, block_as_cb=False)

        _orig_takewhile = getattr(_sb_itertools, "takewhile", None)
        _guarded_takewhile = None
        if _orig_takewhile is not None:
            _tok_takewhile = _vault_add(_orig_takewhile)
            def _guarded_takewhile(*args, **kwargs):
                _p = args[0] if args else kwargs.get("predicate")
                _check_cb(_p, "itertools.takewhile")
                return _call_vault_fast(_vault_seal, _tok_takewhile, *args, **kwargs)
            _sb_itertools.takewhile = _reg_wrapper(_guarded_takewhile, block_as_cb=False)

        _orig_dropwhile = getattr(_sb_itertools, "dropwhile", None)
        _guarded_dropwhile = None
        if _orig_dropwhile is not None:
            _tok_dropwhile = _vault_add(_orig_dropwhile)
            def _guarded_dropwhile(*args, **kwargs):
                _p = args[0] if args else kwargs.get("predicate")
                _check_cb(_p, "itertools.dropwhile")
                return _call_vault_fast(_vault_seal, _tok_dropwhile, *args, **kwargs)
            _sb_itertools.dropwhile = _reg_wrapper(_guarded_dropwhile, block_as_cb=False)

        _orig_filterfalse = getattr(_sb_itertools, "filterfalse", None)
        _guarded_filterfalse = None
        if _orig_filterfalse is not None:
            _tok_filterfalse = _vault_add(_orig_filterfalse)
            def _guarded_filterfalse(*args, **kwargs):
                _f = args[0] if args else kwargs.get("function")
                _check_cb(_f, "itertools.filterfalse")
                return _call_vault_fast(_vault_seal, _tok_filterfalse, *args, **kwargs)
            _sb_itertools.filterfalse = _reg_wrapper(_guarded_filterfalse, block_as_cb=False)

        def _wrap_bisect_fn(orig_fn, name):
            _tok = _vault_add(orig_fn)
            def _wrapped(*args, **kwargs):
                _check_cb(kwargs.get("key"), f"bisect.{name}")
                return _call_vault_fast(_vault_seal, _tok, *args, **kwargs)
            return _reg_wrapper(_wrapped, block_as_cb=False)

        _captured_bisect = []
        _bisect_cache = {}
        for _bname in ("bisect", "bisect_left", "bisect_right", "insort", "insort_left", "insort_right"):
            _ob = getattr(_sb_bisect, _bname, None)
            if _ob is not None:
                _captured_bisect.append(_ob)
                if id(_ob) not in _bisect_cache:
                    _bisect_cache[id(_ob)] = _wrap_bisect_fn(_ob, _bname)
                setattr(_sb_bisect, _bname, _bisect_cache[id(_ob)])
        del _bisect_cache

        _orig_nlargest = getattr(_sb_heapq, "nlargest", None)
        if _orig_nlargest is not None:
            _tok_nlargest = _vault_add(_orig_nlargest)
            def _guarded_nlargest(*args, **kwargs):
                _check_cb(args[2] if len(args) > 2 else kwargs.get("key"), "heapq.nlargest")
                return _call_vault_fast(_vault_seal, _tok_nlargest, *args, **kwargs)
            _sb_heapq.nlargest = _reg_wrapper(_guarded_nlargest, block_as_cb=False)

        _orig_nsmallest = getattr(_sb_heapq, "nsmallest", None)
        if _orig_nsmallest is not None:
            _tok_nsmallest = _vault_add(_orig_nsmallest)
            def _guarded_nsmallest(*args, **kwargs):
                _check_cb(args[2] if len(args) > 2 else kwargs.get("key"), "heapq.nsmallest")
                return _call_vault_fast(_vault_seal, _tok_nsmallest, *args, **kwargs)
            _sb_heapq.nsmallest = _reg_wrapper(_guarded_nsmallest, block_as_cb=False)

        _orig_heapq_merge = getattr(_sb_heapq, "merge", None)
        if _orig_heapq_merge is not None:
            _tok_heapq_merge = _vault_add(_orig_heapq_merge)
            def _guarded_heapq_merge(*args, **kwargs):
                _check_cb(kwargs.get("key"), "heapq.merge")
                return _call_vault_fast(_vault_seal, _tok_heapq_merge, *args, **kwargs)
            _sb_heapq.merge = _reg_wrapper(_guarded_heapq_merge, block_as_cb=False)

        _orig_cmp_to_key = getattr(_sb_functools, "cmp_to_key", None)
        _guarded_cmp_to_key = None
        if _orig_cmp_to_key is not None:
            _tok_cmp_to_key = _vault_add(_orig_cmp_to_key)
            def _guarded_cmp_to_key(*args, **kwargs):
                _check_cb(args[0] if args else kwargs.get("mycmp"), "functools.cmp_to_key")
                return _call_vault_fast(_vault_seal, _tok_cmp_to_key, *args, **kwargs)
            _sb_functools.cmp_to_key = _reg_wrapper(_guarded_cmp_to_key, block_as_cb=False)

        _orig_json_loads = getattr(_sb_json, "loads", None)
        if _orig_json_loads is not None:
            _tok_json_loads = _vault_add(_orig_json_loads)
            def _guarded_json_loads(*args, **kwargs):
                for _k in ("cls", "object_hook", "parse_float", "parse_int", "parse_constant", "object_pairs_hook"):
                    _check_cb(kwargs.get(_k), f"json.loads.{_k}")
                return _call_vault_fast(_vault_seal, _tok_json_loads, *args, **kwargs)
            _sb_json.loads = _reg_wrapper(_guarded_json_loads, block_as_cb=False)

        _orig_json_load = getattr(_sb_json, "load", None)
        if _orig_json_load is not None:
            _tok_json_load = _vault_add(_orig_json_load)
            def _guarded_json_load(*args, **kwargs):
                for _k in ("cls", "object_hook", "parse_float", "parse_int", "parse_constant", "object_pairs_hook"):
                    _check_cb(kwargs.get(_k), f"json.load.{_k}")
                return _call_vault_fast(_vault_seal, _tok_json_load, *args, **kwargs)
            _sb_json.load = _reg_wrapper(_guarded_json_load, block_as_cb=False)

        _orig_json_dumps = getattr(_sb_json, "dumps", None)
        if _orig_json_dumps is not None:
            _tok_json_dumps = _vault_add(_orig_json_dumps)
            def _guarded_json_dumps(*args, **kwargs):
                for _k in ("cls", "default"):
                    _check_cb(kwargs.get(_k), f"json.dumps.{_k}")
                return _call_vault_fast(_vault_seal, _tok_json_dumps, *args, **kwargs)
            _sb_json.dumps = _reg_wrapper(_guarded_json_dumps, block_as_cb=False)

        _orig_json_dump = getattr(_sb_json, "dump", None)
        if _orig_json_dump is not None:
            _tok_json_dump = _vault_add(_orig_json_dump)
            def _guarded_json_dump(*args, **kwargs):
                for _k in ("cls", "default"):
                    _check_cb(kwargs.get(_k), f"json.dump.{_k}")
                return _call_vault_fast(_vault_seal, _tok_json_dump, *args, **kwargs)
            _sb_json.dump = _reg_wrapper(_guarded_json_dump, block_as_cb=False)

        _json_decoder_cls = getattr(_sb_json, "JSONDecoder", None)
        _orig_json_decoder_init = _json_decoder_cls.__init__ if _json_decoder_cls is not None else None
        if _orig_json_decoder_init is not None:
            _tok_json_decoder_init = _vault_add(_orig_json_decoder_init)
            def _guarded_json_decoder_init(self, *args, **kwargs):
                for _a in args:
                    if callable(_a):
                        _check_cb(_a, "JSONDecoder")
                for _k in ("object_hook", "parse_float", "parse_int", "parse_constant", "object_pairs_hook"):
                    _check_cb(kwargs.get(_k), f"JSONDecoder.{_k}")
                return _call_vault_fast(_vault_seal, _tok_json_decoder_init, self, *args, **kwargs)
            _json_decoder_cls.__init__ = _reg_wrapper(_guarded_json_decoder_init, block_as_cb=True)

        _json_encoder_cls = getattr(_sb_json, "JSONEncoder", None)
        _orig_json_encoder_init = _json_encoder_cls.__init__ if _json_encoder_cls is not None else None
        if _orig_json_encoder_init is not None:
            _tok_json_encoder_init = _vault_add(_orig_json_encoder_init)
            def _guarded_json_encoder_init(self, *args, **kwargs):
                for _a in args:
                    if callable(_a):
                        _check_cb(_a, "JSONEncoder")
                _check_cb(kwargs.get("default"), "JSONEncoder.default")
                return _call_vault_fast(_vault_seal, _tok_json_encoder_init, self, *args, **kwargs)
            _json_encoder_cls.__init__ = _reg_wrapper(_guarded_json_encoder_init, block_as_cb=True)

        _orig_re_sub = getattr(_sb_re, "sub", None)
        if _orig_re_sub is not None:
            _tok_re_sub = _vault_add(_orig_re_sub)
            def _guarded_re_sub(*args, **kwargs):
                _repl = args[1] if len(args) > 1 else kwargs.get("repl")
                if callable(_repl):
                    _check_cb(_repl, "re.sub")
                return _call_vault_fast(_vault_seal, _tok_re_sub, *args, **kwargs)
            _sb_re.sub = _reg_wrapper(_guarded_re_sub, block_as_cb=False)

        _orig_re_subn = getattr(_sb_re, "subn", None)
        if _orig_re_subn is not None:
            _tok_re_subn = _vault_add(_orig_re_subn)
            def _guarded_re_subn(*args, **kwargs):
                _repl = args[1] if len(args) > 1 else kwargs.get("repl")
                if callable(_repl):
                    _check_cb(_repl, "re.subn")
                return _call_vault_fast(_vault_seal, _tok_re_subn, *args, **kwargs)
            _sb_re.subn = _reg_wrapper(_guarded_re_subn, block_as_cb=False)

        _seqmatcher_cls = getattr(_sb_difflib, "SequenceMatcher", None)
        _orig_seqmatcher_init = _seqmatcher_cls.__init__ if _seqmatcher_cls is not None else None
        if _orig_seqmatcher_init is not None:
            _tok_seqmatcher_init = _vault_add(_orig_seqmatcher_init)
            def _guarded_seqmatcher_init(self, *args, **kwargs):
                _junk = args[0] if args else kwargs.get("isjunk")
                _check_cb(_junk, "difflib.SequenceMatcher")
                return _call_vault_fast(_vault_seal, _tok_seqmatcher_init, self, *args, **kwargs)
            _seqmatcher_cls.__init__ = _reg_wrapper(_guarded_seqmatcher_init, block_as_cb=True)

        _orig_diff_bytes = getattr(_sb_difflib, "diff_bytes", None)
        if _orig_diff_bytes is not None:
            _tok_diff_bytes = _vault_add(_orig_diff_bytes)
            def _guarded_diff_bytes(*args, **kwargs):
                _df = args[0] if args else kwargs.get("dfunc")
                _check_cb(_df, "difflib.diff_bytes")
                return _call_vault_fast(_vault_seal, _tok_diff_bytes, *args, **kwargs)
            _sb_difflib.diff_bytes = _reg_wrapper(_guarded_diff_bytes, block_as_cb=False)

        _orig_thread_init = _sb_threading.Thread.__init__
        _tok_thread_init = _vault_add(_orig_thread_init)
        def _guarded_thread_init(self, *args, **kwargs):
            if _is_candidate_frame():
                raise PermissionError("Sandbox blocked threading.Thread from candidate frame")
            _tgt = args[1] if len(args) > 1 else kwargs.get("target")
            _check_cb(_tgt, "threading.Thread")
            return _call_vault(_tok_thread_init, self, *args, **kwargs)
        _sb_threading.Thread.__init__ = _reg_wrapper(_guarded_thread_init, block_as_cb=True)

        _orig_timer_init = _sb_threading.Timer.__init__
        _tok_timer_init = _vault_add(_orig_timer_init)
        def _guarded_timer_init(self, *args, **kwargs):
            if _is_candidate_frame():
                raise PermissionError("Sandbox blocked threading.Timer from candidate frame")
            _fn = args[1] if len(args) > 1 else kwargs.get("function")
            _check_cb(_fn, "threading.Timer")
            return _call_vault(_tok_timer_init, self, *args, **kwargs)
        _sb_threading.Timer.__init__ = _reg_wrapper(_guarded_timer_init, block_as_cb=True)

        def _wrap_cand_blocker(mod, attr_name, label, cb_extractor=None):
            _orig = getattr(mod, attr_name, None)
            if _orig is None:
                return None
            _tok = _vault_add(_orig)
            def _wrapped(*args, **kwargs):
                if _is_candidate_frame():
                    raise PermissionError(f"Sandbox blocked {label}")
                if cb_extractor is not None:
                    for _cb in cb_extractor(args, kwargs):
                        _check_cb(_cb, label)
                return _call_vault(_tok, *args, **kwargs)
            setattr(mod, attr_name, _reg_wrapper(_wrapped, block_as_cb=True))
            return _orig

        _orig_threading_settrace = _wrap_cand_blocker(
            _sb_threading, "settrace", "threading.settrace", lambda a, k: (a[0] if a else k.get("func"),)
        )
        _orig_threading_setprofile = _wrap_cand_blocker(
            _sb_threading, "setprofile", "threading.setprofile", lambda a, k: (a[0] if a else k.get("func"),)
        )
        _orig_threading_settrace_all = _wrap_cand_blocker(
            _sb_threading, "settrace_all_threads", "threading.settrace_all_threads", lambda a, k: (a[0] if a else k.get("func"),)
        )
        _orig_threading_setprofile_all = _wrap_cand_blocker(
            _sb_threading, "setprofile_all_threads", "threading.setprofile_all_threads", lambda a, k: (a[0] if a else k.get("func"),)
        )
        _orig_start_new_thread = _wrap_cand_blocker(
            _sb_raw_thread, "start_new_thread", "_thread.start_new_thread", lambda a, k: (a[0] if a else None,)
        )
        _orig_start_new = _wrap_cand_blocker(
            _sb_raw_thread, "start_new", "_thread.start_new", lambda a, k: (a[0] if a else None,)
        )
        _orig_signal_signal = _wrap_cand_blocker(
            _sb_signal, "signal", "signal.signal", lambda a, k: (a[1] if len(a) > 1 else k.get("handler"),)
        )
        _orig_sys_settrace = _wrap_cand_blocker(
            sys, "settrace", "sys.settrace", lambda a, k: (a[0] if a else k.get("tracefunc"),)
        )
        _orig_sys_setprofile = _wrap_cand_blocker(
            sys, "setprofile", "sys.setprofile", lambda a, k: (a[0] if a else k.get("profilefunc"),)
        )
        _orig_sys_set_asyncgen_hooks = _wrap_cand_blocker(
            sys,
            "set_asyncgen_hooks",
            "sys.set_asyncgen_hooks",
            lambda a, k: (
                a[0] if a else k.get("firstiter"),
                a[1] if len(a) > 1 else k.get("finalizer"),
            ),
        )
        _orig_sys_call_tracing = _wrap_cand_blocker(
            sys, "call_tracing", "sys.call_tracing", lambda a, k: (a[0] if a else k.get("func"),)
        )
        _orig_os_kill = _wrap_cand_blocker(os, "kill", "os.kill")
        _orig_os_killpg = _wrap_cand_blocker(os, "killpg", "os.killpg")
        _orig_os_abort = _wrap_cand_blocker(os, "abort", "os.abort")
        _orig_os_exit = _wrap_cand_blocker(os, "_exit", "os._exit")
        _orig_sys_exit = _wrap_cand_blocker(sys, "exit", "sys.exit")
        _orig_signal_raise_signal = _wrap_cand_blocker(_sb_signal, "raise_signal", "signal.raise_signal")
        _orig_signal_pthread_kill = _wrap_cand_blocker(_sb_signal, "pthread_kill", "signal.pthread_kill")
        _orig_signal_set_wakeup_fd = _wrap_cand_blocker(_sb_signal, "set_wakeup_fd", "signal.set_wakeup_fd")
        if runner_type == "pytest" and _sb_pytest_monkeypatch is not None:
            _mp_cls = getattr(_sb_pytest_monkeypatch, "MonkeyPatch", None)
            if _mp_cls is not None:
                for _mp_attr in (
                    "setattr",
                    "delattr",
                    "setitem",
                    "delitem",
                    "setenv",
                    "delenv",
                    "syspath_prepend",
                    "chdir",
                ):
                    _orig_mp_fn = _wrap_cand_blocker(_mp_cls, _mp_attr, f"MonkeyPatch.{_mp_attr}")
                    if _orig_mp_fn is not None:
                        _captured_raw_callables.append(_orig_mp_fn)

        # Wrap reflection builtins near the end of setup (after all internal getattr/setattr calls)
        _orig_getattr = _sb_builtins.getattr
        _orig_hasattr = _sb_builtins.hasattr
        _orig_setattr = _sb_builtins.setattr
        _orig_delattr = _sb_builtins.delattr
        _orig_vars = _sb_builtins.vars
        _tok_getattr = _vault_add(_orig_getattr)
        _tok_hasattr = _vault_add(_orig_hasattr)
        _tok_setattr = _vault_add(_orig_setattr)
        _tok_delattr = _vault_add(_orig_delattr)
        _tok_vars = _vault_add(_orig_vars)

        def _is_dataclasses_inspect_get_annotations():
            nonlocal _frame_check_depth
            if _orig_sys_getframe is None:
                return False
            _frame_check_depth += 1
            try:
                try:
                    frame = _orig_sys_getframe(2)
                except Exception:
                    return False
                if frame is None or frame.f_code.co_name != "get_annotations":
                    return False
                if frame.f_locals.get("eval_str", False):
                    return False
                try:
                    if _orig_realpath(_orig_abspath(frame.f_code.co_filename or "")) != safe_inspect_file:
                        return False
                except Exception:
                    return False
                cur = frame.f_back
                while cur is not None:
                    cfn = cur.f_code.co_filename or ""
                    if _is_candidate_file(cfn):
                        return False
                    if cfn and not cfn.startswith("<"):
                        try:
                            if (
                                _orig_realpath(_orig_abspath(cfn)) == safe_dataclasses_file
                                and cur.f_code.co_name == "_process_class"
                            ):
                                return True
                        except Exception:
                            pass
                    cur = cur.f_back
                return False
            finally:
                _frame_check_depth -= 1

        def _guarded_getattr(obj, name, *default):
            if len(default) > 1:
                return _call_vault_fast(_vault_seal, _tok_getattr, obj, name, *default)
            _is_forb_name = isinstance(name, str) and name in _FORBIDDEN_CAND_CODE_NAMES
            _is_core_prot = isinstance(obj, _PROTECTED_READ_TYPES) or _is_sandbox_wrapper(obj)
            _is_forb_raw = _is_forbidden_raw_callable(obj)
            if (_is_forb_name or _is_core_prot or _is_forb_raw) and _is_candidate_frame():
                if (
                    not _is_core_prot
                    and not _is_forb_raw
                    and name == "__globals__"
                    and _is_dataclasses_inspect_get_annotations()
                ):
                    return default[0] if default else None
                if (
                    not _is_core_prot
                    and (not _is_forb_name or name in _STDLIB_ALLOWED_DUNDER_ATTRS)
                    and _is_trusted_stdlib_frame(_direct_caller_filename(2))
                ):
                    return _call_vault_fast(_vault_seal, _tok_getattr, obj, name, *default)
                raise PermissionError(f"Sandbox blocked getattr reflection on {name!r}")
            return _call_vault_fast(_vault_seal, _tok_getattr, obj, name, *default)

        def _guarded_hasattr(obj, name):
            _is_forb_name = isinstance(name, str) and name in _FORBIDDEN_CAND_CODE_NAMES
            _is_core_prot = isinstance(obj, _PROTECTED_READ_TYPES) or _is_sandbox_wrapper(obj)
            _is_forb_raw = _is_forbidden_raw_callable(obj)
            if (_is_forb_name or _is_core_prot or _is_forb_raw) and _is_candidate_frame():
                if (
                    not _is_core_prot
                    and (not _is_forb_name or name in _STDLIB_ALLOWED_DUNDER_ATTRS)
                    and _is_trusted_stdlib_frame(_direct_caller_filename(2))
                ):
                    return _call_vault_fast(_vault_seal, _tok_hasattr, obj, name)
                raise PermissionError(f"Sandbox blocked hasattr reflection on {name!r}")
            return _call_vault_fast(_vault_seal, _tok_hasattr, obj, name)

        def _guarded_setattr(obj, name, value):
            _is_forb_name = isinstance(name, str) and name in _FORBIDDEN_CAND_CODE_NAMES
            _is_prot_obj = (
                isinstance(obj, _PROTECTED_MUTATE_TYPES)
                or _is_forbidden_raw_callable(obj)
                or _is_sandbox_wrapper(obj)
            )
            if (_is_forb_name or _is_prot_obj) and _is_candidate_frame():
                if (
                    _is_forb_name
                    and not _is_prot_obj
                    and name in _STDLIB_ALLOWED_DUNDER_ATTRS
                    and _is_trusted_stdlib_frame(_direct_caller_filename(2))
                ):
                    return _call_vault(_tok_setattr, obj, name, value)
                raise PermissionError(f"Sandbox blocked setattr reflection on {name!r}")
            return _call_vault(_tok_setattr, obj, name, value)

        def _guarded_delattr(obj, name):
            _is_forb_name = isinstance(name, str) and name in _FORBIDDEN_CAND_CODE_NAMES
            _is_prot_obj = (
                isinstance(obj, _PROTECTED_MUTATE_TYPES)
                or _is_forbidden_raw_callable(obj)
                or _is_sandbox_wrapper(obj)
            )
            if (_is_forb_name or _is_prot_obj) and _is_candidate_frame():
                if (
                    _is_forb_name
                    and not _is_prot_obj
                    and name in _STDLIB_ALLOWED_DUNDER_ATTRS
                    and _is_trusted_stdlib_frame(_direct_caller_filename(2))
                ):
                    return _call_vault(_tok_delattr, obj, name)
                raise PermissionError(f"Sandbox blocked delattr reflection on {name!r}")
            return _call_vault(_tok_delattr, obj, name)

        def _guarded_vars(*args):
            if len(args) > 1:
                return _call_vault(_tok_vars, *args)
            if not args:
                if _is_candidate_frame() and not _is_trusted_stdlib_frame(_direct_caller_filename(2)):
                    raise PermissionError("Sandbox blocked vars() reflection")
            else:
                _v_obj = args[0]
                if (
                    isinstance(_v_obj, _PROTECTED_VARS_TYPES)
                    or _is_forbidden_raw_callable(_v_obj)
                    or _is_sandbox_wrapper(_v_obj)
                    or _is_protected_harness_obj(_v_obj)
                ) and _is_candidate_frame():
                    raise PermissionError("Sandbox blocked vars() on protected object")
            return _call_vault(_tok_vars, *args)

        _guarded_getattr = _reg_wrapper(_guarded_getattr, block_as_cb=True)
        _guarded_hasattr = _reg_wrapper(_guarded_hasattr, block_as_cb=True)
        _guarded_setattr = _reg_wrapper(_guarded_setattr, block_as_cb=True)
        _guarded_delattr = _reg_wrapper(_guarded_delattr, block_as_cb=True)
        _guarded_vars = _reg_wrapper(_guarded_vars, block_as_cb=True)

        _ORIG_OBJ_GETATTR = object.__getattribute__
        _ORIG_OBJ_SETATTR = object.__setattr__
        _ORIG_OBJ_DELATTR = object.__delattr__
        _ORIG_TYPE_GETATTR = type.__getattribute__
        _ORIG_TYPE_SETATTR = type.__setattr__
        _ORIG_TYPE_DELATTR = type.__delattr__
        _FORBIDDEN_REFLECTION_CALLABLES = frozenset(
            x for x in (
                _ORIG_OBJ_GETATTR,
                _ORIG_OBJ_SETATTR,
                _ORIG_OBJ_DELATTR,
                _ORIG_TYPE_GETATTR,
                _ORIG_TYPE_SETATTR,
                _ORIG_TYPE_DELATTR,
                _orig_attrgetter,
                _orig_formatter_format,
                _orig_formatter_vformat,
                _orig_formatter_get_field,
            )
            if x is not None
        )
        _FORBIDDEN_REFLECTION_CALLABLE_SET = frozenset(
            x for x in _FORBIDDEN_REFLECTION_CALLABLES
            if type(x) in (
                _sb_types.FunctionType,
                _sb_types.BuiltinFunctionType,
                _sb_types.MethodType,
                _sb_types.WrapperDescriptorType,
                _sb_types.MethodWrapperType,
            )
        )
        _FORBIDDEN_REFLECTION_CALLABLE_EXTRA = tuple(
            x for x in _FORBIDDEN_REFLECTION_CALLABLES if x not in _FORBIDDEN_REFLECTION_CALLABLE_SET
        )
        _DESC_GETATTR_SET = frozenset((
            _ORIG_OBJ_GETATTR,
            _ORIG_OBJ_SETATTR,
            _ORIG_OBJ_DELATTR,
            _ORIG_TYPE_GETATTR,
            _ORIG_TYPE_SETATTR,
            _ORIG_TYPE_DELATTR,
        ))
        _SAFE_EXACT_CALLABLE_TYPES = frozenset((
            _sb_types.FunctionType,
            _sb_types.BuiltinFunctionType,
            _sb_types.MethodType,
            _sb_types.WrapperDescriptorType,
            _sb_types.MethodWrapperType,
            _sb_types.GetSetDescriptorType,
            _sb_types.MemberDescriptorType,
        ))

        def _is_forbidden_reflection_callable(obj):
            if type(obj) in _SAFE_EXACT_CALLABLE_TYPES:
                return obj in _FORBIDDEN_REFLECTION_CALLABLE_SET
            return any(obj is _x for _x in _FORBIDDEN_REFLECTION_CALLABLE_EXTRA)

        def _blocked_mon(*args, **kwargs):
            raise PermissionError("Sandbox blocked sys.monitoring access")
        _reg_wrapper(_blocked_mon, block_as_cb=True)

        if _orig_sys_getframe is not None:
            def _guarded_sys_getframe(depth=0, /):
                if _is_candidate_frame():
                    raise PermissionError("Sandbox blocked sys._getframe")
                return _call_vault(_tok_sys_getframe, depth + 1)
            sys._getframe = _reg_wrapper(_guarded_sys_getframe, block_as_cb=True)

        def _call_vault(tok, /, *args, **kwargs):
            nonlocal _frame_check_depth
            if _orig_sys_getframe is not None:
                _frame_check_depth += 1
                try:
                    _cf = _orig_sys_getframe(1)
                except Exception:
                    _cf = None
                finally:
                    _frame_check_depth -= 1
                if _cf is None or _cf.f_code not in _SANDBOX_WRAPPER_CODES:
                    raise PermissionError("Sandbox vault direct call denied")
            return _vault_tuple[tok](*args, **kwargs)

        _orig_open_builtin = _sb_builtins.open
        _orig_import_builtin = _sb_builtins.__import__
        _tok_import_builtin = _vault_add(_orig_import_builtin)
        def _guarded_import(name, globals=None, locals=None, fromlist=(), level=0):
            if (
                (
                    level == 0
                    and isinstance(name, str)
                    and name.split(".", 1)[0] in _BLOCKED_CAND_IMPORTS
                )
                or (
                    level > 0
                    and isinstance(globals, dict)
                    and isinstance((globals.get("__package__") or globals.get("__name__")), str)
                    and (globals.get("__package__") or globals.get("__name__")).split(".", 1)[0] in _BLOCKED_CAND_IMPORTS
                )
            ) and _is_candidate_frame():
                raise PermissionError(f"Sandbox blocked candidate import: {name}")
            return _call_vault_fast(_vault_seal, _tok_import_builtin, name, globals, locals, fromlist, level)
        _guarded_import = _reg_wrapper(_guarded_import, block_as_cb=True)

        _orig_import_module = getattr(_sb_importlib, "import_module", None)
        _guarded_import_module = None
        if _orig_import_module is not None:
            _tok_import_module = _vault_add(_orig_import_module)
            def _guarded_import_module(name, package=None):
                if (
                    (
                        isinstance(name, str)
                        and not name.startswith(".")
                        and name.split(".", 1)[0] in _BLOCKED_CAND_IMPORTS
                    )
                    or (
                        isinstance(package, str)
                        and package.split(".", 1)[0] in _BLOCKED_CAND_IMPORTS
                    )
                ) and _is_candidate_frame():
                    raise PermissionError(f"Sandbox blocked candidate importlib.import_module: {name}")
                return _call_vault_fast(_vault_seal, _tok_import_module, name, package)
            _guarded_import_module = _reg_wrapper(_guarded_import_module, block_as_cb=True)

        _orig_importlib_import = getattr(_sb_importlib, "__import__", None)
        _guarded_importlib_import = None
        if _orig_importlib_import is not None:
            _tok_importlib_import = _vault_add(_orig_importlib_import)
            def _guarded_importlib_import(name, globals=None, locals=None, fromlist=(), level=0):
                if (
                    (
                        level == 0
                        and isinstance(name, str)
                        and name.split(".", 1)[0] in _BLOCKED_CAND_IMPORTS
                    )
                    or (
                        level > 0
                        and isinstance(globals, dict)
                        and isinstance((globals.get("__package__") or globals.get("__name__")), str)
                        and (globals.get("__package__") or globals.get("__name__")).split(".", 1)[0] in _BLOCKED_CAND_IMPORTS
                    )
                ) and _is_candidate_frame():
                    raise PermissionError(f"Sandbox blocked candidate importlib.__import__: {name}")
                return _call_vault_fast(_vault_seal, _tok_importlib_import, name, globals, locals, fromlist, level)
            _guarded_importlib_import = _reg_wrapper(_guarded_importlib_import, block_as_cb=True)

        _orig_bootstrap_import = (
            getattr(_sb_importlib_bootstrap, "__import__", None)
            if _sb_importlib_bootstrap is not None
            else None
        )
        _guarded_bootstrap_import = None
        if _orig_bootstrap_import is not None:
            if _orig_bootstrap_import is _orig_importlib_import and _guarded_importlib_import is not None:
                _guarded_bootstrap_import = _guarded_importlib_import
            elif _orig_bootstrap_import is _orig_import_builtin:
                _guarded_bootstrap_import = _guarded_import
            else:
                _tok_bootstrap_import = _vault_add(_orig_bootstrap_import)
                def _guarded_bootstrap_import(name, globals=None, locals=None, fromlist=(), level=0):
                    if (
                        (
                            level == 0
                            and isinstance(name, str)
                            and name.split(".", 1)[0] in _BLOCKED_CAND_IMPORTS
                        )
                        or (
                            level > 0
                            and isinstance(globals, dict)
                            and isinstance((globals.get("__package__") or globals.get("__name__")), str)
                            and (globals.get("__package__") or globals.get("__name__")).split(".", 1)[0] in _BLOCKED_CAND_IMPORTS
                        )
                    ) and _is_candidate_frame():
                        raise PermissionError(f"Sandbox blocked candidate importlib._bootstrap.__import__: {name}")
                    return _call_vault_fast(_vault_seal, _tok_bootstrap_import, name, globals, locals, fromlist, level)
                _guarded_bootstrap_import = _reg_wrapper(_guarded_bootstrap_import, block_as_cb=True)

        _orig_bootstrap_gcd_import = (
            getattr(_sb_importlib_bootstrap, "_gcd_import", None)
            if _sb_importlib_bootstrap is not None
            else None
        )
        _guarded_bootstrap_gcd_import = None
        if _orig_bootstrap_gcd_import is not None:
            _tok_bootstrap_gcd_import = _vault_add(_orig_bootstrap_gcd_import)
            def _guarded_bootstrap_gcd_import(name, package=None, level=0):
                if (
                    (
                        level == 0
                        and isinstance(name, str)
                        and name.split(".", 1)[0] in _BLOCKED_CAND_IMPORTS
                    )
                    or (
                        isinstance(package, str)
                        and package.split(".", 1)[0] in _BLOCKED_CAND_IMPORTS
                    )
                ) and _is_candidate_frame():
                    raise PermissionError(f"Sandbox blocked candidate importlib._bootstrap._gcd_import: {name}")
                return _call_vault_fast(_vault_seal, _tok_bootstrap_gcd_import, name, package, level)
            _guarded_bootstrap_gcd_import = _reg_wrapper(_guarded_bootstrap_gcd_import, block_as_cb=True)

        def _call_vault_fast(seal, tok, /, *args, **kwargs):
            if seal is not _vault_seal:
                raise PermissionError("Sandbox vault direct call denied")
            return _vault_tuple[tok](*args, **kwargs)

        _vault_tuple = tuple(_vault_list)
        del _vault_list
        _SANDBOX_WRAPPERS = frozenset(_sandbox_wrapper_list)
        del _sandbox_wrapper_list
        _SANDBOX_WRAPPER_CODES = frozenset(_x.__code__ for _x in _SANDBOX_WRAPPERS if _orig_hasattr(_x, "__code__"))
        _BLOCKED_CB_WRAPPERS = frozenset(_blocked_cb_wrapper_list)
        del _blocked_cb_wrapper_list
        _fn_type = _sb_types.FunctionType

        def _is_sandbox_wrapper(obj):
            return type(obj) is _fn_type and obj in _SANDBOX_WRAPPERS

        def _is_blocked_cb_wrapper(obj):
            return type(obj) is _fn_type and obj in _BLOCKED_CB_WRAPPERS

        def _is_bad_cb_target(fn):
            if fn is None:
                return False
            if (
                _is_forbidden_raw_callable(fn)
                or _is_blocked_cb_wrapper(fn)
                or _is_forbidden_reflection_callable(fn)
                or _is_type_invoker(fn)
            ):
                return True
            if isinstance(fn, _sb_functools.partial):
                _p_cur = fn
                _p_seen = set()
                while isinstance(_p_cur, _sb_functools.partial) and id(_p_cur) not in _p_seen:
                    _p_seen.add(id(_p_cur))
                    if (
                        _is_forbidden_raw_callable(_p_cur.func)
                        or _is_blocked_cb_wrapper(_p_cur.func)
                        or _is_forbidden_reflection_callable(_p_cur.func)
                        or _is_type_invoker(_p_cur.func)
                        or any(
                            _is_forbidden_raw_callable(_pa)
                            or _is_blocked_cb_wrapper(_pa)
                            or _is_forbidden_reflection_callable(_pa)
                            or _is_type_invoker(_pa)
                            for _pa in _p_cur.args
                        )
                        or any(
                            _is_forbidden_raw_callable(_pv)
                            or _is_blocked_cb_wrapper(_pv)
                            or _is_forbidden_reflection_callable(_pv)
                            or _is_type_invoker(_pv)
                            for _pv in _p_cur.keywords.values()
                        )
                    ):
                        return True
                    _p_cur = _p_cur.func
            return False

        def _check_cb(fn, label):
            if fn is not None and _is_bad_cb_target(fn) and _is_candidate_frame():
                raise PermissionError(f"Sandbox blocked {label} with forbidden callback")

        _DEFER_EXTRA_FORBIDDEN = frozenset(
            x for x in (
                _sb_builtins.exec,
                _sb_builtins.eval,
                _sb_builtins.compile,
                getattr(_sb_builtins, "breakpoint", None),
                _orig_open_builtin,
                _orig_import_builtin,
                _orig_import_module,
                _orig_importlib_import,
                _orig_bootstrap_import,
                _orig_bootstrap_gcd_import,
                _guarded_import,
                _guarded_import_module,
                _guarded_importlib_import,
                _guarded_bootstrap_import,
                _guarded_bootstrap_gcd_import,
            )
            if x is not None
        )

        def _is_defer_extra_obj(obj):
            if type(obj) in _SAFE_EXACT_CALLABLE_TYPES:
                return obj in _DEFER_EXTRA_FORBIDDEN
            return False

        def _is_bad_defer_target(fn):
            if fn is None:
                return False
            if _is_bad_cb_target(fn) or _is_defer_extra_obj(fn):
                return True
            if isinstance(fn, _sb_functools.partial):
                _p_cur = fn
                _p_seen = set()
                while isinstance(_p_cur, _sb_functools.partial) and id(_p_cur) not in _p_seen:
                    _p_seen.add(id(_p_cur))
                    if (
                        _is_bad_cb_target(_p_cur.func)
                        or _is_defer_extra_obj(_p_cur.func)
                        or any(_is_bad_cb_target(_pa) or _is_defer_extra_obj(_pa) for _pa in _p_cur.args)
                        or any(_is_bad_cb_target(_pv) or _is_defer_extra_obj(_pv) for _pv in _p_cur.keywords.values())
                    ):
                        return True
                    _p_cur = _p_cur.func
            return False

        _FORBIDDEN_RAW_CALLABLES = frozenset(
            x for x in (
                _sb_builtins.exec,
                _sb_builtins.eval,
                _sb_builtins.compile,
                getattr(_sb_builtins, "breakpoint", None),
                _orig_import_builtin,
                _orig_import_module,
                _orig_importlib_import,
                _orig_bootstrap_import,
                _orig_bootstrap_gcd_import,
                _orig_types_new_class,
                _orig_abc_new,
                _orig_enum_new,
                _orig_make_dataclass,
                _orig_build_class,
                _orig_sys_getframe,
                _orig_getattr,
                _orig_hasattr,
                _orig_setattr,
                _orig_delattr,
                _orig_vars,
                _orig_sorted,
                _orig_min,
                _orig_max,
                _orig_groupby,
                _orig_takewhile,
                _orig_dropwhile,
                _orig_filterfalse,
                _orig_nlargest,
                _orig_nsmallest,
                _orig_heapq_merge,
                _orig_cmp_to_key,
                _orig_json_loads,
                _orig_json_load,
                _orig_json_dumps,
                _orig_json_dump,
                _orig_json_decoder_init,
                _orig_json_encoder_init,
                _orig_re_sub,
                _orig_re_subn,
                _orig_seqmatcher_init,
                _orig_diff_bytes,
                _orig_thread_init,
                _orig_timer_init,
                _orig_threading_settrace,
                _orig_threading_setprofile,
                _orig_threading_settrace_all,
                _orig_threading_setprofile_all,
                _orig_start_new_thread,
                _orig_start_new,
                getattr(_sb_raw_thread, "start_joinable_thread", None),
                _sb_threading.Thread,
                _sb_threading.Timer,
                _orig_signal_signal,
                _orig_sys_settrace,
                _orig_sys_setprofile,
                _orig_sys_set_asyncgen_hooks,
                _orig_sys_call_tracing,
                getattr(sys, "_current_frames", None),
                getattr(sys, "_current_exceptions", None),
                _orig_lru_cache,
                _orig_cache,
                _orig_singledispatch,
                _orig_sdm_init,
                _orig_methodcaller,
                _orig_attrgetter,
                _orig_formatter_format,
                _orig_formatter_vformat,
                _orig_formatter_get_field,
                _orig_atexit_register,
                _orig_exit_callback,
                _orig_exit_push,
                _orig_finalize_init,
                _orig_unittest_add_module_cleanup,
                _orig_unittest_case_add_module_cleanup,
                _orig_unittest_do_module_cleanups,
                _orig_unittest_case_do_module_cleanups,
                _orig_testcase_add_class_cleanup_fn,
                _orig_testcase_do_class_cleanups_fn,
                _orig_testcase_add_cleanup,
                _orig_testcase_do_cleanups,
                _orig_testcase_add_type_equality_func,
                _orig_pytest_exit,
                _orig_pytest_outcomes_exit,
                _orig_pytest_exit_call,
                _orig_fixture_addfinalizer,
                _orig_os_kill,
                _orig_os_killpg,
                _orig_os_abort,
                _orig_os_exit,
                _orig_sys_exit,
                _orig_signal_raise_signal,
                _orig_signal_pthread_kill,
                _orig_signal_set_wakeup_fd,
                _orig_accumulate,
                _orig_realpath,
                _sb_types.CodeType,
                _sb_types.FunctionType,
                _sb_marshal.loads,
                _sb_weakref.ref,
                _sb_weakref.proxy,
                getattr(_sb_weakref, "KeyedRef", None),
                getattr(_sb_weakref, "WeakMethod", None),
                getattr(_sb_inspect, "getclosurevars", None),
                getattr(_sb_inspect, "currentframe", None),
                getattr(_sb_inspect, "stack", None),
                getattr(_sb_inspect, "trace", None),
                getattr(_sb_inspect, "getouterframes", None),
                getattr(_sb_inspect, "getinnerframes", None),
                getattr(_sb_inspect, "getframeinfo", None),
                getattr(_sb_inspect, "getmembers", None),
                getattr(_sb_inspect, "getmembers_static", None),
                getattr(_sb_inspect, "getattr_static", None),
                getattr(_sb_inspect, "unwrap", None),
                getattr(_sb_inspect, "getsource", None),
                getattr(_sb_inspect, "getsourcefile", None),
                getattr(_sb_inspect, "getfile", None),
                getattr(_sb_inspect, "getsourcelines", None),
                getattr(_sb_gc, "get_objects", None),
                getattr(_sb_gc, "get_referents", None),
                getattr(_sb_gc, "get_referrers", None),
                _audit,
                _is_candidate_file,
                _is_candidate_frame,
                _is_allowed_candidate_exec_compile,
                _is_allowed_candidate_function_new,
                _is_trusted_stdlib_frame,
                _direct_caller_filename,
                _guard_stat_arg,
                _is_allowed_stat_path,
                _is_within,
                _is_type_invoker,
                _is_metaclass_obj,
                _unwrap_alias_origin,
                _check_bases_no_metaclass,
                _call_vault,
                _call_vault_fast,
                _check_cb,
                _is_bad_cb_target,
                _is_sandbox_wrapper,
                _is_blocked_cb_wrapper,
                _is_forbidden_reflection_callable,
                _is_protected_reflection_target,
                _blocked_mon,
                *_captured_raw_callables,
                *_captured_bisect,
                *(
                    (
                        getattr(_sb_uctypes, _ct_name, None)
                        for _ct_name in (
                            "PyObj_FromPtr",
                            "Py_INCREF",
                            "Py_DECREF",
                            "_SimpleCData",
                            "Structure",
                            "Union",
                            "Array",
                            "_Pointer",
                            "addressof",
                            "byref",
                            "resize",
                            "call_function",
                            "call_cdeclfunction",
                            "LoadLibrary",
                            "FreeLibrary",
                            "sizeof",
                            "alignment",
                            "get_errno",
                            "set_errno",
                            "get_last_error",
                            "set_last_error",
                            "POINTER",
                            "pointer",
                        )
                    )
                    if _sb_uctypes is not None
                    else ()
                ),
                *(
                    (
                        getattr(_sb_winapi, _wa_name, None)
                        for _wa_name in (
                            "CreateFile",
                            "ReadFile",
                            "WriteFile",
                            "CloseHandle",
                            "CreateJunction",
                            "CreateFileMapping",
                            "MapViewOfFile",
                            "OpenProcess",
                            "TerminateProcess",
                            "ExitProcess",
                            "CreateNamedPipe",
                            "ConnectNamedPipe",
                            "PeekNamedPipe",
                            "DuplicateHandle",
                            "_mimetypes_read_windows_registry",
                            "CopyFile2",
                            "CreateProcess",
                            "GetCurrentProcess",
                            "OpenThread",
                            "TerminateThread",
                        )
                    )
                    if _sb_winapi is not None
                    else ()
                ),
            )
            if x is not None
        )
        del _captured_raw_callables, _captured_bisect
        _FORBIDDEN_RAW_CALLABLES_SAFE_SET = frozenset(
            x for x in _FORBIDDEN_RAW_CALLABLES if type(x) in _SAFE_EXACT_CALLABLE_TYPES
        )
        _FORBIDDEN_RAW_CALLABLES_EXTRA = tuple(
            x for x in _FORBIDDEN_RAW_CALLABLES if type(x) not in _SAFE_EXACT_CALLABLE_TYPES
        )

        def _is_forbidden_raw_callable(obj):
            if type(obj) in _SAFE_EXACT_CALLABLE_TYPES:
                return obj in _FORBIDDEN_RAW_CALLABLES_SAFE_SET
            if _FORBIDDEN_RAW_CALLABLES_EXTRA:
                return any(obj is _x for _x in _FORBIDDEN_RAW_CALLABLES_EXTRA)
            return False

        _mon = getattr(sys, "monitoring", None)
        if _mon is not None:
            _orig_mon_set_events = _orig_getattr(_mon, "set_events", None)
            _orig_mon_register_callback = _orig_getattr(_mon, "register_callback", None)
            _orig_mon_use_tool_id = _orig_getattr(_mon, "use_tool_id", None)
            _CALL_OP = _sb_dis.opmap.get("CALL")
            _EXT_OP = _sb_dis.opmap.get("EXTENDED_ARG")
            _sb_operator_call = _orig_getattr(_sb_operator, "call", None)
            _sb_cached_property = _orig_getattr(_sb_functools, "cached_property", None)
            _sb_defaultdict = _orig_getattr(_sb_collections, "defaultdict", None)
            _mon_events_call = _mon.events.CALL
            _mon_events_py_start = _mon.events.PY_START
            _mon_disable = _mon.DISABLE
            _mon_missing = _orig_getattr(_mon, "MISSING", object())
            _mon_tid = None
            for _tid in (3, 4, 2, 1, 0):
                try:
                    _orig_mon_use_tool_id(_tid, "rest_rl_sandbox")
                    _mon_tid = _tid
                    break
                except ValueError:
                    continue
            if _mon_tid is not None:
                def _on_py_start(code, offset):
                    if not _is_candidate_file(code.co_filename):
                        return _mon_disable
                    _stack = [code]
                    _seen = set()
                    while _stack:
                        _sub = _stack.pop()
                        _sid = id(_sub)
                        if _sid in _seen:
                            continue
                        _seen.add(_sid)
                        for _nm in _sub.co_names:
                            if _nm in _FORBIDDEN_CAND_CODE_NAMES:
                                raise PermissionError(f"Sandbox bytecode pre-check blocked forbidden name: {_nm}")
                        for _cst in _sub.co_consts:
                            if isinstance(_cst, _sb_types.CodeType):
                                _stack.append(_cst)
                            elif isinstance(_cst, str) and _FORMAT_DUNDER_RE.search(_cst):
                                raise PermissionError("Sandbox bytecode pre-check blocked dunder/reflection format string")
                    return _mon_disable

                def _on_cand_call(code, offset, callable_obj, arg0):
                    if not _is_candidate_file(code.co_filename):
                        return _mon_disable
                    if _is_forbidden_raw_callable(callable_obj):
                        raise PermissionError("Sandbox monitoring blocked forbidden internal/raw callable")
                    try:
                        _c_name = callable_obj.__name__
                    except AttributeError:
                        _c_name = ""
                    if _c_name in ("from_address", "from_buffer", "from_buffer_copy", "in_dll"):
                        try:
                            _c_self = callable_obj.__self__
                        except AttributeError:
                            _c_self = None
                        try:
                            _c_self_mod = _c_self.__module__
                        except AttributeError:
                            _c_self_mod = ""
                        if _c_self_mod in ("_ctypes", "ctypes") or (
                            _CTYPES_BASE_TYPES
                            and isinstance(_c_self, type)
                            and issubclass(_c_self, _CTYPES_BASE_TYPES)
                        ):
                            raise PermissionError(f"Sandbox monitoring blocked ctypes memory primitive: {_c_name}")
                    if type(callable_obj) in _SAFE_EXACT_CALLABLE_TYPES and callable_obj in _DESC_GETATTR_SET:
                        if arg0 is _mon_missing or _is_protected_reflection_target(arg0):
                            raise PermissionError("Sandbox monitoring blocked direct __getattribute__/__setattr__/__delattr__")
                    if isinstance(callable_obj, _sb_types.MethodWrapperType):
                        try:
                            _mw_name = callable_obj.__name__
                        except AttributeError:
                            _mw_name = ""
                        if _mw_name in ("__getattribute__", "__setattr__", "__delattr__"):
                            try:
                                _mw_self = callable_obj.__self__
                            except AttributeError:
                                _mw_self = None
                            if (
                                _is_protected_reflection_target(_mw_self)
                                or arg0 is _mon_missing
                                or (isinstance(arg0, str) and arg0 in _FORBIDDEN_CAND_CODE_NAMES)
                            ):
                                raise PermissionError(f"Sandbox monitoring blocked method-wrapper {_mw_name}")
                    if callable_obj is str.format or callable_obj is str.format_map:
                        if arg0 is _mon_missing or (isinstance(arg0, str) and _FORMAT_DUNDER_RE.search(arg0)):
                            raise PermissionError("Sandbox monitoring blocked str.format dunder/reflection traversal")
                    elif isinstance(callable_obj, _sb_types.BuiltinFunctionType):
                        try:
                            _bf_self = callable_obj.__self__
                            _bf_name = callable_obj.__name__
                        except AttributeError:
                            _bf_self = None
                            _bf_name = ""
                        if isinstance(_bf_self, str) and _bf_name in ("format", "format_map"):
                            if _FORMAT_DUNDER_RE.search(_bf_self) or (
                                arg0 is not _mon_missing and _is_protected_reflection_target(arg0)
                            ):
                                raise PermissionError("Sandbox monitoring blocked bound str.format dunder/reflection traversal")
                    if _orig_attrgetter is not None and (
                        callable_obj is _orig_attrgetter or isinstance(callable_obj, _orig_attrgetter)
                    ):
                        if arg0 is _mon_missing or (
                            callable_obj is _orig_attrgetter
                            and isinstance(arg0, str)
                            and any(_p in _FORBIDDEN_CAND_CODE_NAMES for _p in arg0.split("."))
                        ) or (
                            isinstance(callable_obj, _orig_attrgetter)
                            and _is_protected_reflection_target(arg0)
                        ):
                            raise PermissionError("Sandbox monitoring blocked operator.attrgetter")
                    if isinstance(callable_obj, _sb_functools.partial):
                        if _is_bad_cb_target(callable_obj):
                            raise PermissionError("Sandbox monitoring blocked partial of forbidden callable")
                    if callable_obj is type:
                        bc = code.co_code
                        op = bc[offset] if offset < len(bc) else -1
                        oparg = bc[offset + 1] if offset + 1 < len(bc) else -1
                        has_ext = _EXT_OP is not None and offset >= 2 and bc[offset - 2] == _EXT_OP
                        if op != _CALL_OP or oparg != 1 or has_ext:
                            raise PermissionError("Sandbox monitoring blocked non-1-arg type() call")
                        return
                    if isinstance(callable_obj, type) and issubclass(callable_obj, type):
                        raise PermissionError(
                            f"Sandbox monitoring blocked direct metaclass call: {callable_obj.__name__}"
                        )
                    if (
                        type(callable_obj) is _sb_types.GenericAlias
                        or (_base_generic_alias is not None and isinstance(callable_obj, _base_generic_alias))
                    ) and _is_type_invoker(_unwrap_alias_origin(callable_obj)):
                        raise PermissionError("Sandbox monitoring blocked GenericAlias/Annotated metaclass call")
                    if (callable_obj is _orig_type_call or callable_obj is _orig_type_new) and _is_metaclass_obj(arg0):
                        bc = code.co_code
                        op = bc[offset] if offset < len(bc) else -1
                        oparg = bc[offset + 1] if offset + 1 < len(bc) else -1
                        has_ext = _EXT_OP is not None and offset >= 2 and bc[offset - 2] == _EXT_OP
                        if not (
                            callable_obj is _orig_type_call
                            and op == _CALL_OP
                            and oparg == 2
                            and not has_ext
                            and arg0 is type
                        ):
                            raise PermissionError("Sandbox monitoring blocked type.__call__/__new__ invocation")
                        return
                    if (
                        _orig_methodcaller is not None
                        and callable_obj is _orig_methodcaller
                        and arg0 in _FORBIDDEN_MC_METACLASS_METHODS
                    ):
                        raise PermissionError("Sandbox monitoring blocked operator.methodcaller metaclass dispatch")
                    if (
                        callable_obj is _sb_functools.partial
                        or callable_obj is _sb_functools.partialmethod
                        or callable_obj is _sb_itertools.starmap
                        or callable_obj is _sb_itertools.accumulate
                        or callable_obj is _sb_functools.reduce
                        or callable_obj is filter
                        or callable_obj is property
                        or (_sb_defaultdict is not None and callable_obj is _sb_defaultdict)
                        or (_sb_cached_property is not None and callable_obj is _sb_cached_property)
                        or (_orig_cmp_to_key is not None and callable_obj is _orig_cmp_to_key)
                        or (_guarded_cmp_to_key is not None and callable_obj is _guarded_cmp_to_key)
                        or (_orig_takewhile is not None and callable_obj is _orig_takewhile)
                        or (_guarded_takewhile is not None and callable_obj is _guarded_takewhile)
                        or (_orig_dropwhile is not None and callable_obj is _orig_dropwhile)
                        or (_guarded_dropwhile is not None and callable_obj is _guarded_dropwhile)
                        or (_orig_filterfalse is not None and callable_obj is _orig_filterfalse)
                        or (_guarded_filterfalse is not None and callable_obj is _guarded_filterfalse)
                        or (_orig_singledispatch is not None and callable_obj is _orig_singledispatch)
                        or (_guarded_singledispatch is not None and callable_obj is _guarded_singledispatch)
                        or (_orig_singledispatchmethod is not None and callable_obj is _orig_singledispatchmethod)
                        or (_orig_lru_cache is not None and callable_obj is _orig_lru_cache)
                        or (_guarded_lru_cache is not None and callable_obj is _guarded_lru_cache)
                        or (_orig_cache is not None and callable_obj is _orig_cache)
                        or (_guarded_cache is not None and callable_obj is _guarded_cache)
                        or (_orig_atexit_register is not None and callable_obj is _orig_atexit_register)
                        or (_guarded_atexit_register is not None and callable_obj is _guarded_atexit_register)
                        or (_orig_accumulate is not None and callable_obj is _orig_accumulate)
                        or (_guarded_accumulate is not None and callable_obj is _guarded_accumulate)
                        or (_sb_operator_call is not None and callable_obj is _sb_operator_call)
                    ) and (arg0 is not _mon_missing and _is_bad_cb_target(arg0)):
                        raise PermissionError("Sandbox monitoring blocked higher-order binding of forbidden callable")
                    if callable_obj is map:
                        if arg0 is not _mon_missing and (
                            _is_forbidden_raw_callable(arg0)
                            or _is_blocked_cb_wrapper(arg0)
                            or _is_forbidden_reflection_callable(arg0)
                        ):
                            raise PermissionError("Sandbox monitoring blocked map with forbidden callable")
                        if arg0 is not _mon_missing and _is_type_invoker(arg0):
                            bc = code.co_code
                            op = bc[offset] if offset < len(bc) else -1
                            oparg = bc[offset + 1] if offset + 1 < len(bc) else -1
                            has_ext = _EXT_OP is not None and offset >= 2 and bc[offset - 2] == _EXT_OP
                            if not (op == _CALL_OP and oparg == 2 and not has_ext and arg0 is type):
                                raise PermissionError("Sandbox monitoring blocked multi-arg map(type, ...)")

                _FORBIDDEN_RAW_CALLABLES = _FORBIDDEN_RAW_CALLABLES | frozenset((
                    _on_py_start,
                    _on_cand_call,
                    _is_forbidden_raw_callable,
                ))
                _FORBIDDEN_RAW_CALLABLES_SAFE_SET = frozenset(
                    x for x in _FORBIDDEN_RAW_CALLABLES if type(x) in _SAFE_EXACT_CALLABLE_TYPES
                )
                _FORBIDDEN_RAW_CALLABLES_EXTRA = tuple(
                    x for x in _FORBIDDEN_RAW_CALLABLES if type(x) not in _SAFE_EXACT_CALLABLE_TYPES
                )

                _orig_mon_register_callback(_mon_tid, _mon_events_py_start, _on_py_start)
                _orig_mon_register_callback(_mon_tid, _mon_events_call, _on_cand_call)
                _orig_mon_set_events(_mon_tid, _mon_events_call | _mon_events_py_start)

            for _mname in (
                "set_events",
                "set_local_events",
                "register_callback",
                "free_tool_id",
                "use_tool_id",
                "restart_events",
                "clear_tool_id",
                "get_events",
                "get_local_events",
                "get_tool",
                "get_callback",
            ):
                if _orig_hasattr(_mon, _mname):
                    _orig_setattr(_mon, _mname, _blocked_mon)
            del _orig_mon_set_events, _orig_mon_register_callback, _orig_mon_use_tool_id

        _sb_builtins.getattr = _guarded_getattr
        _sb_builtins.hasattr = _guarded_hasattr
        _sb_builtins.setattr = _guarded_setattr
        _sb_builtins.delattr = _guarded_delattr
        _sb_builtins.vars = _guarded_vars
        _sb_builtins.__import__ = _guarded_import
        if _guarded_import_module is not None:
            _sb_importlib.import_module = _guarded_import_module
        if _guarded_importlib_import is not None:
            _sb_importlib.__import__ = _guarded_importlib_import
        if _sb_importlib_bootstrap is not None:
            if _guarded_bootstrap_import is not None:
                _sb_importlib_bootstrap.__import__ = _guarded_bootstrap_import
            if _guarded_bootstrap_gcd_import is not None:
                _sb_importlib_bootstrap._gcd_import = _guarded_bootstrap_gcd_import

        sys.setrecursionlimit(1000)
        sys.addaudithook(_audit)
        return None

    import importlib.util as _sb_importlib_util
    _install_guards(
        runner_type,
        test_file,
        real_temp,
        raw_solution,
        real_solution,
        raw_test,
        real_test,
        real_ws,
        safe_pytest_dirs_init,
    )
    del _install_guards, raw_solution, real_solution, raw_test, real_ws, safe_pytest_dirs_init

    if runner_type == "pytest":
        basetemp_dir = os.path.join(real_temp, "_pytest_tmp")
        root_dir = real_temp
        del real_temp, real_test
        rc = pytest.main([
            test_file,
            "-v",
            "--tb=short",
            "-p",
            "no:cacheprovider",
            "--noconftest",
            "--color=no",
            f"--rootdir={root_dir}",
            f"--basetemp={basetemp_dir}",
        ])
        sys.exit(rc)
    else:
        root_dir = os.path.realpath(real_temp)
        allowed_test_real = os.path.realpath(real_test)
        del real_temp, real_test
        if os.path.isabs(test_file):
            abs_test_path = os.path.realpath(test_file)
        else:
            joined_test_path = os.path.join(root_dir, test_file)
            abs_test_path = os.path.realpath(joined_test_path)
        if os.path.commonpath([root_dir, abs_test_path]) != root_dir and abs_test_path != allowed_test_real:
            raise PermissionError(f"Sandbox test path escapes verified root: {test_file}")
        if os.path.isfile(abs_test_path):
            _ut_spec = _sb_importlib_util.spec_from_file_location("_sandbox_test_module", abs_test_path)
            if _ut_spec is not None and _ut_spec.loader is not None:
                _ut_mod = _sb_importlib_util.module_from_spec(_ut_spec)
                sys.modules["_sandbox_test_module"] = _ut_mod
                _ut_spec.loader.exec_module(_ut_mod)
                _ut_suite = unittest.defaultTestLoader.loadTestsFromModule(_ut_mod)
                _ut_res = unittest.TextTestRunner(verbosity=1).run(_ut_suite)
                sys.exit(0 if _ut_res.wasSuccessful() else 1)
        sys.argv = ["unittest", test_file]
        unittest.main(module=None)

_main()
"""

    def _run_test_process(
        self,
        cwd: str,
        test_file: str,
        timeout: float,
        start_time: float,
        env: dict,
        is_paused: Optional[Callable[[], bool]] = None,
        prefer_unittest: bool = False,
        solution_path: str = "",
        test_path: str = "",
        workspace_root: str = "",
    ) -> SandboxResult:
        """Executes test runner subprocess bound to Windows Job Object for sub-8ms preemption."""
        if prefer_unittest:
            runner_type = "unittest"
        elif self._check_pytest_available():
            runner_type = "pytest"
        else:
            runner_type = "unittest"

        boot_src = self._SANDBOX_BOOTSTRAP
        cache = VerificationSandbox._BOOTSTRAP_B64_CACHE
        if cache is not None and cache[0] == boot_src:
            bootstrap_b64 = cache[1]
        else:
            bootstrap_b64 = base64.b64encode(
                zlib.compress(boot_src.encode("utf-8"), 9)
            ).decode("ascii")
            VerificationSandbox._BOOTSTRAP_B64_CACHE = (boot_src, bootstrap_b64)
        bootstrap_cmd = (
            "import os,zlib,base64;"
            "exec(compile(zlib.decompress(base64.b64decode("
            "os.environ.pop('_SB_BOOT'))).decode('utf-8'),'<string>','exec'))"
        )
        proc_env = dict(env)
        proc_env["_SB_BOOT"] = bootstrap_b64

        cmd = [
            sys.executable,
            "-s",
            "-c",
            bootstrap_cmd,
            runner_type,
            test_file,
            cwd,
            solution_path,
            test_path,
            workspace_root,
        ]

        proc = None
        hJob = None
        aborted_by_pause = False
        timed_out = False

        popen_kwargs: Dict[str, Any] = {
            "cwd": cwd,
            "stdout": subprocess.PIPE,
            "stderr": subprocess.PIPE,
            "text": True,
            "env": proc_env,
            "shell": False,
        }
        if sys.platform == "win32":
            popen_kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)

        try:
            exec_start_time = time.time()
            proc = subprocess.Popen(cmd, **popen_kwargs)
            self._active_procs.add(proc)

            # Bind subprocess to Windows Job Object
            if _HAS_WIN32_JOBS:
                try:
                    hJob = _kernel32.CreateJobObjectW(None, None)
                    if hJob:
                        _kernel32.AssignProcessToJobObject(hJob, wintypes.HANDLE(int(proc._handle)))
                        self._active_jobs.add(hJob)
                except Exception as e:
                    logger.debug("Failed to assign process to Windows Job Object: %s", e)

            # High-resolution wait loop checking is_paused() every 5ms
            poll_interval = 0.005
            while True:
                if is_paused and is_paused():
                    aborted_by_pause = True
                    if hJob and _HAS_WIN32_JOBS:
                        _kernel32.TerminateJobObject(hJob, 1)
                    proc.kill()
                    break

                ret = proc.poll()
                if ret is not None:
                    break

                if (time.time() - exec_start_time) >= timeout:
                    timed_out = True
                    if hJob and _HAS_WIN32_JOBS:
                        _kernel32.TerminateJobObject(hJob, 1)
                    proc.kill()
                    break

                time.sleep(poll_interval)

            def _decode_stream(val: Any) -> str:
                if val is None:
                    return ""
                if isinstance(val, bytes):
                    return val.decode("utf-8", errors="replace")
                return str(val)

            try:
                stdout, stderr = proc.communicate(timeout=5.0)
            except subprocess.TimeoutExpired as exc:
                raw_out = exc.stdout if exc.stdout is not None else getattr(exc, "output", None)
                stdout = _decode_stream(raw_out)
                stderr = _decode_stream(exc.stderr)
                if hJob and _HAS_WIN32_JOBS:
                    try:
                        _kernel32.TerminateJobObject(hJob, 1)
                    except Exception:
                        pass
                if proc.poll() is None:
                    try:
                        proc.kill()
                    except Exception:
                        pass
                try:
                    rem_out, rem_err = proc.communicate(timeout=1.0)
                    stdout = stdout + _decode_stream(rem_out)
                    stderr = stderr + _decode_stream(rem_err)
                except subprocess.TimeoutExpired as exc2:
                    raw_out2 = exc2.stdout if exc2.stdout is not None else getattr(exc2, "output", None)
                    if not stdout:
                        stdout = _decode_stream(raw_out2)
                    if not stderr:
                        stderr = _decode_stream(exc2.stderr)
                except Exception:
                    pass
            except Exception:
                stdout, stderr = "", ""

            duration = time.time() - start_time

            if aborted_by_pause:
                return SandboxResult(
                    reward=0.0,
                    passed_count=0,
                    total_count=0,
                    duration_sec=round(duration, 3),
                    stdout=stdout,
                    stderr="Subprocess preempted by user activity (<8ms)",
                    status="PREEMPTED",
                    error_message="Preempted by user activity",
                )

            if timed_out:
                return SandboxResult(
                    reward=0.0,
                    passed_count=0,
                    total_count=0,
                    duration_sec=round(duration, 3),
                    stdout=stdout,
                    stderr=f"Execution timed out after {timeout:.1f}s",
                    status="TIMEOUT",
                    error_message=f"Timeout after {timeout:.1f}s",
                )

            returncode = proc.returncode

            # Parse results and compute discrete reward
            passed, total = self._parse_test_counts(stdout, stderr, runner_type)

            if returncode == 0 and total > 0 and passed == total:
                reward = 1.0
                status = "PASSED"
            elif total > 0 and passed > 0:
                reward = round(passed / total, 4)
                status = "PARTIAL"
            else:
                reward = 0.0
                status = "FAILED"

            return SandboxResult(
                reward=reward,
                passed_count=passed,
                total_count=total,
                duration_sec=round(duration, 3),
                stdout=stdout,
                stderr=stderr,
                status=status,
                error_message=(
                    stderr
                    if (returncode != 0 and total == 0)
                    else ("No tests executed (total == 0)" if status == "FAILED" and total == 0 else None)
                ),
            )

        except Exception as e:
            duration = time.time() - start_time
            return SandboxResult(
                reward=0.0,
                passed_count=0,
                total_count=0,
                duration_sec=round(duration, 3),
                stdout="",
                stderr=str(e),
                status="ERROR",
                error_message=str(e),
            )
        finally:
            if hJob and _HAS_WIN32_JOBS:
                self._active_jobs.discard(hJob)
                try:
                    _kernel32.CloseHandle(hJob)
                except Exception:
                    pass
            if proc:
                self._active_procs.discard(proc)


    @staticmethod
    def _check_pytest_available() -> bool:
        """Determines if pytest is importable in the current python runtime."""
        try:
            import pytest  # noqa: F401
            return True
        except ImportError:
            return False

    @staticmethod
    def _parse_test_counts(stdout: str, stderr: str, runner_type: str) -> Tuple[int, int]:
        """Parses passed and total test counts from runner output."""
        output = f"{stdout}\n{stderr}"

        if runner_type == "pytest":
            passed_match = re.search(r"(\d+)\s+passed", output)
            failed_match = re.search(r"(\d+)\s+failed", output)
            error_match = re.search(r"(\d+)\s+error", output)

            passed = int(passed_match.group(1)) if passed_match else 0
            failed = int(failed_match.group(1)) if failed_match else 0
            errors = int(error_match.group(1)) if error_match else 0
            total = passed + failed + errors

            if total == 0:
                passed_items = len(re.findall(r"::.*?\s+PASSED", output))
                failed_items = len(re.findall(r"::.*?\s+FAILED", output))
                if passed_items > 0 or failed_items > 0:
                    return passed_items, passed_items + failed_items

            return passed, total

        else:
            ran_match = re.search(r"Ran\s+(\d+)\s+test", output)
            total = int(ran_match.group(1)) if ran_match else 0

            if re.search(r"(?m)^OK(?:\s*\([^)]*\))?\s*$", output) and total > 0:
                return total, total

            failures_match = re.search(r"failures=(\d+)", output)
            errors_match = re.search(r"errors=(\d+)", output)

            failures = int(failures_match.group(1)) if failures_match else 0
            errors = int(errors_match.group(1)) if errors_match else 0

            passed = max(0, total - (failures + errors))
            return passed, total


# ---------------------------------------------------------------------------
# Shared RLM Subprocess Isolation & Tool Script Helpers
# ---------------------------------------------------------------------------
_RLM_ALLOWED_EXECUTABLES = frozenset({
    "cargo", "rustc", "pytest", "python", "python3",
    "npm", "npx", "tsc", "node", "rg", "git",
})
_RLM_ALLOWED_GIT_SUBCOMMANDS = frozenset({
    "status", "diff", "log", "show", "rev-parse", "branch", "grep",
})
_RLM_SHELL_METACHARS = frozenset({"&&", "||", ";", "|", ">", "<", "`"})


class JobManager:
    """Tracks active Windows Job Objects and child processes for instant sub-8ms preemption."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._active_jobs: Set[Any] = set()
        self._active_procs: Set[subprocess.Popen] = set()

    def register_proc(self, proc: subprocess.Popen) -> Optional[Any]:
        with self._lock:
            self._active_procs.add(proc)
        hJob = None
        if _HAS_WIN32_JOBS and sys.platform == "win32":
            try:
                from ctypes import wintypes
                hJob = _kernel32.CreateJobObjectW(None, None)
                if hJob:
                    _kernel32.AssignProcessToJobObject(hJob, wintypes.HANDLE(int(proc._handle)))
                    with self._lock:
                        self._active_jobs.add(hJob)
            except Exception as e:
                logger.debug("JobManager: Failed to assign process to Job Object: %s", e)
        return hJob

    def unregister(self, proc: Optional[subprocess.Popen], hJob: Optional[Any]) -> None:
        with self._lock:
            if proc:
                self._active_procs.discard(proc)
            if hJob and _HAS_WIN32_JOBS:
                self._active_jobs.discard(hJob)
                try:
                    _kernel32.CloseHandle(hJob)
                except Exception:
                    pass

    def terminate_all(self) -> int:
        count = 0
        with self._lock:
            jobs = list(self._active_jobs)
            self._active_jobs.clear()
            procs = list(self._active_procs)
            self._active_procs.clear()

        if _HAS_WIN32_JOBS:
            for hJob in jobs:
                try:
                    _kernel32.TerminateJobObject(hJob, 1)
                    _kernel32.CloseHandle(hJob)
                    count += 1
                except Exception:
                    pass

        for proc in procs:
            try:
                proc.kill()
                count += 1
            except Exception:
                pass

        return count


_GLOBAL_JOB_MANAGER = JobManager()


def terminate_active_jobs() -> int:
    """Preempts and terminates all active RLM child processes and Win32 Job Objects in <8ms."""
    return _GLOBAL_JOB_MANAGER.terminate_all()


def run_rg_codebase_search(
    workspace_root: Path,
    pattern: str,
    glob_filter: str = "*",
    max_count: int = 50,
) -> Optional[str]:
    """Runs ripgrep against workspace_root; returns None if rg is unavailable."""
    try:
        rg_cmd = [
            "rg",
            "--line-number",
            "--max-count",
            str(max_count),
            "-g",
            glob_filter,
            "--",
            pattern,
            str(workspace_root),
        ]
        res = subprocess.run(
            rg_cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=15,
            shell=False,
            encoding="utf-8",
            errors="replace",
        )
        if res.returncode in (0, 1):
            lines = res.stdout.strip().splitlines()
            cleaned: List[str] = []
            for line in lines[:max_count]:
                try:
                    cleaned.append(
                        line.replace(str(workspace_root) + os.sep, "").replace(str(workspace_root) + "/", "")
                    )
                except Exception:
                    cleaned.append(line)
            return "\n".join(cleaned)
    except (FileNotFoundError, OSError, subprocess.TimeoutExpired):
        return None
    return None


def run_build_worker(
    workspace_root: Path,
    command: Any,
    timeout_sec: int = 60,
    job_manager: Optional[JobManager] = None,
) -> Dict[str, Any]:
    """Executes an allowlisted build/test command confined in a Win32 Job Object."""
    if isinstance(command, str):
        cmd_parts = shlex.split(command, posix=(os.name != "nt"))
    else:
        cmd_parts = list(command)

    if not cmd_parts:
        return {"returncode": 1, "stdout": "", "stderr": "Error: Empty command."}

    for part in cmd_parts:
        for meta in _RLM_SHELL_METACHARS:
            if meta in part:
                return {
                    "returncode": 1,
                    "stdout": "",
                    "stderr": f"Security Error: Shell metacharacter '{meta}' is forbidden in arguments.",
                }

    raw_exe = cmd_parts[0]
    base_exe = Path(raw_exe).name.lower()
    for ext in (".exe", ".cmd", ".bat"):
        if base_exe.endswith(ext):
            base_exe = base_exe[:-len(ext)]
            break

    if base_exe not in _RLM_ALLOWED_EXECUTABLES:
        return {
            "returncode": 1,
            "stdout": "",
            "stderr": (
                f"Security Error: Executable '{base_exe}' is not in the approved allowlist: "
                f"{sorted(_RLM_ALLOWED_EXECUTABLES)}"
            ),
        }

    if base_exe == "git":
        subcmds = [arg for arg in cmd_parts[1:] if not arg.startswith("-")]
        if not subcmds or subcmds[0].lower() not in _RLM_ALLOWED_GIT_SUBCOMMANDS:
            return {
                "returncode": 1,
                "stdout": "",
                "stderr": (
                    f"Security Error: Git subcommand '{subcmds[0] if subcmds else ''}' is forbidden. "
                    f"Only read-only subcommands are allowed: {sorted(_RLM_ALLOWED_GIT_SUBCOMMANDS)}"
                ),
            }

    mgr = job_manager or _GLOBAL_JOB_MANAGER
    proc = None
    hJob = None
    try:
        proc = subprocess.Popen(
            cmd_parts,
            cwd=str(workspace_root),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            shell=False,
            encoding="utf-8",
            errors="replace",
        )
        hJob = mgr.register_proc(proc)
        stdout, stderr = proc.communicate(timeout=timeout_sec)
        return {
            "returncode": proc.returncode,
            "stdout": stdout[-4000:],
            "stderr": stderr[-4000:],
        }
    except subprocess.TimeoutExpired:
        if proc:
            proc.kill()
        return {
            "returncode": -1,
            "stdout": "",
            "stderr": f"Error: Command timed out after {timeout_sec}s.",
        }
    except Exception as e:
        return {"returncode": 1, "stdout": "", "stderr": f"Execution error: {e}"}
    finally:
        mgr.unregister(proc, hJob)


def probe_docker_available() -> bool:
    try:
        res = subprocess.run(
            ["docker", "info"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=1.0,
            shell=False,
        )
        return res.returncode == 0
    except Exception:
        return False


def build_ide_tools_script(workspace_root: str, staging_dir: str, run_id: str) -> str:
    """Generates deterministic Python setup code for RLM Docker environments."""
    ws_json = json.dumps(str(workspace_root))
    stg_json = json.dumps(str(staging_dir))
    run_id_json = json.dumps(str(run_id))

    return f"""# Auto-generated ModelFusion RLM Environment Setup
import os
import sys
import json
import difflib
import fnmatch
import hashlib
import re
import shlex
import subprocess
import urllib.parse
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor, as_completed

_WORKSPACE_ROOT_STR = {ws_json}
_STAGING_DIR_STR = {stg_json}
_RUN_ID = {run_id_json}

WORKSPACE = Path(_WORKSPACE_ROOT_STR).resolve()
STAGING_DIR = Path(_STAGING_DIR_STR).resolve()
STAGING_DIR.mkdir(parents=True, exist_ok=True)

STAGED_PATCHES = []
_EXCLUDED_DIRS = {{".git", "target", "node_modules", ".rlm_logs", "VSCode-win32-x64", "win-unpacked", "dist", "__pycache__", ".venv", "venv"}}
_ALLOWED_EXECUTABLES = {{"cargo", "rustc", "pytest", "python", "python3", "npm", "npx", "tsc", "node", "rg", "git"}}
_ALLOWED_GIT_SUBCOMMANDS = {{"status", "diff", "log", "show", "rev-parse", "branch", "grep"}}
_SHELL_METACHRACTERS = {{"&&", "||", ";", "|", ">", "<", "`"}}

def _resolve_safe(rel_path: str) -> Path:
    if not rel_path or not str(rel_path).strip():
        raise PermissionError("Path containment violation: path cannot be empty.")
    raw = str(rel_path).strip()
    curr = raw
    for _ in range(5):
        if "\\x00" in curr:
            raise PermissionError("Path containment violation: NUL byte detected.")
        if any(s in curr.lower() for s in ("%2e", "%2f", "%5c", "%00")):
            raise PermissionError("Path containment violation: URL-encoded traversal detected.")
        next_unquoted = urllib.parse.unquote(curr)
        if next_unquoted == curr:
            break
        curr = next_unquoted
    if raw.startswith("/") or raw.startswith("\\\\") or curr.startswith("/") or curr.startswith("\\\\"):
        raise PermissionError("Path containment violation: leading slash or UNC.")
    if ":" in raw or ":" in curr:
        raise PermissionError("Path containment violation: drive letter or stream ':' detected.")
    for cand in (raw, curr):
        p = Path(cand)
        for part in p.parts:
            if part == "..":
                raise PermissionError("Path containment violation: '..' traversal detected.")
    target = (WORKSPACE / Path(raw)).resolve()
    try:
        if not target.is_relative_to(WORKSPACE):
            raise PermissionError(f"Path containment violation: resolves outside workspace.")
    except AttributeError:
        target.relative_to(WORKSPACE)
    return target

def read_file_range(rel_path: str, start_line: int = 1, end_line: int = 200) -> str:
    target = _resolve_safe(rel_path)
    if not target.is_file():
        raise FileNotFoundError(f"File not found: {{rel_path}}")
    start_line = max(1, start_line)
    end_line = max(start_line, end_line)
    lines_out = []
    with open(target, "r", encoding="utf-8", errors="replace") as fh:
        for idx, line in enumerate(fh, start=1):
            if idx > end_line:
                break
            if idx >= start_line:
                lines_out.append(f"{{idx}}: {{line.rstrip('\\r\\n')}}")
    return "\\n".join(lines_out)

def list_workspace_files(subdir: str = ".", pattern: str = "*", max_results: int = 200) -> list:
    target_dir = _resolve_safe(subdir)
    if not target_dir.is_dir():
        return []
    matched = []
    for root, dirs, files in os.walk(target_dir):
        dirs[:] = [d for d in dirs if d not in _EXCLUDED_DIRS]
        for f in files:
            if fnmatch.fnmatch(f, pattern):
                full_path = Path(root) / f
                try:
                    rel = full_path.relative_to(WORKSPACE)
                    matched.append(str(rel).replace("\\\\", "/"))
                    if len(matched) >= max_results:
                        return matched
                except ValueError:
                    pass
    return matched

def search_codebase(pattern: str, glob_filter: str = "*", max_count: int = 50) -> str:
    try:
        res = subprocess.run(
            ["rg", "--line-number", "--max-count", str(max_count), "-g", glob_filter, "--", pattern, str(WORKSPACE)],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=15, shell=False, encoding="utf-8", errors="replace"
        )
        if res.returncode in (0, 1) and res.stdout.strip():
            lines = res.stdout.strip().splitlines()
            cleaned = [l.replace(str(WORKSPACE) + os.sep, "").replace(str(WORKSPACE) + "/", "") for l in lines[:max_count]]
            return "\\n".join(cleaned)
    except Exception:
        pass

    try:
        rx = re.compile(pattern)
    except re.error as e:
        return f"Invalid regex: {{e}}"

    all_files = list_workspace_files(".", pattern=glob_filter, max_results=1000)
    results = []
    for f in all_files:
        try:
            abs_p = WORKSPACE / f
            if not abs_p.is_file():
                continue
            with open(abs_p, "r", encoding="utf-8", errors="replace") as fh:
                for line_idx, line in enumerate(fh, start=1):
                    if rx.search(line):
                        results.append(f"{{f}}:{{line_idx}}: {{line.strip()}}")
                    if len(results) >= max_count:
                        return "\\n".join(results)
        except Exception:
            pass
    return "\\n".join(results)

def run_build_check(command, timeout_sec: int = 60) -> dict:
    if isinstance(command, str):
        cmd_parts = shlex.split(command, posix=(os.name != "nt"))
    else:
        cmd_parts = list(command)
    if not cmd_parts:
        return {{"returncode": 1, "stdout": "", "stderr": "Empty command."}}
    for part in cmd_parts:
        for m in _SHELL_METACHRACTERS:
            if m in part:
                return {{"returncode": 1, "stdout": "", "stderr": f"Forbidden shell metacharacter: {{m}}"}}
    base_exe = Path(cmd_parts[0]).name.lower()
    for ext in (".exe", ".cmd", ".bat"):
        if base_exe.endswith(ext):
            base_exe = base_exe[:-len(ext)]
            break
    if base_exe not in _ALLOWED_EXECUTABLES:
        return {{"returncode": 1, "stdout": "", "stderr": f"Executable '{{base_exe}}' not allowed."}}
    if base_exe == "git":
        subcmds = [a for a in cmd_parts[1:] if not a.startswith("-")]
        if not subcmds or subcmds[0].lower() not in _ALLOWED_GIT_SUBCOMMANDS:
            return {{"returncode": 1, "stdout": "", "stderr": f"Git subcommand not allowed."}}
    try:
        proc = subprocess.Popen(
            cmd_parts, cwd=str(WORKSPACE), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, shell=False, encoding="utf-8", errors="replace"
        )
        out, err = proc.communicate(timeout=timeout_sec)
        return {{"returncode": proc.returncode, "stdout": out[-4000:], "stderr": err[-4000:]}}
    except Exception as e:
        return {{"returncode": 1, "stdout": "", "stderr": str(e)}}

def stage_file_edit(rel_path: str, new_content: str, summary: str = "") -> dict:
    target = _resolve_safe(rel_path)
    STAGING_DIR.mkdir(parents=True, exist_ok=True)
    if target.is_file():
        orig = target.read_text(encoding="utf-8", errors="replace")
        sha = hashlib.sha256(orig.encode("utf-8")).hexdigest()
    else:
        orig = ""
        sha = "NEW_FILE"
    diff_lines = list(difflib.unified_diff(
        orig.splitlines(keepends=True), new_content.splitlines(keepends=True),
        fromfile=f"a/{{rel_path}}", tofile=f"b/{{rel_path}}", lineterm=""
    ))
    diff_text = "\\n".join(diff_lines)
    safe_name = rel_path.replace("/", "_").replace("\\\\", "_").replace(":", "_")
    cand_path = STAGING_DIR / f"{{safe_name}}.candidate"
    diff_path = STAGING_DIR / f"{{safe_name}}.diff"
    cand_path.write_text(new_content, encoding="utf-8")
    diff_path.write_text(diff_text, encoding="utf-8")
    meta = {{
        "rel_path": rel_path.replace("\\\\", "/"),
        "abs_path": str(target),
        "candidate_path": str(cand_path),
        "diff_path": str(diff_path),
        "diff": diff_text,
        "original_content": orig,
        "candidate_content": new_content,
        "base_sha256": sha,
        "summary": summary
    }}
    STAGED_PATCHES.append(meta)
    (STAGING_DIR / "patches_manifest.json").write_text(json.dumps(STAGED_PATCHES, indent=2), encoding="utf-8")
    return meta
"""
