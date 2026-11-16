import asyncio
import io
import os
import re
import shutil
import uuid
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated

import qrcode
import qrcode.image.svg
from fastapi import (
    FastAPI,
    File,
    HTTPException,
    Response,
    UploadFile,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from backend.cleanup import auto_cleanup_loop
from backend.database import close_db, init_db
from backend.utils import DEFAULT_CHANNELS, UPLOAD_DIR, format_bytes
from backend.websocket import manager
from backend.zeroconf_service import get_local_ip, start_zeroconf, stop_zeroconf


@asynccontextmanager
async def lifespan(app: FastAPI):
    server_port = int(os.getenv("PORT", "8000"))
    await init_db()
    await start_zeroconf(port=server_port)
    cleanup_task = asyncio.create_task(auto_cleanup_loop())
    try:
        yield
    finally:
        cleanup_task.cancel()
        await stop_zeroconf()
        await close_db()


app = FastAPI(title="ChatLocal API", lifespan=lifespan)

cors_origins_env = os.getenv("CORS_ORIGINS", "*")
allowed_origins = (
    ["*"]
    if cors_origins_env.strip() == "*"
    else [o.strip() for o in cors_origins_env.split(",") if o.strip()]
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.websocket("/ws/{username}")
async def websocket_endpoint(websocket: WebSocket, username: str):
    is_connected = await manager.connect(websocket, username)
    if not is_connected:
        return
    try:
        while True:
            raw_data = await websocket.receive_text()
            await manager.handle_client_message(websocket, username, raw_data)
    except WebSocketDisconnect:
        await manager.disconnect(websocket)
    except (RuntimeError, OSError) as e:
        print(f"Error o desconexión en WebSocket ({username}): {e}")
        await manager.disconnect(websocket)


# Montaje estático público de archivos subidos
UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
app.mount("/static/uploads", StaticFiles(directory=str(UPLOAD_DIR)), name="uploads")


@app.post("/upload")
async def upload_file(file: Annotated[UploadFile, File(...)]):
    if not file.filename:
        raise HTTPException(status_code=400, detail="Nombre de archivo inválido.")

    # Sanitizar el nombre original y prefijar UUID corto para evitar colisiones
    clean_name = re.sub(r"[^a-zA-Z0-9._-]", "_", Path(file.filename).name)
    unique_filename = f"{uuid.uuid4().hex[:8]}_{clean_name}"
    destination = UPLOAD_DIR / unique_filename

    try:
        with destination.open("wb") as buffer:
            shutil.copyfileobj(file.file, buffer)
    except OSError as e:
        raise HTTPException(
            status_code=500, detail="No se pudo guardar el archivo."
        ) from e
    finally:
        await file.close()

    return {
        "filename": file.filename,
        "url": f"/static/uploads/{unique_filename}",
    }


@app.get("/api/server-info")
async def get_server_info():
    """Devuelve las URLs locales para conectarse vía IP y vía mDNS (chat.local)."""
    local_ip = get_local_ip()
    port = int(os.getenv("PORT", "8000"))
    return {
        "local_ip": local_ip,
        "port": port,
        "http_url": f"http://{local_ip}:{port}",
        "mdns_url": f"http://chat.local:{port}",
    }


@app.get("/api/qr")
async def get_qr_code(url: str | None = None):
    """Genera y sirve un código QR en formato vectorial SVG."""
    local_ip = get_local_ip()
    port = int(os.getenv("PORT", "8000"))
    target_url = url or f"http://{local_ip}:{port}"

    factory = qrcode.image.svg.SvgPathImage
    img = qrcode.make(target_url, image_factory=factory)
    buf = io.BytesIO()
    img.save(buf)

    return Response(content=buf.getvalue(), media_type="image/svg+xml")


@app.get("/api/channels")
async def get_channels():
    """Devuelve los canales temáticos disponibles en el servidor."""
    return DEFAULT_CHANNELS


@app.get("/api/files")
async def get_uploaded_files():
    """Devuelve la lista de archivos y documentos compartidos en el servidor."""
    image_exts = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp"}
    files_list = []

    if UPLOAD_DIR.exists() and UPLOAD_DIR.is_dir():
        for file_path in UPLOAD_DIR.iterdir():
            if file_path.name == ".gitkeep" or not file_path.is_file():
                continue
            try:
                stat = file_path.stat()
                name = file_path.name
                # Extraer nombre legible eliminando el prefijo uuid (ej: "a1b2c3d4_documento.pdf")
                display_name = name.split("_", 1)[1] if "_" in name else name
                ext = file_path.suffix.lower()
                iso_ts = (
                    datetime.fromtimestamp(stat.st_mtime, tz=UTC)
                    .isoformat()
                    .replace("+00:00", "Z")
                )
                files_list.append(
                    {
                        "filename": name,
                        "display_name": display_name,
                        "url": f"/static/uploads/{name}",
                        "size": stat.st_size,
                        "size_formatted": format_bytes(stat.st_size),
                        "is_image": ext in image_exts,
                        "extension": ext,
                        "timestamp": iso_ts,
                    }
                )
            except OSError as e:
                print(f"Error leyendo archivo {file_path.name}: {e}")

    # Ordenar del más reciente al más antiguo
    files_list.sort(key=lambda x: x["timestamp"], reverse=True)
    return files_list


# Servir el frontend compilado de forma segura contra Path Traversal (Punto 1.5)
frontend_dist = (Path(__file__).resolve().parent.parent / "frontend" / "dist").resolve()

if frontend_dist.exists() and frontend_dist.is_dir():
    assets_dir = frontend_dist / "assets"
    if assets_dir.exists() and assets_dir.is_dir():
        app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")

    @app.get("/{full_path:path}")
    async def serve_react_app(full_path: str):
        candidate_path = (frontend_dist / full_path).resolve()

        # Verificar estrictamente que la ruta resuelta no escape de frontend_dist
        if not candidate_path.is_relative_to(frontend_dist):
            raise HTTPException(status_code=403, detail="Acceso denegado.")

        if candidate_path.exists() and candidate_path.is_file():
            return FileResponse(str(candidate_path))

        index_file = frontend_dist / "index.html"
        if index_file.exists():
            return FileResponse(str(index_file))
        raise HTTPException(status_code=404, detail="Archivo index.html no encontrado.")

else:

    @app.get("/")
    async def msg():
        return {
            "message": "Frontend no encontrado. Por favor, construye el frontend y colócalo en la carpeta 'frontend/dist'."
        }
