import asyncio
import socket

from zeroconf import IPVersion, ServiceInfo
from zeroconf.asyncio import AsyncZeroconf

_async_zeroconf: AsyncZeroconf | None = None
_service_info: ServiceInfo | None = None


def get_local_ip() -> str:
    """Detecta la dirección IPv4 principal de la máquina en la red local (LAN)."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        # No envía paquetes reales; solo determina la interfaz saliente hacia la LAN
        s.connect(("8.8.8.8", 80))
        return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        s.close()


async def start_zeroconf(port: int = 8000) -> bool:
    """Publica el servicio mDNS / Zeroconf como 'chat.local' en la red local."""
    global _async_zeroconf, _service_info

    if _async_zeroconf is not None:
        return True

    local_ip = get_local_ip()

    try:
        ip_bytes = socket.inet_aton(local_ip)
    except OSError:
        print(f"⚠️ No se pudo convertir la IP local '{local_ip}' para mDNS.")
        return False

    desc = {"path": "/", "app": "chatLocal"}

    _service_info = ServiceInfo(
        type_="_http._tcp.local.",
        name="ChatLocal Service._http._tcp.local.",
        addresses=[ip_bytes],
        port=port,
        properties=desc,
        server="chat.local.",
    )

    try:
        _async_zeroconf = AsyncZeroconf(ip_version=IPVersion.V4Only)
        await _async_zeroconf.async_register_service(_service_info)
        print(f"📡 Servicio mDNS activo: http://chat.local:{port} -> {local_ip}:{port}")
        return True
    except (OSError, RuntimeError, asyncio.CancelledError) as e:
        print(f"⚠️ No se pudo iniciar el servicio mDNS (chat.local): {e}")
        _async_zeroconf = None
        _service_info = None
        return False


async def stop_zeroconf():
    """Cancela el registro del servicio mDNS y libera los sockets de red."""
    global _async_zeroconf, _service_info

    if _async_zeroconf is not None:
        try:
            if _service_info is not None:
                await _async_zeroconf.async_unregister_service(_service_info)
            await _async_zeroconf.async_close()
            print("📡 Servicio mDNS detenido correctamente.")
        except (OSError, RuntimeError) as e:
            print(f"Error cerrando servicio mDNS: {e}")
        finally:
            _async_zeroconf = None
            _service_info = None
