import json

import aiosqlite

from backend.utils import DB_PATH, get_timestamp

DB_NAME = str(DB_PATH)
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
            timestamp TEXT NOT NULL,
            reply_to TEXT,
            channel TEXT DEFAULT 'general'
        )
    """)
    # Migración no destructiva si la base de datos existía sin reply_to o channel
    cursor = await db.execute("PRAGMA table_info(messages)")
    columns = [row["name"] for row in await cursor.fetchall()]
    if "reply_to" not in columns:
        await db.execute("ALTER TABLE messages ADD COLUMN reply_to TEXT")
    if "channel" not in columns:
        await db.execute("ALTER TABLE messages ADD COLUMN channel TEXT DEFAULT 'general'")
    await db.execute("CREATE INDEX IF NOT EXISTS idx_messages_channel ON messages(channel, id DESC)")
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
    username: str,
    content: str,
    timestamp: str | None = None,
    reply_to: dict | None = None,
    channel: str = "general",
) -> dict:
    ts = timestamp or get_timestamp()
    clean_channel = (channel or "general").strip().lstrip("#").lower() or "general"
    db = await get_db()
    reply_to_str = json.dumps(reply_to) if reply_to else None
    cursor = await db.execute(
        """
        INSERT INTO messages (username, content, timestamp, reply_to, channel) VALUES (?, ?, ?, ?, ?)
        """,
        (username, content, ts, reply_to_str, clean_channel),
    )
    await db.commit()
    return {
        "id": f"db-{cursor.lastrowid}",
        "type": "chat",
        "sender": username,
        "content": content,
        "timestamp": ts,
        "reply_to": reply_to,
        "channel": clean_channel,
    }


async def get_last_messages(
    limit: int = 100, channel: str | None = None
) -> list[dict]:
    db = await get_db()
    if channel:
        clean_channel = channel.strip().lstrip("#").lower()
        cursor = await db.execute(
            """
            SELECT id, username, content, timestamp, reply_to, channel FROM messages
            WHERE channel = ?
            ORDER BY id DESC LIMIT ?
            """,
            (clean_channel, limit),
        )
    else:
        cursor = await db.execute(
            """
            SELECT id, username, content, timestamp, reply_to, channel FROM messages
            ORDER BY id DESC LIMIT ?
            """,
            (limit,),
        )
    rows = await cursor.fetchall()
    results = []
    for row in reversed(rows):
        reply_data = None
        if row["reply_to"]:
            try:
                reply_data = json.loads(row["reply_to"])
            except (json.JSONDecodeError, TypeError):
                reply_data = None
        msg_channel = row["channel"] if "channel" in row.keys() and row["channel"] else "general"
        results.append(
            {
                "id": f"db-{row['id']}",
                "type": "chat",
                "sender": row["username"],
                "content": row["content"],
                "timestamp": _normalize_timestamp(row["timestamp"]),
                "reply_to": reply_data,
                "channel": msg_channel,
            }
        )
    return results


async def purge_old_messages(cutoff_iso: str) -> int:
    """Elimina mensajes cuyo timestamp sea anterior a cutoff_iso."""
    db = await get_db()
    cursor = await db.execute("DELETE FROM messages WHERE timestamp < ?", (cutoff_iso,))
    await db.commit()
    return cursor.rowcount


async def clear_all_messages() -> int:
    """Elimina todos los mensajes de la base de datos y reinicia el autoincremental."""
    db = await get_db()
    cursor = await db.execute("DELETE FROM messages")
    await db.execute("DELETE FROM sqlite_sequence WHERE name='messages'")
    await db.commit()
    return cursor.rowcount


async def get_messages_count() -> int:
    """Devuelve el total de mensajes almacenados en la base de datos."""
    db = await get_db()
    cursor = await db.execute("SELECT COUNT(*) AS total FROM messages")
    row = await cursor.fetchone()
    return int(row["total"]) if row else 0
