#!/usr/bin/env python3
"""Script CLI de Administración y Mantenimiento para ChatLocal (Alternativa B).

Permite consultar estadísticas, limpiar el historial de mensajes,
purgar archivos adjuntos o resetear el entorno directamente desde la terminal.
"""

import argparse
import asyncio
import sys

from backend.database import clear_all_messages, close_db, get_messages_count, init_db
from backend.utils import (
    ADMIN_TOKEN,
    DB_PATH,
    UPLOAD_DIR,
    format_bytes,
)


def print_header(title: str):
    print("\n" + "=" * 50)
    print(f" 🛠️  CHATLOCAL CLI — {title.upper()}")
    print("=" * 50)


async def show_stats():
    print_header("Estadísticas del Servidor")
    await init_db()
    total_messages = await get_messages_count()
    await close_db()

    db_size = DB_PATH.stat().st_size if DB_PATH.exists() else 0

    upload_files = (
        [f for f in UPLOAD_DIR.glob("*") if f.is_file() and f.name != ".gitkeep"]
        if UPLOAD_DIR.exists()
        else []
    )
    uploads_size = sum(f.stat().st_size for f in upload_files)

    print("📦 Base de Datos:")
    print(f"   • Archivo: {DB_PATH}")
    print(f"   • Mensajes guardados: {total_messages}")
    print(f"   • Tamaño en disco: {format_bytes(db_size)}")

    print("\n📂 Archivos Adjuntos (Uploads):")
    print(f"   • Directorio: {UPLOAD_DIR}")
    print(f"   • Cantidad de archivos: {len(upload_files)}")
    print(f"   • Espacio utilizado: {format_bytes(uploads_size)}")

    print("\n🔑 Seguridad de Administrador:")
    is_default = ADMIN_TOKEN == "admin123"
    token_status = (
        "admin123 (⚠️ Por defecto, configúralo en .env con ADMIN_TOKEN)"
        if is_default
        else f"{ADMIN_TOKEN[:3]}*** (Personalizado en entorno)"
    )
    print(f"   • Token activo: {token_status}")
    print("=" * 50 + "\n")


async def clear_history():
    print_header("Limpiar Historial de Mensajes")
    await init_db()
    count = await clear_all_messages()
    await close_db()
    print(f"✅ Se han eliminado {count} mensajes de la base de datos.")
    print("   El contador autoincremental ha sido reiniciado a 1.")
    print("=" * 50 + "\n")


def purge_uploads():
    print_header("Purgar Archivos Adjuntos")
    if not UPLOAD_DIR.exists():
        print("ℹ️ El directorio de uploads no existe.")
        return

    deleted_count = 0
    deleted_bytes = 0

    for file_path in UPLOAD_DIR.glob("*"):
        if file_path.is_file() and file_path.name != ".gitkeep":
            try:
                size = file_path.stat().st_size
                file_path.unlink()
                deleted_count += 1
                deleted_bytes += size
            except OSError as e:
                print(f"⚠️ No se pudo eliminar {file_path.name}: {e}")

    print(
        f"✅ Se eliminaron {deleted_count} archivos adjuntos ({format_bytes(deleted_bytes)} liberados)."
    )
    print("=" * 50 + "\n")


async def reset_all():
    print_header("Reset Total del Chat")
    confirm = input(
        "⚠️  ¿Estás seguro de que deseas borrar TODOS los mensajes y adjuntos? (s/N): "
    )
    if confirm.strip().lower() not in ("s", "si", "y", "yes"):
        print("❌ Operación cancelada por el usuario.")
        return

    await clear_history()
    purge_uploads()
    print("🎉 ¡Reinicio completo finalizado con éxito!\n")


def main():
    parser = argparse.ArgumentParser(
        description="Gestor de tareas administrativas para ChatLocal (Consola)."
    )
    subparsers = parser.add_subparsers(dest="command", help="Comando a ejecutar")

    subparsers.add_parser(
        "stats", help="Muestra estadísticas de base de datos y archivos en disco."
    )
    subparsers.add_parser(
        "clear-history", help="Vacía todos los mensajes en la base de datos SQLite."
    )
    subparsers.add_parser(
        "purge-uploads", help="Elimina todos los archivos e imágenes subidos."
    )
    subparsers.add_parser(
        "reset-all", help="Ejecuta tanto clear-history como purge-uploads."
    )

    args = parser.parse_args()

    if args.command == "stats":
        asyncio.run(show_stats())
    elif args.command == "clear-history":
        asyncio.run(clear_history())
    elif args.command == "purge-uploads":
        purge_uploads()
    elif args.command == "reset-all":
        asyncio.run(reset_all())
    else:
        parser.print_help()
        sys.exit(1)


if __name__ == "__main__":
    main()
