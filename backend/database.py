import aiosqlite

from backend.utils import get_timestamp

DB_NAME = "chat.db"
_db_conn: aiosqlite.Connection | None = None


async def get_db() -> aiosqlite.Connection:
    """Obtiene o inicializa la conexión persistente a SQLite con modo WAL."""
    global _db_conn
    if _db_conn is None:
        _db_conn = await aiosqlite.connect(DB_NAME)
        _db_conn.row_factory = aiosqlite.Row
        await _db_conn.execute("PRAGMA journal_mode=WAL;")
        await _db_conn.execute("PRAGMA synchronous=NORMAL;")
    return _db_conn


async def init_db():
    db = await get_db()
    await db.execute("""
        CREATE TABLE IF NOT EXISTS messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL,
            content TEXT NOT NULL,
            timestamp TEXT NOT NULL
        )
    """)
    await db.commit()


async def close_db():
    global _db_conn
    if _db_conn is not None:
        await _db_conn.close()
        _db_conn = None


def _normalize_timestamp(ts: str) -> str:
    """Normaliza timestamps antiguos ('YYYY-MM-DD HH:MM:SS') a ISO 8601 UTC ('YYYY-MM-DDTHH:MM:SSZ')."""
    if not ts:
        return get_timestamp()
    if " " in ts and "T" not in ts:
        return ts.replace(" ", "T") + "Z"
    if not ts.endswith("Z") and "+" not in ts:
        return ts + "Z"
    return ts


async def save_message(
    username: str, content: str, timestamp: str | None = None
) -> dict:
    ts = timestamp or get_timestamp()
    db = await get_db()
    cursor = await db.execute(
        """
        INSERT INTO messages (username, content, timestamp) VALUES (?, ?, ?)
        """,
        (username, content, ts),
    )
    await db.commit()
    return {
        "id": f"db-{cursor.lastrowid}",
        "type": "chat",
        "sender": username,
        "content": content,
        "timestamp": ts,
    }


async def get_last_messages(limit: int = 100) -> list[dict]:
    db = await get_db()
    cursor = await db.execute(
        """
        SELECT id, username, content, timestamp FROM messages
        ORDER BY id DESC LIMIT ?
        """,
        (limit,),
    )
    rows = await cursor.fetchall()
    return [
        {
            "id": f"db-{row['id']}",
            "type": "chat",
            "sender": row["username"],
            "content": row["content"],
            "timestamp": _normalize_timestamp(row["timestamp"]),
        }
        for row in reversed(rows)
    ]
