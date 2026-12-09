"""Child process for crash tests: records one intent and dies with os._exit(137) at a hook point."""
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))
sys.path.insert(0, os.path.dirname(__file__))
from adr_ledger import LedgerClient  # noqa: E402
from adr_ledger.encoding import from_b64url  # noqa: E402
from conftest import MAIL, PAY  # noqa: E402

cfg = json.loads(os.environ["ADRL_CHILD"])
opts = cfg["options"]
opts["signer"] = (opts["signer"][0], from_b64url(cfg["secret"]))
die = lambda *_: os._exit(137)  # noqa: E731
opts["_test_hooks"] = {"after_store": die} if cfg["crash_at"] == "after_store" else {"after_send": die}
c = LedgerClient(**opts)
c.record_intent(**(PAY if cfg["kind"] == "payment" else MAIL))
print("NOT CRASHED")
