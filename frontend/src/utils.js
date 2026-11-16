export const ATTACHMENT_PREFIX = "[ATTACHMENT]:";
export const IMAGE_EXTENSIONS = /\.(jpg|jpeg|png|gif|webp)(\?.*)?$/i;

let audioCtx = null;

export function playNotificationSound() {
  try {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;

    if (!audioCtx) {
      audioCtx = new AudioContextClass();
    }

    if (audioCtx.state === "suspended") {
      audioCtx.resume();
    }

    const now = audioCtx.currentTime;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();

    osc.type = "sine";
    // Tono suave bifrecuencia (880Hz -> 1320Hz)
    osc.frequency.setValueAtTime(880, now);
    osc.frequency.exponentialRampToValueAtTime(1320, now + 0.12);

    // Volumen suave y decaimiento exponencial
    gain.gain.setValueAtTime(0.08, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.28);

    osc.connect(gain);
    gain.connect(audioCtx.destination);

    osc.start(now);
    osc.stop(now + 0.3);
  } catch (e) {
    console.warn("No se pudo reproducir el sonido sutil:", e);
  }
}

export async function downloadFile(url, defaultFilename = "archivo") {
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error("Fallo de descarga");
    const blob = await response.blob();
    const blobUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = blobUrl;
    link.download = defaultFilename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(blobUrl);
  } catch (err) {
    console.warn("Descargando vía enlace directo:", err);
    const link = document.createElement("a");
    link.href = url;
    link.download = defaultFilename;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }
}

export function buildHttpBaseUrl() {
  const envWsUrl = import.meta.env.VITE_WS_URL;
  if (envWsUrl && envWsUrl.trim()) {
    return envWsUrl
      .trim()
      .replace(/^wss:/i, "https:")
      .replace(/^ws:/i, "http:")
      .replace(/\/$/, "");
  }

  const protocol = window.location.protocol;
  const host = import.meta.env.VITE_WS_HOST || window.location.hostname;
  const isDevServer = window.location.port === "5173";
  const port = isDevServer
    ? import.meta.env.VITE_WS_PORT || "8000"
    : window.location.port || import.meta.env.VITE_WS_PORT || "8000";

  const portPart = port ? `:${port}` : "";
  return `${protocol}//${host}${portPart}`;
}

export function buildWebSocketUrl(username) {
  const encodedUser = encodeURIComponent(username);
  const envWsUrl = import.meta.env.VITE_WS_URL;
  if (envWsUrl && envWsUrl.trim()) {
    return `${envWsUrl.trim().replace(/\/$/, "")}/ws/${encodedUser}`;
  }

  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const host = import.meta.env.VITE_WS_HOST || window.location.hostname;
  const isDevServer = window.location.port === "5173";
  const port = isDevServer
    ? import.meta.env.VITE_WS_PORT || "8000"
    : window.location.port || import.meta.env.VITE_WS_PORT || "8000";

  const portPart = port ? `:${port}` : "";
  return `${protocol}//${host}${portPart}/ws/${encodedUser}`;
}

export function formatFileSize(bytes) {
  if (bytes === 0 || !bytes) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${(bytes / k ** i).toFixed(1)} ${sizes[i]}`;
}

export function formatLocalTime(isoString) {
  if (!isoString) return "";
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
