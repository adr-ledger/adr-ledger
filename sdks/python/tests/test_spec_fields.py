import importlib.util
from pathlib import Path


def test_generated_spec_fields_up_to_date():
    here = Path(__file__).resolve().parents[1]
    spec = importlib.util.spec_from_file_location("gen", here / "scripts" / "gen_spec_fields.py")
    gen = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(gen)
    assert (here / "src" / "adr_ledger" / "_spec_fields.py").read_text("utf-8") == gen.build(), "run python scripts/gen_spec_fields.py"
