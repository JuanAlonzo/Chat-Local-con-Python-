import os

import uvicorn

if __name__ == "__main__":
    host = os.getenv("HOST", "0.0.0.0")
    port = int(os.getenv("PORT", "8000"))

    print("Iniciando servidor...")
    print(f"Entra desde tu navegador a http://localhost:{port}")
    print("Para que otros entren desde la red local, usa la IP de esta máquina.")

    uvicorn.run("backend.main:app", host=host, port=port, reload=True)
