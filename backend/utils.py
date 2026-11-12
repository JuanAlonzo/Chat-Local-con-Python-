import re
import uuid
from datetime import UTC, datetime

USERNAME_REGEX = re.compile(r"^[a-zA-Z0-9_-]{3,15}$")
MAX_MESSAGE_LENGTH = 1000
RATE_LIMIT_MAX_MESSAGES = 5
RATE_LIMIT_WINDOW_SECONDS = 3.0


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
