import sqlite3
import sys
from pathlib import Path

db, audio = map(Path, sys.argv[1:])
if db.exists():
    raise SystemExit("Release upgrade verification requires an isolated runner profile")
db.parent.mkdir(parents=True, exist_ok=True)
with sqlite3.connect(db) as conn:
    conn.executescript(Path("source/crates/store/tests/fixtures/v013-library.sql").read_text(encoding="utf-8"))
    conn.execute("UPDATE downloads SET path = ? WHERE path = 'upgrade-fixture.m4a'", (str(audio),))
    assert conn.execute("PRAGMA user_version").fetchone()[0] == 9
