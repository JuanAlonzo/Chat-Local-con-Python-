import asyncio
import json
import time
from collections import deque
from typing import Any

from fastapi import WebSocket, WebSocketDisconnect
from starlette.websockets import WebSocketState

from backend.database import get_last_messages, save_message
from backend.utils import (
    MAX_MESSAGE_LENGTH,
    RATE_LIMIT_MAX_MESSAGES,
    RATE_LIMIT_WINDOW_SECONDS,
    generate_event_id,
    get_timestamp,
    validate_username,
)


class ConnectionManager:
    def __init__(self):
        self.active_connections: dict[WebSocket, str] = {}
        self.rate_limits: dict[WebSocket, deque[float]] = {}

    async def _safe_send(self, websocket: WebSocket, payload: dict[str, Any]) -> bool:
        """Envía un payload JSON a un cliente capturando cualquier fallo de red o desconexión."""
        try:
            if websocket.client_state == WebSocketState.CONNECTED:
                await websocket.send_json(payload)
                return True
        except (WebSocketDisconnect, RuntimeError, OSError, ValueError, TypeError) as e:
            print(f"Error enviando mensaje a cliente: {e}")
        return False

    async def connect(self, websocket: WebSocket, username: str) -> bool:
        await websocket.accept()

        # 3.1 Validación de nombre de usuario
        is_valid, error_msg = validate_username(username)
        if not is_valid:
            await self._safe_send(
                websocket,
                {
                    "id": generate_event_id(),
                    "type": "error",
                    "code": 4001,
                    "content": error_msg,
                    "timestamp": get_timestamp(),
                },
            )
            await websocket.close(code=4001, reason=error_msg)
            return False

        # Limpiar conexiones huérfanas antes de comprobar duplicados
        stale_sockets = [
            ws
            for ws, user in list(self.active_connections.items())
            if user == username and ws.client_state != WebSocketState.CONNECTED
        ]
        for ws in stale_sockets:
            self.active_connections.pop(ws, None)
            self.rate_limits.pop(ws, None)

        # 1.3 Comprobación de usuario duplicado notificando al cliente antes de cerrar
        if username in self.active_connections.values():
            dup_msg = f"El nombre de usuario '{username}' ya está en uso."
            await self._safe_send(
                websocket,
                {
                    "id": generate_event_id(),
                    "type": "error",
                    "code": 4000,
                    "content": dup_msg,
                    "timestamp": get_timestamp(),
                },
            )
            await websocket.close(code=4000, reason=dup_msg)
            return False

        self.active_connections[websocket] = username
        self.rate_limits[websocket] = deque()

        # Enviar historial en un único evento estructurado
        history = await get_last_messages()
        await self._safe_send(
            websocket,
            {
                "id": generate_event_id(),
                "type": "history",
                "messages": history,
                "timestamp": get_timestamp(),
            },
        )

        # Notificar ingreso al sistema y actualizar lista de presencia
        await self.broadcast_system(f"🔵 {username} se ha conectado al chat.")
        await self.send_user_list()
        return True

    async def disconnect(self, websocket: WebSocket):
        """Elimina un cliente cuando se desconecta y actualiza la presencia."""
        username = self.active_connections.pop(websocket, None)
        self.rate_limits.pop(websocket, None)
        if username:
            await self.broadcast_system(f"🔴 {username} salió del chat.")
            await self.send_user_list()

    def check_rate_limit(self, websocket: WebSocket) -> bool:
        """Verifica si el usuario excede el límite de mensajes por ventana de tiempo (Punto 3.2)."""
        now = time.monotonic()
        history = self.rate_limits.setdefault(websocket, deque())
        while history and (now - history[0]) > RATE_LIMIT_WINDOW_SECONDS:
            history.popleft()
        if len(history) >= RATE_LIMIT_MAX_MESSAGES:
            return False
        history.append(now)
        return True

    async def send_error(self, websocket: WebSocket, content: str, code: int = 400):
        await self._safe_send(
            websocket,
            {
                "id": generate_event_id(),
                "type": "error",
                "code": code,
                "content": content,
                "timestamp": get_timestamp(),
            },
        )

    async def broadcast_event(self, payload: dict[str, Any]):
        """Envía concurrentemente a todos los clientes activos sin que un fallo bloquee al resto (Punto 1.4)."""
        connections = list(self.active_connections.keys())
        if not connections:
            return
        results = await asyncio.gather(
            *(self._safe_send(ws, payload) for ws in connections),
            return_exceptions=True,
        )
        # Limpiar conexiones caídas detectadas durante el envío
        for ws, ok in zip(connections, results):
            if (
                ok is False or isinstance(ok, Exception)
            ) and ws.client_state != WebSocketState.CONNECTED:
                self.active_connections.pop(ws, None)
                self.rate_limits.pop(ws, None)

    async def broadcast_system(self, content: str):
        payload = {
            "id": generate_event_id(),
            "type": "system",
            "content": content,
            "timestamp": get_timestamp(),
        }
        await self.broadcast_event(payload)

    async def broadcast_chat(self, sender: str, content: str):
        saved_msg = await save_message(sender, content)
        await self.broadcast_event(saved_msg)

    async def send_private_message(
        self,
        sender_ws: WebSocket,
        sender: str,
        recipients_raw: list[str] | str,
        message: str,
    ):
        """Envía mensajes privados a los destinatarios y un eco de confirmación al remitente (Punto 1.1)."""
        if isinstance(recipients_raw, str):
            recipients = [
                r.strip().lstrip("@") for r in recipients_raw.split(",") if r.strip()
            ]
        else:
            recipients = [
                str(r).strip().lstrip("@") for r in recipients_raw if str(r).strip()
            ]

        # Eliminar duplicados preservando el orden
        recipients = list(dict.fromkeys(recipients))
        if not recipients:
            await self.send_error(
                sender_ws, "⚠️ Debes especificar al menos un destinatario válido."
            )
            return

        # Mapear usuarios activos a sus respectivos WebSockets
        user_to_ws = {user: ws for ws, user in list(self.active_connections.items())}
        delivered_ws: list[WebSocket] = []
        delivered_users: list[str] = []
        missing_users: list[str] = []

        for recipient in recipients:
            target_ws = user_to_ws.get(recipient)
            if target_ws is not None:
                delivered_users.append(recipient)
                if target_ws != sender_ws:
                    delivered_ws.append(target_ws)
            else:
                missing_users.append(recipient)

        if delivered_users:
            private_payload = {
                "id": generate_event_id(),
                "type": "private",
                "sender": sender,
                "recipients": delivered_users,
                "content": message,
                "timestamp": get_timestamp(),
            }
            # Enviar a destinatarios y también al propio remitente (eco)
            targets = delivered_ws + [sender_ws]
            await asyncio.gather(
                *(self._safe_send(ws, private_payload) for ws in targets),
                return_exceptions=True,
            )

        if missing_users:
            missing_str = ", ".join(f"'{u}'" for u in missing_users)
            await self.send_error(
                sender_ws,
                f"⚠️ Usuario(s) no encontrado(s) o desconectado(s): {missing_str}",
            )

    async def send_user_list(self):
        """Emite la lista de usuarios conectados como un evento separado del chat (Punto 4)."""
        users = sorted(self.active_connections.values())
        payload = {
            "id": generate_event_id(),
            "type": "user_list",
            "users": users,
            "timestamp": get_timestamp(),
        }
        await self.broadcast_event(payload)

    async def handle_client_message(
        self, websocket: WebSocket, username: str, raw_data: str
    ):
        """Procesa mensajes entrantes (JSON tipado o texto plano) aplicando límites de seguridad."""
        if len(raw_data) > MAX_MESSAGE_LENGTH * 2:
            await self.send_error(
                websocket,
                f"⚠️ El payload excede el tamaño máximo permitido ({MAX_MESSAGE_LENGTH} caracteres).",
                code=413,
            )
            return

        if not self.check_rate_limit(websocket):
            await self.send_error(
                websocket,
                "⏳ Estás enviando mensajes demasiado rápido. Espera unos segundos.",
                code=429,
            )
            return

        msg_type = "chat"
        content = ""
        recipients: list[str] | str = []

        # Intentar parsear como evento JSON tipado; fallback a texto plano
        try:
            parsed = json.loads(raw_data)
            if isinstance(parsed, dict):
                msg_type = parsed.get("type", "chat")
                content = str(parsed.get("content", "")).strip()
                recipients = parsed.get("recipients", [])
            else:
                content = str(raw_data).strip()
        except json.JSONDecodeError:
            content = raw_data.strip()

        if not content:
            return

        if len(content) > MAX_MESSAGE_LENGTH:
            await self.send_error(
                websocket,
                f"⚠️ El mensaje supera el límite de {MAX_MESSAGE_LENGTH} caracteres.",
                code=413,
            )
            return

        # Soportar comando @usuario incluso dentro de un evento 'chat'
        if msg_type == "private":
            await self.send_private_message(websocket, username, recipients, content)
        elif content.startswith("@"):
            parts = content.split(" ", 1)
            if len(parts) > 1 and parts[1].strip():
                target_str, private_text = parts[0][1:], parts[1].strip()
                await self.send_private_message(
                    websocket, username, target_str, private_text
                )
            else:
                await self.send_error(
                    websocket, "⚠️ Formato incorrecto. Usa '@usuario mensaje'."
                )
        else:
            await self.broadcast_chat(sender=username, content=content)


manager = ConnectionManager()
