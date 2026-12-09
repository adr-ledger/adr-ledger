"""the original store and its -wal / -shm are owner-only (0600) under umask 022; the store
directory must be 0700 (created so when missing, otherwise refuse to start). Mirrors sdks/typescript/test/store-perms.test.ts."""
from __future__ import annotations

import os
import stat

import pytest

from adr_ledger.errors import StoreWriteError
from adr_ledger.store import OriginalStore

pytestmark = pytest.mark.skipif(os.name == "nt", reason="POSIX permissions")


def mode(p) -> int:
    return stat.S_IMODE(os.stat(p).st_mode)


@pytest.fixture
def umask022(tmp_path):
    old = os.umask(0o022)
    stores = []
    os.chmod(tmp_path, 0o700)
    yield tmp_path, stores
    for s in stores:
        s.close()
    os.umask(old)


def test_db_wal_shm_all_0600(umask022):
    d, stores = umask022
    p = str(d / "orig.db")
    s = OriginalStore(p)
    stores.append(s)
    s.set_meta("probe", "x" * 5000)
    for f in (p, p + "-wal", p + "-shm"):
        assert os.path.exists(f), f
        assert mode(f) == 0o600, f


def test_missing_directory_created_0700(umask022):
    d, stores = umask022
    p = str(d / "a" / "b" / "orig.db")
    stores.append(OriginalStore(p))
    assert mode(d / "a" / "b") == 0o700
    assert mode(d / "a") == 0o700
    assert mode(p) == 0o600


def test_shared_directory_refused_not_chmodded(umask022):
    d, _ = umask022
    shared = d / "shared"
    shared.mkdir()
    os.chmod(shared, 0o755)
    with pytest.raises(StoreWriteError) as ei:
        OriginalStore(str(shared / "orig.db"))
    assert "mode 0755 but must be 0700" in str(ei.value)
    assert "chmod 700" in str(ei.value)
    assert mode(shared) == 0o755
    assert not (shared / "orig.db").exists()


def test_reopen_tightens_loose_files(umask022):
    d, stores = umask022
    p = str(d / "orig.db")
    first = OriginalStore(p)
    stores.append(first)
    first.set_meta("probe", "1")  # keeps -wal / -shm alive while `first` is open
    for f in (p, p + "-wal", p + "-shm"):
        os.chmod(f, 0o644)
    stores.append(OriginalStore(p))
    for f in (p, p + "-wal", p + "-shm"):
        assert mode(f) == 0o600, f
