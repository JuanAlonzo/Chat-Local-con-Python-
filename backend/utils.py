import os
import re
import uuid
from datetime import UTC, datetime
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
UPLOAD_DIR = (BASE_DIR / "static" / "uploads").resolve()
DB_PATH = (BASE_DIR / "chat.db").resolve()
ADMIN_TOKEN = os.getenv("ADMIN_TOKEN", "admin123")

USERNAME_REGEX = re.compile(r"^[a-zA-Z0-9_-]{3,15}$")
CHANNEL_REGEX = re.compile(r"^[a-zA-Z0-9_-]{2,20}$")
DEFAULT_CHANNELS = [
    {"id": "general", "name": "general", "desc": "Chat general para toda la oficina"},
    {"id": "anuncios", "name": "anuncios", "desc": "Avisos y comunicados importantes"},
    {"id": "proyectos", "name": "proyectos", "desc": "Coordinación y tareas de equipo"},
    {"id": "random", "name": "random", "desc": "Charlas informales y memes"},
]

MAX_MESSAGE_LENGTH = 1000
RATE_LIMIT_MAX_MESSAGES = 5
RATE_LIMIT_WINDOW_SECONDS = 3.0

# Política de auto-limpieza (TTL / Purga automática)
AUTO_PURGE_ENABLED = os.getenv("AUTO_PURGE_ENABLED", "true").lower() in ("1", "true", "yes")
AUTO_PURGE_TTL_HOURS = int(os.getenv("AUTO_PURGE_TTL_HOURS", "168"))  # 7 días por defecto
AUTO_PURGE_INTERVAL_SECONDS = int(os.getenv("AUTO_PURGE_INTERVAL_SECONDS", "3600"))  # 1 hora por ciclo


def get_timestamp() -> str:
    """Devuelve el timestamp actual en formato ISO 8601 UTC (ej. 2026-10-23T15:30:00Z)."""
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


def generate_event_id() -> str:
    """Genera un identificador único para cada evento/mensaje."""
    return str(uuid.uuid4())


def validate_username(username: str) -> tuple[bool, str]:
    """Valida que el nombre de usuario sea seguro y cumpla el formato permitido."""
    if not username or not username.strip():
        return False, "El nombre de usuario no puede estar vacío."
    if not USERNAME_REGEX.match(username):
        return (
            False,
            "El usuario debe tener entre 3 y 15 caracteres y solo contener letras, números, '-' o '_'.",
        )
    return True, ""


def format_bytes(bytes_count: int) -> str:
    """Formatea bytes a formato legible (KB, MB, GB)."""
    if bytes_count < 1024:
        return f"{bytes_count} B"
    if bytes_count < 1024 * 1024:
        return f"{bytes_count / 1024:.1f} KB"
    return f"{bytes_count / (1024 * 1024):.2f} MB"


def format_duration(seconds: float) -> str:
    """Formatea segundos transcurridos en formato legible."""
    total_seconds = int(seconds)
    hours, remainder = divmod(total_seconds, 3600)
    minutes, secs = divmod(remainder, 60)
    if hours > 0:
        return f"{hours}h {minutes}m {secs}s"
    if minutes > 0:
        return f"{minutes}m {secs}s"
    return f"{secs}s"
