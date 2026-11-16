import asyncio
import time
from datetime import UTC, datetime, timedelta
from typing import Any

from backend.database import purge_old_messages
from backend.utils import (
    AUTO_PURGE_ENABLED,
    AUTO_PURGE_INTERVAL_SECONDS,
    AUTO_PURGE_TTL_HOURS,
    UPLOAD_DIR,
    format_bytes,
)


async def purge_old_data(ttl_hours: int = AUTO_PURGE_TTL_HOURS) -> dict[str, Any]:
    """Purga mensajes de la base de datos y archivos físicos anteriores al TTL especificado."""
    cutoff_time = datetime.now(UTC) - timedelta(hours=ttl_hours)
    cutoff_iso = cutoff_time.isoformat().replace("+00:00", "Z")
    cutoff_epoch = time.time() - (ttl_hours * 3600)

    # 1. Purga de mensajes en la base de datos SQLite
    deleted_msgs = await purge_old_messages(cutoff_iso)

    # 2. Purga de archivos en disco (UPLOAD_DIR)
    deleted_files = 0
    deleted_bytes = 0

    if UPLOAD_DIR.exists():
        for file_path in UPLOAD_DIR.iterdir():
            if file_path.name == ".gitkeep" or not file_path.is_file():
                continue
            try:
                stat = file_path.stat()
                if stat.st_mtime < cutoff_epoch:
                    size = stat.st_size
                    file_path.unlink(missing_ok=True)
                    deleted_files += 1
                    deleted_bytes += size
            except OSError as e:
                print(f"Error purgando archivo huérfano {file_path.name}: {e}")

    result = {
        "deleted_messages": deleted_msgs,
        "deleted_files": deleted_files,
        "deleted_bytes": deleted_bytes,
        "formatted_bytes": format_bytes(deleted_bytes),
        "ttl_hours": ttl_hours,
        "cutoff_iso": cutoff_iso,
    }

    if deleted_msgs > 0 or deleted_files > 0:
        print(
            f"[Auto-Purga TTL] Limpieza ejecutada (>{ttl_hours}h): "
            f"{deleted_msgs} mensajes eliminados, {deleted_files} archivos eliminados ({format_bytes(deleted_bytes)} liberados)."
        )

    return result


async def auto_cleanup_loop():
    """Tarea periódica en segundo plano que ejecuta la purga automática si está habilitada."""
    if not AUTO_PURGE_ENABLED:
        print("[Auto-Purga] Servicio deshabilitado por configuración.")
        return

    print(
        f"[Auto-Purga] Servicio iniciado. TTL: {AUTO_PURGE_TTL_HOURS}h (~{AUTO_PURGE_TTL_HOURS // 24} días), "
        f"intervalo de verificación: {AUTO_PURGE_INTERVAL_SECONDS}s."
    )

    # Espera inicial para no competir con el arranque del servidor
    await asyncio.sleep(10)

    while True:
        try:
            await purge_old_data(AUTO_PURGE_TTL_HOURS)
        except asyncio.CancelledError:
            break
        except Exception as e:
            print(f"[Auto-Purga] Error inesperado en ciclo de limpieza: {e}")

        try:
            await asyncio.sleep(AUTO_PURGE_INTERVAL_SECONDS)
        except asyncio.CancelledError:
            break
