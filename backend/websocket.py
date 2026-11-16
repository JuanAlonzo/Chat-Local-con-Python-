import asyncio
import json
import time
from collections import deque
from typing import Any

from fastapi import WebSocket, WebSocketDisconnect
from starlette.websockets import WebSocketState

from backend.cleanup import purge_old_data
from backend.database import (
    clear_all_messages,
    get_last_messages,
    get_messages_count,
    save_message,
)
from backend.utils import (
    ADMIN_TOKEN,
    AUTO_PURGE_ENABLED,
    AUTO_PURGE_TTL_HOURS,
    DB_PATH,
    DEFAULT_CHANNELS,
    MAX_MESSAGE_LENGTH,
    RATE_LIMIT_MAX_MESSAGES,
    RATE_LIMIT_WINDOW_SECONDS,
    UPLOAD_DIR,
    format_bytes,
    format_duration,
    generate_event_id,
    get_timestamp,
    validate_username,
)

SERVER_START_TIME = time.time()


class ConnectionManager:
    def __init__(self):
        self.active_connections: dict[WebSocket, str] = {}
        self.rate_limits: dict[WebSocket, deque[float]] = {}
        self.admin_connections: set[WebSocket] = set()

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
            self.admin_connections.discard(ws)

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
        self.admin_connections.discard(websocket)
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

    async def send_direct_notice(
        self, websocket: WebSocket, content: str, notice_type: str = "system"
    ):
        """Envía un aviso directo solo al socket emisor sin guardarlo en la base de datos."""
        await self._safe_send(
            websocket,
            {
                "id": generate_event_id(),
                "type": notice_type,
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
                self.admin_connections.discard(ws)

    async def broadcast_system(self, content: str):
        payload = {
            "id": generate_event_id(),
            "type": "system",
            "content": content,
            "timestamp": get_timestamp(),
        }
        await self.broadcast_event(payload)

    async def broadcast_chat(
        self,
        sender: str,
        content: str,
        reply_to: dict[str, Any] | None = None,
        channel: str = "general",
    ):
        clean_channel = (channel or "general").strip().lstrip("#").lower() or "general"
        saved_msg = await save_message(
            sender, content, reply_to=reply_to, channel=clean_channel
        )
        await self.broadcast_event(saved_msg)

    async def handle_typing(
        self,
        sender_ws: WebSocket,
        username: str,
        target: str | None = None,
        channel: str = "general",
    ):
        """Reenvía la señal de 'escribiendo...' al destinatario privado o a toda la sala/canal."""
        clean_channel = (channel or "general").strip().lstrip("#").lower() or "general"
        typing_payload = {
            "type": "typing",
            "sender": username,
            "target": target,
            "channel": clean_channel,
            "timestamp": get_timestamp(),
        }

        if target:
            # Enviar únicamente al destinatario privado
            user_to_ws = {
                user: ws for ws, user in list(self.active_connections.items())
            }
            target_ws = user_to_ws.get(target)
            if target_ws and target_ws != sender_ws:
                await self._safe_send(target_ws, typing_payload)
        else:
            # Broadcast público a todos excepto el emisor
            other_sockets = [
                ws for ws in list(self.active_connections.keys()) if ws != sender_ws
            ]
            if other_sockets:
                await asyncio.gather(
                    *(self._safe_send(ws, typing_payload) for ws in other_sockets),
                    return_exceptions=True,
                )

    async def send_private_message(
        self,
        sender_ws: WebSocket,
        sender: str,
        recipients_raw: list[str] | str,
        message: str,
        reply_to: dict[str, Any] | None = None,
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
                "reply_to": reply_to,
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

    async def handle_slash_command(
        self, websocket: WebSocket, username: str, command_line: str
    ):
        """Maneja comandos slash en el chat (/auth, /help, /clear, /purge-uploads, /kick, /announce, /stats)."""
        parts = command_line.split(" ", 1)
        cmd = parts[0].lower()
        arg = parts[1].strip() if len(parts) > 1 else ""

        is_admin = websocket in self.admin_connections

        # 1. Autenticación de Administrador
        if cmd == "/auth":
            if not arg:
                await self.send_direct_notice(
                    websocket, "⚠️ Uso: /auth <clave_administrador>"
                )
                return
            if arg == ADMIN_TOKEN:
                self.admin_connections.add(websocket)
                await self.send_direct_notice(
                    websocket,
                    "🔓 ¡Autenticado con éxito como Administrador para esta sesión! Escribe '/help' o '/admin' para ver tus comandos.",
                )
            else:
                await self.send_direct_notice(
                    websocket, "⛔ Contraseña de administrador incorrecta."
                )
            return

        # 2. Cerrar sesión de Administrador
        if cmd == "/logout-admin":
            if is_admin:
                self.admin_connections.discard(websocket)
                await self.send_direct_notice(
                    websocket, "🔒 Has salido del modo Administrador."
                )
            else:
                await self.send_direct_notice(
                    websocket, "ℹ️ No tienes una sesión de administrador activa."
                )
            return

        # 3. Ayuda de comandos
        if cmd in ("/help", "/admin"):
            if is_admin:
                help_text = (
                    "🛠️ Comandos de Administrador disponibles:\n"
                    "• /clear  o  /purge-messages : Vacía todo el historial de la base de datos y la sala.\n"
                    "• /purge-uploads : Elimina todos los archivos adjuntos subidos al servidor.\n"
                    "• /purge [horas] : Ejecuta la purga de mensajes y archivos anteriores a N horas (por defecto 168h / 7 días).\n"
                    "• /kick <usuario> : Desconecta forzosamente a un usuario de la sala.\n"
                    "• /announce <mensaje> : Emite un anuncio destacado a todos los usuarios.\n"
                    "• /stats : Consulta métricas en vivo (usuarios, mensajes, tamaño de BD, TTL y archivos).\n"
                    "• /logout-admin : Sale del modo Administrador."
                )
            else:
                help_text = (
                    "💡 Comandos disponibles:\n"
                    "• @usuario mensaje : Enviar un mensaje privado.\n"
                    "• /auth <clave> : Iniciar sesión como Administrador.\n"
                    "• /help : Ver esta ayuda."
                )
            await self.send_direct_notice(websocket, help_text)
            return

        # 4. Comandos protegidos que requieren privilegios de Administrador
        admin_cmds = {
            "/clear",
            "/purge-messages",
            "/purge-uploads",
            "/purge",
            "/clean",
            "/kick",
            "/announce",
            "/stats",
        }
        if cmd in admin_cmds and not is_admin:
            await self.send_direct_notice(
                websocket,
                "⛔ Permiso denegado. Este comando requiere privilegios de administrador. Usa '/auth <clave>' primero.",
            )
            return

        # Ejecución de comandos de Administrador:
        if cmd in ("/clear", "/purge-messages"):
            deleted_count = await clear_all_messages()
            clear_payload = {
                "id": generate_event_id(),
                "type": "room_cleared",
                "content": f"🧹 El administrador @{username} limpió el historial ({deleted_count} mensajes eliminados).",
                "timestamp": get_timestamp(),
            }
            await self.broadcast_event(clear_payload)
            return

        if cmd == "/purge-uploads":
            deleted_files = 0
            deleted_bytes = 0
            if UPLOAD_DIR.exists() and UPLOAD_DIR.is_dir():
                for f in UPLOAD_DIR.glob("*"):
                    if f.is_file() and f.name != ".gitkeep":
                        try:
                            f_size = f.stat().st_size
                            f.unlink(missing_ok=True)
                            deleted_files += 1
                            deleted_bytes += f_size
                        except OSError as e:
                            print(f"Error borrando archivo adjunto {f}: {e}")

            await self.send_direct_notice(
                websocket,
                f"🗑️ Se eliminaron {deleted_files} archivos adjuntos ({format_bytes(deleted_bytes)} liberados).",
            )
            await self.broadcast_system(
                f"🧹 El administrador @{username} ha purgado los archivos adjuntos del servidor."
            )
            return

        if cmd in ("/purge", "/clean"):
            ttl_h = AUTO_PURGE_TTL_HOURS
            if arg:
                try:
                    ttl_h = max(1, int(arg.strip()))
                except ValueError:
                    await self.send_direct_notice(
                        websocket, "⚠️ Uso: /purge [horas] (ejemplo: /purge 24)"
                    )
                    return
            res = await purge_old_data(ttl_hours=ttl_h)
            await self.send_direct_notice(
                websocket,
                f"🧹 Purga ejecutada (> {ttl_h}h):\n"
                f"• Mensajes eliminados: {res['deleted_messages']}\n"
                f"• Archivos eliminados: {res['deleted_files']} ({res['formatted_bytes']} liberados)",
            )
            return

        if cmd == "/kick":
            if not arg:
                await self.send_direct_notice(websocket, "⚠️ Uso: /kick <usuario>")
                return
            target_username = arg.lstrip("@").strip()
            if target_username == username:
                await self.send_direct_notice(
                    websocket, "⚠️ No puedes expulsarte a ti mismo."
                )
                return

            user_to_ws = {
                user: ws for ws, user in list(self.active_connections.items())
            }
            target_ws = user_to_ws.get(target_username)
            if not target_ws:
                await self.send_direct_notice(
                    websocket, f"⚠️ El usuario '{target_username}' no está conectado."
                )
                return

            # Notificar al expulsado y cerrar con código 4003
            await self._safe_send(
                target_ws,
                {
                    "id": generate_event_id(),
                    "type": "error",
                    "code": 4003,
                    "content": f"👢 Fuiste desconectado de la sala por el administrador @{username}.",
                    "timestamp": get_timestamp(),
                },
            )
            try:
                await target_ws.close(
                    code=4003, reason="Desconectado por administrador"
                )
            except (WebSocketDisconnect, RuntimeError, OSError):
                pass

            self.active_connections.pop(target_ws, None)
            self.rate_limits.pop(target_ws, None)
            self.admin_connections.discard(target_ws)

            await self.send_direct_notice(
                websocket, f"✅ Usuario '{target_username}' expulsado con éxito."
            )
            await self.broadcast_system(
                f"🔴 {target_username} fue desconectado por el administrador."
            )
            await self.send_user_list()
            return

        if cmd == "/announce":
            if not arg:
                await self.send_direct_notice(
                    websocket, "⚠️ Uso: /announce <mensaje_del_anuncio>"
                )
                return
            announcement_payload = {
                "id": generate_event_id(),
                "type": "announcement",
                "sender": username,
                "content": arg,
                "timestamp": get_timestamp(),
            }
            await self.broadcast_event(announcement_payload)
            return

        if cmd == "/stats":
            active_users = list(self.active_connections.values())
            total_msgs = await get_messages_count()
            db_size = DB_PATH.stat().st_size if DB_PATH.exists() else 0

            upload_files = (
                [
                    f
                    for f in UPLOAD_DIR.glob("*")
                    if f.is_file() and f.name != ".gitkeep"
                ]
                if UPLOAD_DIR.exists()
                else []
            )
            uploads_size = sum(f.stat().st_size for f in upload_files)
            uptime_str = format_duration(time.time() - SERVER_START_TIME)

            purge_info = (
                f"Activa ({AUTO_PURGE_TTL_HOURS}h / ~{AUTO_PURGE_TTL_HOURS // 24} días)"
                if AUTO_PURGE_ENABLED
                else "Deshabilitada"
            )
            channel_names = [f"#{ch['name']}" for ch in DEFAULT_CHANNELS]

            stats_text = (
                "📊 Estadísticas del Servidor:\n"
                f"• Canales temáticos: {', '.join(channel_names)}\n"
                f"• Usuarios conectados ({len(active_users)}): {', '.join(sorted(active_users)) or 'Ninguno'}\n"
                f"• Mensajes guardados en BD: {total_msgs}\n"
                f"• Tamaño de la Base de Datos: {format_bytes(db_size)}\n"
                f"• Archivos adjuntos: {len(upload_files)} ({format_bytes(uploads_size)})\n"
                f"• Auto-purga (TTL): {purge_info}\n"
                f"• Tiempo activo (Uptime): {uptime_str}\n"
                f"• Sesión actual: Administrador activo ({username})"
            )
            await self.send_direct_notice(websocket, stats_text)
            return

        await self.send_direct_notice(
            websocket,
            f"⚠️ Comando desconocido '{cmd}'. Escribe '/help' para ver los comandos disponibles.",
        )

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

        msg_type = "chat"
        content = ""
        channel = "general"
        recipients: list[str] | str = []
        reply_to: dict[str, Any] | None = None

        # Intentar parsear como evento JSON tipado; fallback a texto plano
        try:
            parsed = json.loads(raw_data)
            if isinstance(parsed, dict):
                msg_type = parsed.get("type", "chat")
                raw_channel = str(parsed.get("channel", "general"))
                channel = raw_channel.strip().lstrip("#").lower() or "general"

                # 1. Evento para solicitar historial de un canal en específico
                if msg_type == "get_channel_history":
                    channel_msgs = await get_last_messages(limit=100, channel=channel)
                    await self._safe_send(
                        websocket,
                        {
                            "id": generate_event_id(),
                            "type": "channel_history",
                            "channel": channel,
                            "messages": channel_msgs,
                            "timestamp": get_timestamp(),
                        },
                    )
                    return

                # 2. Evento de 'escribiendo...'
                if msg_type == "typing":
                    target = parsed.get("target")
                    await self.handle_typing(
                        websocket, username, target=target, channel=channel
                    )
                    return

                content = str(parsed.get("content", "")).strip()
                recipients = parsed.get("recipients", [])
                if isinstance(parsed.get("reply_to"), dict):
                    reply_to = parsed.get("reply_to")
            else:
                content = str(raw_data).strip()
        except json.JSONDecodeError:
            content = raw_data.strip()

        if not content:
            return

        # Aplicar Rate Limiting a mensajes con contenido
        if not self.check_rate_limit(websocket):
            await self.send_error(
                websocket,
                "⏳ Estás enviando mensajes demasiado rápido. Espera unos segundos.",
                code=429,
            )
            return

        if len(content) > MAX_MESSAGE_LENGTH:
            await self.send_error(
                websocket,
                f"⚠️ El mensaje supera el límite de {MAX_MESSAGE_LENGTH} caracteres.",
                code=413,
            )
            return

        # Interceptar comandos que inician con '/' (Alternativa A)
        if content.startswith("/"):
            await self.handle_slash_command(websocket, username, content)
            return

        # Soportar comando @usuario incluso dentro de un evento 'chat'
        if msg_type == "private":
            await self.send_private_message(
                websocket, username, recipients, content, reply_to=reply_to
            )
        elif content.startswith("@"):
            parts = content.split(" ", 1)
            if len(parts) > 1 and parts[1].strip():
                target_str, private_text = parts[0][1:], parts[1].strip()
                await self.send_private_message(
                    websocket, username, target_str, private_text, reply_to=reply_to
                )
            else:
                await self.send_error(
                    websocket, "⚠️ Formato incorrecto. Usa '@usuario mensaje'."
                )
        else:
            await self.broadcast_chat(
                sender=username,
                content=content,
                reply_to=reply_to,
                channel=channel,
            )


manager = ConnectionManager()
