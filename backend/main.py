import os
import re
import shutil
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated

from fastapi import (
    FastAPI,
    File,
    HTTPException,
    UploadFile,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from backend.database import close_db, init_db
from backend.websocket import manager


@asynccontextmanager
async def lifespan(app: FastAPI):
    await init_db()
    try:
        yield
    finally:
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


# Directorio local para archivos subidos y montaje estático público
UPLOAD_DIR = (Path(__file__).resolve().parent.parent / "static" / "uploads").resolve()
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
