"""沿用 sdks/python/tests 的假 ADR Ledger（sdks/typescript/test/fake-ledger，真 Ed25519 收據、可注入停機）。
langchain-core 沒裝時整個目錄 SKIP（印原因）。"""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(ROOT / "sdks/python/src"))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

try:
    import langchain_core  # noqa: F401
except ImportError:  # pragma: no cover
    collect_ignore_glob = ["test_*.py"]
    print("SKIP integrations/langchain/python：langchain-core 未安裝（pip install 'langchain-core>=1,<2'）", file=sys.stderr)
else:
    _spec = importlib.util.spec_from_file_location("adr_sdk_test_conftest", ROOT / "sdks/python/tests/conftest.py")
    _sdk = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(_sdk)
    fake = _sdk.fake
    env = _sdk.env
