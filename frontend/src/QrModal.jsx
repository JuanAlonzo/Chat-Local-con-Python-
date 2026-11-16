import { useState, useEffect } from "react";
import { buildHttpBaseUrl } from "./utils.js";

function QrModal({ isOpen, onClose }) {
  const [serverInfo, setServerInfo] = useState(null);
  const [copiedKey, setCopiedKey] = useState(null);
  const [selectedUrlType, setSelectedUrlType] = useState("ip"); // "ip" o "mdns"

  useEffect(() => {
    if (!isOpen) return;

    let isMounted = true;
    const fetchInfo = async () => {
      try {
        const resp = await fetch(`${buildHttpBaseUrl()}/api/server-info`);
        if (resp.ok) {
          const data = await resp.json();
          if (isMounted) setServerInfo(data);
        }
      } catch (err) {
        console.error("No se pudo obtener información del servidor:", err);
      }
    };

    fetchInfo();
    return () => {
      isMounted = false;
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const baseUrl = buildHttpBaseUrl();
  const currentTargetUrl =
    selectedUrlType === "mdns" && serverInfo?.mdns_url
      ? serverInfo.mdns_url
      : serverInfo?.http_url || baseUrl;

  const qrImageUrl = `${baseUrl}/api/qr?url=${encodeURIComponent(currentTargetUrl)}`;

  const handleCopy = (text, key) => {
    navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 2000);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card qr-modal-card"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h3>📱 Conectar desde el Móvil</h3>
          <button
            type="button"
            className="modal-close-btn"
            onClick={onClose}
            aria-label="Cerrar ventana"
          >
            ✕
          </button>
        </div>

        <p className="modal-subtitle">
          Apunta la cámara de tu teléfono a la pantalla para unirte al chat sin
          escribir la IP.
        </p>

        <div className="qr-container">
          <img
            src={qrImageUrl}
            alt="Código QR de conexión"
            className="qr-image"
          />
        </div>

        {serverInfo && (
          <div className="qr-options">
            <div className="url-choice-tabs">
              <button
                type="button"
                className={`tab-btn ${selectedUrlType === "ip" ? "tab-active" : ""}`}
                onClick={() => setSelectedUrlType("ip")}
              >
                IP Local (Recomendado)
              </button>
              <button
                type="button"
                className={`tab-btn ${selectedUrlType === "mdns" ? "tab-active" : ""}`}
                onClick={() => setSelectedUrlType("mdns")}
              >
                chat.local (mDNS)
              </button>
            </div>

            <div className="url-copy-box">
              <code>{currentTargetUrl}</code>
              <button
                type="button"
                className="copy-btn"
                onClick={() => handleCopy(currentTargetUrl, "current")}
              >
                {copiedKey === "current" ? "✓ Copiado" : "Copiar"}
              </button>
            </div>
          </div>
        )}

        <div className="qr-footer-hint">
          💡 Ambos dispositivos deben estar conectados a la misma red Wi-Fi o
          LAN local.
        </div>
      </div>
    </div>
  );
}

export default QrModal;
