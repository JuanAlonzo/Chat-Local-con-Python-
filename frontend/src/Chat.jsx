import { useState, useEffect, useRef, useMemo, useCallback } from "react";
import QrModal from "./QrModal.jsx";
import {
  ATTACHMENT_PREFIX,
  IMAGE_EXTENSIONS,
  buildHttpBaseUrl,
  buildWebSocketUrl,
  downloadFile,
  formatFileSize,
  formatLocalTime,
  playNotificationSound,
} from "./utils.js";

const ESTIMATED_ITEM_HEIGHT = 68;
const OVERSCAN_COUNT = 6;
const MAX_MESSAGE_LENGTH =
  Number(import.meta.env.VITE_MAX_MESSAGE_LENGTH) || 1000;

const DEFAULT_CHANNELS = [
  { id: "general", name: "general", desc: "Chat general para toda la oficina" },
  { id: "anuncios", name: "anuncios", desc: "Avisos y comunicados importantes" },
  { id: "proyectos", name: "proyectos", desc: "Coordinación y tareas de equipo" },
  { id: "random", name: "random", desc: "Charlas informales y memes" },
];

function renderMessageContent(content, onImageLoad) {
  if (typeof content !== "string" || !content.startsWith(ATTACHMENT_PREFIX)) {
    return <div className="message-text">{content}</div>;
  }

  const rawUrl = content.slice(ATTACHMENT_PREFIX.length).trim();
  const fullUrl = rawUrl.startsWith("http")
    ? rawUrl
    : `${buildHttpBaseUrl()}${rawUrl}`;
  const fileName = decodeURIComponent(rawUrl.split("/").pop() || "archivo");

  if (IMAGE_EXTENSIONS.test(rawUrl)) {
    return (
      <div className="message-attachment">
        <div
          className="attachment-image-wrapper"
          onClick={() => downloadFile(fullUrl, fileName)}
          title="Haz clic sobre la imagen para descargarla"
        >
          <img
            src={fullUrl}
            alt={fileName}
            onLoad={onImageLoad}
            className="attachment-image clickable-image"
          />
          <div className="image-download-overlay">
            <span>⬇️ Descargar</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="message-attachment">
      <a
        href={fullUrl}
        download={fileName}
        target="_blank"
        rel="noopener noreferrer"
        className="attachment-link"
      >
        📎 Descargar {fileName}
      </a>
    </div>
  );
}

function findStartIndex(offsets, scrollTop) {
  let low = 0;
  let high = offsets.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (offsets[mid] <= scrollTop) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return Math.max(0, low - 1);
}

function Chat({ username, onLogout, onAuthError }) {
  const [messages, setMessages] = useState([]);
  const [connectedUsers, setConnectedUsers] = useState([]);
  const [inputValue, setInputValue] = useState("");
  const [privateTarget, setPrivateTarget] = useState(null);
  const [status, setStatus] = useState("Conectando...");
  const [unreadCount, setUnreadCount] = useState(0);

  // Canales o Salas temáticas simples
  const [channels, setChannels] = useState(DEFAULT_CHANNELS);
  const [currentChannel, setCurrentChannel] = useState("general");
  const [channelUnread, setChannelUnread] = useState({});

  // Pestaña lateral de "Archivos y Documentos compartidos"
  const [sidebarTab, setSidebarTab] = useState("users"); // "users" | "files"
  const [sharedFiles, setSharedFiles] = useState([]);
  const [filesFilter, setFilesFilter] = useState("todos"); // "todos" | "imagenes" | "documentos"
  const [filesSearch, setFilesSearch] = useState("");

  // PWA (Progressive Web App) - Prompt de instalación nativa
  const [installPrompt, setInstallPrompt] = useState(null);

  // Citar y Responder (Quotes)
  const [replyingTo, setReplyingTo] = useState(null);

  // Indicador de "Escribiendo..."
  const [typingUsers, setTypingUsers] = useState(new Map());

  // Notificaciones de escritorio
  const [notificationPerm, setNotificationPerm] = useState(
    typeof window !== "undefined" && "Notification" in window
      ? Notification.permission
      : "denied"
  );

  // Estados de carga, arrastre y previsualización de archivos
  const [isUploading, setIsUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(null);
  const [pendingFile, setPendingFile] = useState(null);
  const [isDragging, setIsDragging] = useState(false);

  // Estados de interfaz (Responsive y QR)
  const [showUsersDrawer, setShowUsersDrawer] = useState(false);
  const [showQrModal, setShowQrModal] = useState(false);

  // Estados para Scroll Virtual
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(420);
  const [itemHeights, setItemHeights] = useState({});

  const wsRef = useRef(null);
  const reconnectTimerRef = useRef(null);
  const reconnectAttemptsRef = useRef(0);
  const scrollContainerRef = useRef(null);
  const isAtBottomRef = useRef(true);
  const fileInputRef = useRef(null);
  const inputFieldRef = useRef(null);
  const dragCounterRef = useRef(0);
  const lastTypingSentRef = useRef(0);
  const currentChannelRef = useRef(currentChannel);
  const refreshSharedFilesRef = useRef(null);

  const scrollToBottom = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    requestAnimationFrame(() => {
      if (scrollContainerRef.current) {
        scrollContainerRef.current.scrollTop =
          scrollContainerRef.current.scrollHeight;
        isAtBottomRef.current = true;
        setUnreadCount(0);
      }
    });
  }, []);

  // Cargar lista de archivos compartidos desde el servidor
  const refreshSharedFiles = useCallback(() => {
    fetch(`${buildHttpBaseUrl()}/api/files`)
      .then((res) => (res.ok ? res.json() : []))
      .then((data) => {
        if (Array.isArray(data)) setSharedFiles(data);
      })
      .catch((err) => console.warn("Aviso al consultar archivos compartidos:", err));
  }, []);

  // Sincronizar referencias actualizadas para eventos asíncronos del socket
  useEffect(() => {
    currentChannelRef.current = currentChannel;
  }, [currentChannel]);

  useEffect(() => {
    refreshSharedFilesRef.current = refreshSharedFiles;
  }, [refreshSharedFiles]);

  // Cargar canales configurados en el servidor
  useEffect(() => {
    fetch(`${buildHttpBaseUrl()}/api/channels`)
      .then((res) => (res.ok ? res.json() : []))
      .then((data) => {
        if (Array.isArray(data) && data.length > 0) setChannels(data);
      })
      .catch(() => {});
    refreshSharedFiles();
  }, [refreshSharedFiles]);

  // Manejo de Instalabilidad PWA (Progressive Web App)
  useEffect(() => {
    const handleBeforeInstall = (e) => {
      e.preventDefault();
      setInstallPrompt(e);
    };
    const handleAppInstalled = () => {
      setInstallPrompt(null);
    };

    window.addEventListener("beforeinstallprompt", handleBeforeInstall);
    window.addEventListener("appinstalled", handleAppInstalled);

    return () => {
      window.removeEventListener("beforeinstallprompt", handleBeforeInstall);
      window.removeEventListener("appinstalled", handleAppInstalled);
    };
  }, []);

  const handleInstallClick = async () => {
    if (!installPrompt) return;
    try {
      await installPrompt.prompt();
      const choice = await installPrompt.userChoice;
      if (choice && choice.outcome === "accepted") {
        setInstallPrompt(null);
      }
    } catch (err) {
      console.warn("Aviso durante la instalación de la PWA:", err);
    }
  };

  // Solicitar permiso de notificaciones
  const requestNotificationAccess = async () => {
    if ("Notification" in window) {
      const res = await Notification.requestPermission();
      setNotificationPerm(res);
      if (res === "granted") {
        playNotificationSound();
      }
    }
  };

  // Medir el alto del contenedor del scroll virtual
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const updateViewport = () => {
      setViewportHeight(container.clientHeight || 420);
    };
    updateViewport();

    const resizeObserver = new ResizeObserver(updateViewport);
    resizeObserver.observe(container);
    return () => resizeObserver.disconnect();
  }, []);

  // Ciclo de vida del WebSocket con reconexión automática y manejo de eventos
  useEffect(() => {
    let isDisposed = false;
    let authRejected = false;

    const connectWebSocket = () => {
      if (isDisposed) return;

      const wsUrl = buildWebSocketUrl(username);
      const socket = new WebSocket(wsUrl);
      wsRef.current = socket;

      socket.onopen = () => {
        if (isDisposed) {
          socket.close();
          return;
        }
        reconnectAttemptsRef.current = 0;
        setStatus("🟢 Conectado");
      };

      socket.onmessage = (event) => {
        if (isDisposed) return;

        let data;
        try {
          data = JSON.parse(event.data);
        } catch {
          data = {
            id: `legacy-${Date.now()}-${Math.random()}`,
            type: "system",
            content: String(event.data),
            timestamp: new Date().toISOString(),
          };
        }

        // 1. Manejo de 'escribiendo...'
        if (data.type === "typing") {
          if (data.sender === username) return;

          setTypingUsers((prev) => {
            const next = new Map(prev);
            if (next.has(data.sender)) {
              clearTimeout(next.get(data.sender)?.timer);
            }
            const timer = setTimeout(() => {
              setTypingUsers((curr) => {
                const updated = new Map(curr);
                updated.delete(data.sender);
                return updated;
              });
            }, 3000);
            next.set(data.sender, {
              timer,
              channel: (data.channel || "general").toLowerCase(),
              target: data.target,
            });
            return next;
          });
          return;
        }

        // 2. Errores críticos de conexión/autenticación
        if (
          data.type === "error" &&
          (data.code === 4000 || data.code === 4001 || data.code === 4003)
        ) {
          authRejected = true;
          onAuthError(data.content || "Desconectado del servidor.");
          return;
        }

        // 3. Vaciado de sala en tiempo real
        if (data.type === "room_cleared") {
          setMessages([
            {
              id: data.id,
              type: "system",
              content: data.content,
              timestamp: data.timestamp,
            },
          ]);
          setItemHeights({});
          setUnreadCount(0);
          scrollToBottom();
          refreshSharedFilesRef.current?.();
          return;
        }

        // 4. Historial
        if (data.type === "history" || data.type === "channel_history") {
          const hist = Array.isArray(data.messages) ? data.messages : [];
          if (data.type === "channel_history") {
            setMessages((prev) => {
              const others = prev.filter(
                (m) => (m.channel || "general") !== data.channel
              );
              return [...others, ...hist];
            });
          } else {
            setMessages(hist);
          }
          scrollToBottom();
          return;
        }

        // 5. Lista de usuarios conectados
        if (data.type === "user_list") {
          setConnectedUsers(Array.isArray(data.users) ? data.users : []);
          return;
        }

        // 6. Notificaciones de escritorio y sonido sutil
        const isOwn = data.sender === username;
        if (!isOwn && (data.type === "chat" || data.type === "private")) {
          const isHidden = document.hidden || !document.hasFocus();
          const isPrivate = data.type === "private";
          const isMentioned = Boolean(
            data.content && data.content.includes(`@${username}`)
          );

          if (isHidden) {
            playNotificationSound();

            if (
              (isPrivate || isMentioned) &&
              "Notification" in window &&
              Notification.permission === "granted"
            ) {
              const notifTitle = isPrivate
                ? `🔒 Mensaje privado de @${data.sender}`
                : `💬 @${data.sender} te mencionó`;
              const notifBody = data.content?.startsWith(ATTACHMENT_PREFIX)
                ? "📎 Envió un archivo o imagen"
                : data.content;
              new Notification(notifTitle, {
                body: notifBody,
                icon: "/vite.svg",
              });
            }
          }
        }

        // Quitar al remitente del indicador de 'escribiendo...' si envió un mensaje
        if (data.sender) {
          setTypingUsers((curr) => {
            if (!curr.has(data.sender)) return curr;
            const updated = new Map(curr);
            clearTimeout(updated.get(data.sender)?.timer);
            updated.delete(data.sender);
            return updated;
          });
        }

        // Actualizar lista de archivos si se recibió un adjunto
        if (data.content && data.content.startsWith(ATTACHMENT_PREFIX)) {
          refreshSharedFilesRef.current?.();
        }

        // Incrementar badge no leídos de canales si el mensaje pertenece a otro canal
        if (data.type === "chat" && data.channel) {
          const msgChan = data.channel.toLowerCase();
          if (msgChan !== currentChannelRef.current.toLowerCase()) {
            setChannelUnread((prev) => ({
              ...prev,
              [msgChan]: (prev[msgChan] || 0) + 1,
            }));
          }
        }

        // Agregar evento al flujo de mensajes
        setMessages((prev) => [...prev, data]);

        if (isAtBottomRef.current || isOwn) {
          scrollToBottom();
        } else {
          setUnreadCount((count) => count + 1);
        }
      };

      socket.onclose = (event) => {
        if (isDisposed || authRejected) return;

        if (
          event.code === 4000 ||
          event.code === 4001 ||
          event.code === 4003
        ) {
          authRejected = true;
          onAuthError(event.reason || "Has sido desconectado de la sala.");
          return;
        }

        setStatus("🟠 Reconectando...");
        const delay = Math.min(1000 * 2 ** reconnectAttemptsRef.current, 8000);
        reconnectAttemptsRef.current += 1;
        reconnectTimerRef.current = setTimeout(connectWebSocket, delay);
      };

      socket.onerror = () => {
        if (!isDisposed) {
          setStatus("🔴 Error de red");
        }
      };
    };

    connectWebSocket();

    return () => {
      isDisposed = true;
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
      }
      if (wsRef.current) {
        wsRef.current.close(1000, "Cierre de sesión");
        wsRef.current = null;
      }
    };
  }, [username, onAuthError, scrollToBottom]);

  // Selección y preparación de archivos para previsualización
  const handleFileSelected = useCallback((file) => {
    if (!file) return;
    const isImage = file.type.startsWith("image/");
    const previewUrl = isImage ? URL.createObjectURL(file) : null;

    setPendingFile({
      file,
      name: file.name || "captura_pantalla.png",
      size: formatFileSize(file.size),
      isImage,
      previewUrl,
    });
  }, []);

  const cancelPendingFile = useCallback(() => {
    if (pendingFile?.previewUrl) {
      URL.revokeObjectURL(pendingFile.previewUrl);
    }
    setPendingFile(null);
    setUploadProgress(null);
  }, [pendingFile]);

  // Interceptar Pegado desde el Portapapeles (Ctrl + V)
  useEffect(() => {
    const handleGlobalPaste = (e) => {
      const items = e.clipboardData?.items;
      if (!items) return;

      for (const item of items) {
        if (item.kind === "file") {
          const file = item.getAsFile();
          if (file) {
            e.preventDefault();
            handleFileSelected(file);
            break;
          }
        }
      }
    };

    window.addEventListener("paste", handleGlobalPaste);
    return () => window.removeEventListener("paste", handleGlobalPaste);
  }, [handleFileSelected]);

  // Manejadores de Drag & Drop
  const handleDragEnter = (e) => {
    e.preventDefault();
    dragCounterRef.current += 1;
    if (e.dataTransfer?.items && e.dataTransfer.items.length > 0) {
      setIsDragging(true);
    }
  };

  const handleDragLeave = (e) => {
    e.preventDefault();
    dragCounterRef.current -= 1;
    if (dragCounterRef.current <= 0) {
      setIsDragging(false);
      dragCounterRef.current = 0;
    }
  };

  const handleDragOver = (e) => {
    e.preventDefault();
  };

  const handleDrop = (e) => {
    e.preventDefault();
    dragCounterRef.current = 0;
    setIsDragging(false);
    const file = e.dataTransfer?.files?.[0];
    if (file) {
      handleFileSelected(file);
    }
  };

  // Mensajes mostrados según canal activo o conversación privada
  const displayedMessages = useMemo(() => {
    if (privateTarget) {
      return messages.filter(
        (m) =>
          (m.type === "private" &&
            (m.sender === privateTarget ||
              (Array.isArray(m.recipients)
                ? m.recipients.includes(privateTarget)
                : m.recipients === privateTarget))) ||
          m.type === "system" ||
          m.type === "error"
      );
    }
    return messages.filter((m) => {
      if (
        m.type === "system" ||
        m.type === "announcement" ||
        m.type === "error"
      ) {
        return true;
      }
      const msgChannel = (m.channel || "general").toLowerCase();
      return msgChannel === currentChannel.toLowerCase();
    });
  }, [messages, currentChannel, privateTarget]);

  // Filtrado y búsqueda de archivos compartidos
  const filteredSharedFiles = useMemo(() => {
    return sharedFiles.filter((f) => {
      if (filesFilter === "imagenes" && !f.is_image) return false;
      if (filesFilter === "documentos" && f.is_image) return false;
      if (filesSearch.trim()) {
        const query = filesSearch.toLowerCase().trim();
        return f.display_name.toLowerCase().includes(query);
      }
      return true;
    });
  }, [sharedFiles, filesFilter, filesSearch]);

  // Cálculo de posiciones para el Scroll Virtual
  const { offsets, totalHeight } = useMemo(() => {
    const count = displayedMessages.length;
    const nextOffsets = new Array(count);
    let runningTop = 0;

    for (let i = 0; i < count; i++) {
      nextOffsets[i] = runningTop;
      const msgId = displayedMessages[i].id;
      const h = itemHeights[msgId] ?? ESTIMATED_ITEM_HEIGHT;
      runningTop += h;
    }

    return { offsets: nextOffsets, totalHeight: runningTop };
  }, [displayedMessages, itemHeights]);

  const { startIndex, endIndex, startOffset } = useMemo(() => {
    const count = displayedMessages.length;
    if (count === 0) {
      return { startIndex: 0, endIndex: -1, startOffset: 0 };
    }

    const rawStart = findStartIndex(offsets, scrollTop);
    const bottomEdge = scrollTop + viewportHeight;
    let rawEnd = rawStart;
    while (rawEnd < count - 1 && offsets[rawEnd + 1] < bottomEdge) {
      rawEnd += 1;
    }

    const start = Math.max(0, rawStart - OVERSCAN_COUNT);
    const end = Math.min(count - 1, rawEnd + OVERSCAN_COUNT);
    return {
      startIndex: start,
      endIndex: end,
      startOffset: offsets[start] || 0,
    };
  }, [displayedMessages.length, offsets, scrollTop, viewportHeight]);

  const visibleMessages = useMemo(() => {
    if (endIndex < startIndex) return [];
    return displayedMessages.slice(startIndex, endIndex + 1);
  }, [displayedMessages, startIndex, endIndex]);

  const handleScroll = (e) => {
    const target = e.currentTarget;
    setScrollTop(target.scrollTop);
    const distanceFromBottom =
      target.scrollHeight - target.scrollTop - target.clientHeight;
    const nearBottom = distanceFromBottom <= 60;
    isAtBottomRef.current = nearBottom;
    if (nearBottom && unreadCount > 0) {
      setUnreadCount(0);
    }
  };

  const measureItemRef = useCallback((id, node) => {
    if (!node) return;
    const measuredHeight = node.getBoundingClientRect().height + 8;
    setItemHeights((prev) => {
      const prevHeight = prev[id];
      if (
        prevHeight !== undefined &&
        Math.abs(prevHeight - measuredHeight) <= 1
      ) {
        return prev;
      }
      return { ...prev, [id]: measuredHeight };
    });
  }, []);

  // Envío de la señal de 'escribiendo...' con debounce
  const handleInputChange = (e) => {
    const val = e.target.value;
    setInputValue(val);

    const now = Date.now();
    if (now - lastTypingSentRef.current > 2000) {
      lastTypingSentRef.current = now;
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(
          JSON.stringify({
            type: "typing",
            target: privateTarget || null,
            channel: currentChannel,
          })
        );
      }
    }
  };

  // Citar un mensaje
  const startReply = (msg) => {
    setReplyingTo({
      id: msg.id,
      sender: msg.sender,
      content: msg.content,
    });
    inputFieldRef.current?.focus();
  };

  // Envío de archivos con XMLHttpRequest para medir progreso real 0-100%
  const uploadAndSendFile = (fileToSend, optionalText = "") => {
    if (
      !wsRef.current ||
      wsRef.current.readyState !== WebSocket.OPEN ||
      isUploading
    ) {
      return;
    }

    const formData = new FormData();
    formData.append("file", fileToSend);

    setIsUploading(true);
    setUploadProgress(0);

    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${buildHttpBaseUrl()}/upload`, true);

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) {
        const percent = Math.round((e.loaded / e.total) * 100);
        setUploadProgress(percent);
      }
    };

    xhr.onload = () => {
      setIsUploading(false);
      setUploadProgress(null);

      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const data = JSON.parse(xhr.responseText);
          const attachmentMsg = `${ATTACHMENT_PREFIX} ${data.url}`;

          const targetWs = wsRef.current;
          const currentReply = replyingTo;

          if (privateTarget) {
            targetWs.send(
              JSON.stringify({
                type: "private",
                recipients: [privateTarget],
                content: attachmentMsg,
                reply_to: currentReply,
              })
            );
            if (optionalText.trim()) {
              targetWs.send(
                JSON.stringify({
                  type: "private",
                  recipients: [privateTarget],
                  content: optionalText.trim(),
                })
              );
            }
          } else {
            targetWs.send(
              JSON.stringify({
                type: "chat",
                content: attachmentMsg,
                reply_to: currentReply,
                channel: currentChannel,
              })
            );
            if (optionalText.trim()) {
              targetWs.send(
                JSON.stringify({
                  type: "chat",
                  content: optionalText.trim(),
                  channel: currentChannel,
                })
              );
            }
          }

          cancelPendingFile();
          setReplyingTo(null);
          setInputValue("");
          refreshSharedFiles();
        } catch (err) {
          console.error("Error procesando respuesta de archivo:", err);
        }
      } else {
        alert("Error al subir el archivo al servidor.");
      }
    };

    xhr.onerror = () => {
      setIsUploading(false);
      setUploadProgress(null);
      alert("Error de red al intentar transferir el archivo.");
    };

    xhr.send(formData);
  };

  const handleSendMessage = () => {
    if (pendingFile) {
      uploadAndSendFile(pendingFile.file, inputValue);
      return;
    }

    const text = inputValue.trim();
    if (
      !text ||
      !wsRef.current ||
      wsRef.current.readyState !== WebSocket.OPEN
    ) {
      return;
    }

    if (text.length > MAX_MESSAGE_LENGTH) {
      return;
    }

    const currentReply = replyingTo;

    if (privateTarget) {
      wsRef.current.send(
        JSON.stringify({
          type: "private",
          recipients: [privateTarget],
          content: text,
          reply_to: currentReply,
        })
      );
    } else {
      wsRef.current.send(
        JSON.stringify({
          type: "chat",
          content: text,
          reply_to: currentReply,
          channel: currentChannel,
        })
      );
    }

    setInputValue("");
    setReplyingTo(null);
  };

  const handleKeyDown = (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSendMessage();
    }
  };

  const togglePrivateRecipient = (targetUser) => {
    if (targetUser === username) return;
    setPrivateTarget((prev) => (prev === targetUser ? null : targetUser));
  };

  // Nombres de usuarios que están escribiendo en el canal o conversación actual
  const typingList = useMemo(() => {
    const list = [];
    typingUsers.forEach((info, typingSender) => {
      if (privateTarget) {
        if (info.target === username && typingSender === privateTarget) {
          list.push(typingSender);
        }
      } else {
        if (!info.target && (info.channel || "general") === currentChannel) {
          list.push(typingSender);
        }
      }
    });
    return list;
  }, [typingUsers, privateTarget, currentChannel, username]);

  return (
    <div
      className="chat-layout"
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      {/* Superposición visual de Drag & Drop */}
      {isDragging && (
        <div className="drag-drop-overlay">
          <div className="drag-drop-card">
            <span className="drag-drop-icon">📥</span>
            <h3>Suelta tu archivo o imagen aquí</h3>
            <p>Se cargará y podrás previsualizarlo antes de enviar</p>
          </div>
        </div>
      )}

      {/* Barra superior */}
      <header className="chat-header">
        <div className="header-user-info">
          <span>
            Hola, <b>{username}</b>
          </span>
          <small className="status-badge">{status}</small>
        </div>
        <div className="header-actions">
          {installPrompt && (
            <button
              type="button"
              onClick={handleInstallClick}
              className="pwa-install-btn"
              title="Instalar ChatLocal como App en tu dispositivo"
            >
              📲 Instalar
            </button>
          )}
          <button
            type="button"
            onClick={requestNotificationAccess}
            className={`notif-toggle-btn ${
              notificationPerm === "granted" ? "notif-active" : ""
            }`}
            title={
              notificationPerm === "granted"
                ? "Notificaciones de escritorio activadas"
                : "Activar notificaciones de escritorio"
            }
          >
            {notificationPerm === "granted" ? "🔔" : "🔕"}
          </button>
          <button
            type="button"
            onClick={() => setShowQrModal(true)}
            className="qr-toggle-btn"
            title="Conectar móvil con Código QR"
            aria-label="Código QR para móvil"
          >
            📱 QR
          </button>
          <button
            type="button"
            onClick={() => {
              setSidebarTab("files");
              setShowUsersDrawer(true);
            }}
            className="header-files-btn"
            title="Ver archivos y documentos compartidos"
            aria-label="Archivos compartidos"
          >
            📁 <span className="files-count-pill">{sharedFiles.length}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setSidebarTab("users");
              setShowUsersDrawer((prev) => (sidebarTab === "users" ? !prev : true));
            }}
            className="mobile-users-toggle-btn"
            title="Ver usuarios conectados"
            aria-label="Ver usuarios conectados"
          >
            👥 <span className="users-count-pill">{connectedUsers.length}</span>
          </button>
          <button onClick={onLogout} className="logout-btn">
            Salir
          </button>
        </div>
      </header>

      <div className="chat-body">
        {/* Área de mensajes con Scroll Virtual */}
        <div className="chat-main">
          {/* Barra de Canales Temáticos */}
          <div className="channels-bar">
            <span className="channels-label">Canales:</span>
            <div className="channels-scroll">
              {channels.map((ch) => {
                const isActive = currentChannel === ch.id && !privateTarget;
                const unread = channelUnread[ch.id] || 0;
                return (
                  <button
                    key={ch.id}
                    type="button"
                    onClick={() => {
                      setPrivateTarget(null);
                      setCurrentChannel(ch.id);
                      setChannelUnread((prev) => ({ ...prev, [ch.id]: 0 }));
                      setReplyingTo(null);
                      scrollToBottom();
                    }}
                    className={`channel-tab ${
                      isActive ? "channel-tab-active" : ""
                    }`}
                    title={ch.desc}
                  >
                    <span className="channel-hash">#</span>
                    <span className="channel-name">{ch.name}</span>
                    {unread > 0 && (
                      <span className="channel-unread-pill">{unread}</span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
          <div
            ref={scrollContainerRef}
            onScroll={handleScroll}
            className="messages-area"
          >
            {displayedMessages.length === 0 ? (
              <div className="empty-chat">
                No hay mensajes en #{currentChannel} aún. ¡Sé el primero en saludar o comparte un archivo!
              </div>
            ) : (
              <div
                className="virtual-spacer"
                style={{ height: `${totalHeight}px` }}
              >
                <div
                  className="virtual-window"
                  style={{ transform: `translateY(${startOffset}px)` }}
                >
                  {visibleMessages.map((msg) => {
                    const isOwn = msg.sender === username;
                    const timeStr = formatLocalTime(msg.timestamp);

                    if (msg.type === "system") {
                      return (
                        <div
                          key={msg.id}
                          ref={(node) => measureItemRef(msg.id, node)}
                          className="message-row system-row"
                        >
                          <span className="system-badge">
                            {msg.content} <small>{timeStr}</small>
                          </span>
                        </div>
                      );
                    }

                    if (msg.type === "announcement") {
                      return (
                        <div
                          key={msg.id}
                          ref={(node) => measureItemRef(msg.id, node)}
                          className="message-row announcement-row"
                        >
                          <div className="announcement-badge">
                            <div className="announcement-header">
                              <span className="announcement-title">
                                📢 Aviso del Administrador (@{msg.sender})
                              </span>
                              <span className="message-time">{timeStr}</span>
                            </div>
                            <div className="announcement-content">
                              {msg.content}
                            </div>
                          </div>
                        </div>
                      );
                    }

                    if (msg.type === "error") {
                      return (
                        <div
                          key={msg.id}
                          ref={(node) => measureItemRef(msg.id, node)}
                          className="message-row error-row"
                        >
                          <span className="error-badge">
                            {msg.content} <small>{timeStr}</small>
                          </span>
                        </div>
                      );
                    }

                    if (msg.type === "private") {
                      const recList = Array.isArray(msg.recipients)
                        ? msg.recipients.join(", ")
                        : msg.recipients;
                      return (
                        <div
                          key={msg.id}
                          ref={(node) => measureItemRef(msg.id, node)}
                          className={`message-row ${
                            isOwn ? "own-row" : "other-row"
                          }`}
                        >
                          <div className="message-bubble private-bubble">
                            <div className="message-meta">
                              <span className="private-label">
                                🔒{" "}
                                {isOwn
                                  ? `Privado para @${recList}`
                                  : `Privado de @${msg.sender}`}
                              </span>
                              <div className="meta-right">
                                <span className="message-time">{timeStr}</span>
                                <button
                                  type="button"
                                  onClick={() => startReply(msg)}
                                  className="msg-reply-btn"
                                  title="Citar / Responder"
                                >
                                  ↩️
                                </button>
                              </div>
                            </div>
                            {/* Visualización de Mensaje Citado */}
                            {msg.reply_to && (
                              <div className="quote-box">
                                <div className="quote-header">
                                  ↩️ @{msg.reply_to.sender}
                                </div>
                                <div className="quote-text">
                                  {msg.reply_to.content?.startsWith(
                                    ATTACHMENT_PREFIX
                                  )
                                    ? "📎 Archivo adjunto"
                                    : msg.reply_to.content}
                                </div>
                              </div>
                            )}
                            {renderMessageContent(msg.content, (e) => {
                              const rowNode =
                                e.currentTarget.closest(".message-row");
                              if (rowNode) measureItemRef(msg.id, rowNode);
                            })}
                          </div>
                        </div>
                      );
                    }

                    // Mensaje de chat general
                    return (
                      <div
                        key={msg.id}
                        ref={(node) => measureItemRef(msg.id, node)}
                        className={`message-row ${
                          isOwn ? "own-row" : "other-row"
                        }`}
                      >
                        <div
                          className={`message-bubble ${
                            isOwn ? "own-bubble" : "other-bubble"
                          }`}
                        >
                          <div className="message-meta">
                            <strong className="message-sender">
                              {isOwn ? "Tú" : msg.sender}
                            </strong>
                            <div className="meta-right">
                              <span className="message-time">{timeStr}</span>
                              <button
                                type="button"
                                onClick={() => startReply(msg)}
                                className="msg-reply-btn"
                                title="Citar / Responder"
                              >
                                ↩️
                              </button>
                            </div>
                          </div>
                          {/* Visualización de Mensaje Citado */}
                          {msg.reply_to && (
                            <div className="quote-box">
                              <div className="quote-header">
                                ↩️ @{msg.reply_to.sender}
                              </div>
                              <div className="quote-text">
                                {msg.reply_to.content?.startsWith(
                                  ATTACHMENT_PREFIX
                                )
                                  ? "📎 Archivo adjunto"
                                  : msg.reply_to.content}
                              </div>
                            </div>
                          )}
                          {renderMessageContent(msg.content, (e) => {
                            const rowNode =
                              e.currentTarget.closest(".message-row");
                            if (rowNode) measureItemRef(msg.id, rowNode);
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {unreadCount > 0 && (
            <button onClick={scrollToBottom} className="unread-floating-btn">
              ⬇ {unreadCount} mensaje{unreadCount > 1 ? "s" : ""} nuevo
              {unreadCount > 1 ? "s" : ""}
            </button>
          )}

          {/* Indicador de "Escribiendo..." */}
          {typingList.length > 0 && (
            <div className="typing-banner">
              <span className="typing-icon">✍️</span>
              <span className="typing-text">
                <b>{typingList.join(", ")}</b>{" "}
                {typingList.length > 1
                  ? "están escribiendo..."
                  : "está escribiendo..."}
              </span>
            </div>
          )}

          {/* Banner de mensaje que se está citando/respondiendo */}
          {replyingTo && (
            <div className="replying-banner">
              <div className="replying-left">
                <span className="replying-icon">↩️</span>
                <div className="replying-text-wrapper">
                  <span className="replying-author">
                    Respondiendo a <b>@{replyingTo.sender}</b>:
                  </span>
                  <span className="replying-snippet">
                    {replyingTo.content?.startsWith(ATTACHMENT_PREFIX)
                      ? "📎 Archivo adjunto"
                      : replyingTo.content}
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setReplyingTo(null)}
                className="clear-reply-btn"
                title="Cancelar respuesta"
              >
                ✕
              </button>
            </div>
          )}

          {/* Indicador de modo privado */}
          {privateTarget && (
            <div className="private-target-banner">
              <span>
                🔒 Enviando mensaje privado a <b>@{privateTarget}</b>
              </span>
              <button
                type="button"
                onClick={() => setPrivateTarget(null)}
                className="clear-private-btn"
              >
                ✕ Cancelar
              </button>
            </div>
          )}

          {/* Previsualización del archivo antes de enviar */}
          {pendingFile && (
            <div className="file-preview-card">
              <div className="file-preview-left">
                {pendingFile.isImage ? (
                  <img
                    src={pendingFile.previewUrl}
                    alt={pendingFile.name}
                    className="file-preview-thumb"
                  />
                ) : (
                  <div className="file-preview-doc-icon">📄</div>
                )}
                <div className="file-preview-info">
                  <div className="file-preview-name" title={pendingFile.name}>
                    {pendingFile.name}
                  </div>
                  <div className="file-preview-size">{pendingFile.size}</div>
                </div>
              </div>
              <button
                type="button"
                onClick={cancelPendingFile}
                className="file-preview-cancel-btn"
                title="Quitar archivo"
              >
                ✕
              </button>
            </div>
          )}

          {/* Barra de progreso de subida en tiempo real */}
          {uploadProgress !== null && (
            <div className="upload-progress-container">
              <div className="upload-progress-header">
                <span>Transfiriendo archivo...</span>
                <strong>{uploadProgress}%</strong>
              </div>
              <div className="upload-progress-track">
                <div
                  className="upload-progress-fill"
                  style={{ width: `${uploadProgress}%` }}
                />
              </div>
            </div>
          )}

          {/* Barra de entrada */}
          <div className="input-area">
            <input
              ref={fileInputRef}
              type="file"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) handleFileSelected(file);
                e.target.value = "";
              }}
              style={{ display: "none" }}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={isUploading}
              className="attach-btn"
              title="Adjuntar archivo o imagen (también puedes arrastrar o pegar con Ctrl+V)"
            >
              {isUploading ? "⏳" : "📎"}
            </button>
            <input
              ref={inputFieldRef}
              type="text"
              value={inputValue}
              onChange={handleInputChange}
              onKeyDown={handleKeyDown}
              maxLength={MAX_MESSAGE_LENGTH}
              placeholder={
                pendingFile
                  ? `Comentario opcional para ${pendingFile.name}...`
                  : replyingTo
                    ? `Responde a @${replyingTo.sender}...`
                    : privateTarget
                      ? `Mensaje privado para @${privateTarget}...`
                      : "Escribe un mensaje, pega una captura o arrastra un archivo..."
              }
            />
            <small className="char-counter">
              {inputValue.length}/{MAX_MESSAGE_LENGTH}
            </small>
            <button
              onClick={handleSendMessage}
              disabled={!inputValue.trim() && !pendingFile}
              className="send-btn"
            >
              {pendingFile ? "Enviar Archivo" : "Enviar"}
            </button>
          </div>
        </div>

        {/* Backdrop para cerrar el drawer en móviles al tocar afuera */}
        {showUsersDrawer && (
          <div
            className="users-backdrop"
            onClick={() => setShowUsersDrawer(false)}
            aria-hidden="true"
          />
        )}

        {/* Panel lateral con pestañas: Usuarios y Archivos Compartidos */}
        <aside
          className={`users-sidebar ${showUsersDrawer ? "drawer-open" : ""}`}
        >
          <div className="sidebar-tabs-bar">
            <button
              type="button"
              className={`sidebar-tab-btn ${sidebarTab === "users" ? "tab-active" : ""}`}
              onClick={() => setSidebarTab("users")}
            >
              👥 ({connectedUsers.length})
            </button>
            <button
              type="button"
              className={`sidebar-tab-btn ${sidebarTab === "files" ? "tab-active" : ""}`}
              onClick={() => setSidebarTab("files")}
            >
              📁 Archivos ({sharedFiles.length})
            </button>
            <button
              type="button"
              className="drawer-close-btn"
              onClick={() => setShowUsersDrawer(false)}
              aria-label="Cerrar panel lateral"
            >
              ✕
            </button>
          </div>

          {sidebarTab === "users" ? (
            <div className="sidebar-tab-content">
              <ul className="users-list">
                {connectedUsers.map((u) => {
                  const isMe = u === username;
                  const isSelected = privateTarget === u;
                  return (
                    <li
                      key={u}
                      onClick={() => {
                        togglePrivateRecipient(u);
                        setShowUsersDrawer(false);
                      }}
                      className={`user-item ${isMe ? "user-me" : "user-clickable"} ${
                        isSelected ? "user-selected" : ""
                      }`}
                      title={
                        isMe
                          ? "Tu usuario"
                          : "Haz clic para enviar un mensaje privado"
                      }
                    >
                      <span className="online-dot" />
                      <span className="user-name">
                        {u} {isMe && "(Tú)"}
                      </span>
                      {isSelected && <span className="private-tag">🔒</span>}
                    </li>
                  );
                })}
              </ul>
              <div className="sidebar-footer">
                Toca un usuario para hablar en privado
              </div>
            </div>
          ) : (
            <div className="sidebar-tab-content files-tab-container">
              {/* Filtros de archivo */}
              <div className="files-filter-chips">
                <button
                  type="button"
                  className={`chip-btn ${filesFilter === "todos" ? "chip-active" : ""}`}
                  onClick={() => setFilesFilter("todos")}
                >
                  Todos
                </button>
                <button
                  type="button"
                  className={`chip-btn ${filesFilter === "imagenes" ? "chip-active" : ""}`}
                  onClick={() => setFilesFilter("imagenes")}
                >
                  🖼️ Fotos
                </button>
                <button
                  type="button"
                  className={`chip-btn ${filesFilter === "documentos" ? "chip-active" : ""}`}
                  onClick={() => setFilesFilter("documentos")}
                >
                  📄 Docs
                </button>
              </div>

              {/* Buscador de archivos */}
              <div className="files-search-wrapper">
                <input
                  type="text"
                  placeholder="🔍 Buscar por nombre..."
                  value={filesSearch}
                  onChange={(e) => setFilesSearch(e.target.value)}
                  className="files-search-input"
                />
                {filesSearch && (
                  <button
                    type="button"
                    onClick={() => setFilesSearch("")}
                    className="clear-search-btn"
                    title="Limpiar búsqueda"
                  >
                    ✕
                  </button>
                )}
              </div>

              {/* Lista de archivos compartidos */}
              <div className="shared-files-scroll">
                {filteredSharedFiles.length === 0 ? (
                  <div className="empty-files-hint">
                    {filesSearch.trim()
                      ? "No hay archivos que coincidan con la búsqueda."
                      : "No se han compartido archivos aún."}
                  </div>
                ) : (
                  filteredSharedFiles.map((file) => (
                    <div key={file.filename} className="file-item-card">
                      <div className="file-item-visual">
                        {file.is_image ? (
                          <img
                            src={
                              file.url.startsWith("http")
                                ? file.url
                                : `${buildHttpBaseUrl()}${file.url}`
                            }
                            alt={file.display_name}
                            className="file-thumb-img"
                            loading="lazy"
                          />
                        ) : (
                          <div className="file-doc-badge">📄</div>
                        )}
                      </div>
                      <div className="file-item-info">
                        <span className="file-item-title" title={file.display_name}>
                          {file.display_name}
                        </span>
                        <div className="file-item-sub">
                          <small>{file.size_formatted}</small>
                          <small>•</small>
                          <small>{formatLocalTime(file.timestamp)}</small>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          downloadFile(
                            file.url.startsWith("http")
                              ? file.url
                              : `${buildHttpBaseUrl()}${file.url}`,
                            file.display_name
                          )
                        }
                        className="file-download-action-btn"
                        title="Descargar archivo"
                      >
                        ⬇️
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
        </aside>
      </div>

      {/* Modal del Código QR */}
      <QrModal isOpen={showQrModal} onClose={() => setShowQrModal(false)} />
    </div>
  );
}

export default Chat;
