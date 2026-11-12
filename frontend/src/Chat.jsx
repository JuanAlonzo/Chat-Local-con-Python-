import { useState, useEffect, useRef, useMemo, useCallback } from "react";

const ESTIMATED_ITEM_HEIGHT = 62;
const OVERSCAN_COUNT = 6;
const MAX_MESSAGE_LENGTH = Number(import.meta.env.VITE_MAX_MESSAGE_LENGTH) || 1000;
const ATTACHMENT_PREFIX = "[ATTACHMENT]:";
const IMAGE_EXTENSIONS = /\.(jpg|jpeg|png|gif|webp)(\?.*)?$/i;

function buildWebSocketUrl(username) {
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

function buildHttpBaseUrl() {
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
        <img
          src={fullUrl}
          alt={fileName}
          onLoad={onImageLoad}
          className="attachment-image"
        />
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

function formatLocalTime(isoString) {
  if (!isoString) return "";
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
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
  const [isUploading, setIsUploading] = useState(false);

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

  // Ciclo de vida del WebSocket con reconexión automática y manejo de errores 4000/4001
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

        if (data.type === "error" && (data.code === 4000 || data.code === 4001)) {
          authRejected = true;
          onAuthError(data.content || "No se pudo iniciar sesión.");
          return;
        }

        if (data.type === "history") {
          const hist = Array.isArray(data.messages) ? data.messages : [];
          setMessages(hist);
          scrollToBottom();
          return;
        }

        if (data.type === "user_list") {
          setConnectedUsers(Array.isArray(data.users) ? data.users : []);
          return;
        }

        // Eventos que se agregan al flujo de mensajes (chat, private, system, error)
        setMessages((prev) => [...prev, data]);

        const isOwnMessage = data.sender === username;
        if (isAtBottomRef.current || isOwnMessage) {
          scrollToBottom();
        } else {
          setUnreadCount((count) => count + 1);
        }
      };

      socket.onclose = (event) => {
        if (isDisposed || authRejected) return;

        if (event.code === 4000 || event.code === 4001) {
          authRejected = true;
          onAuthError(
            event.reason || "El nombre de usuario no está disponible."
          );
          return;
        }

        setStatus("🟠 Reconectando...");
        const delay = Math.min(
          1000 * 2 ** reconnectAttemptsRef.current,
          8000
        );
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

  // Cálculo de posiciones para el Scroll Virtual
  const { offsets, totalHeight } = useMemo(() => {
    const count = messages.length;
    const nextOffsets = new Array(count);
    let runningTop = 0;

    for (let i = 0; i < count; i++) {
      nextOffsets[i] = runningTop;
      const msgId = messages[i].id;
      const h = itemHeights[msgId] ?? ESTIMATED_ITEM_HEIGHT;
      runningTop += h;
    }

    return { offsets: nextOffsets, totalHeight: runningTop };
  }, [messages, itemHeights]);

  const { startIndex, endIndex, startOffset } = useMemo(() => {
    const count = messages.length;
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
  }, [messages.length, offsets, scrollTop, viewportHeight]);

  const visibleMessages = useMemo(() => {
    if (endIndex < startIndex) return [];
    return messages.slice(startIndex, endIndex + 1);
  }, [messages, startIndex, endIndex]);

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
    const measuredHeight = node.getBoundingClientRect().height + 8; // +8px por margen/gap
    setItemHeights((prev) => {
      const prevHeight = prev[id];
      if (prevHeight !== undefined && Math.abs(prevHeight - measuredHeight) <= 1) {
        return prev;
      }
      return { ...prev, [id]: measuredHeight };
    });
  }, []);

  const sendMessage = () => {
    const text = inputValue.trim();
    if (!text || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
      return;
    }

    if (text.length > MAX_MESSAGE_LENGTH) {
      return;
    }

    if (privateTarget) {
      wsRef.current.send(
        JSON.stringify({
          type: "private",
          recipients: [privateTarget],
          content: text,
        })
      );
    } else {
      wsRef.current.send(
        JSON.stringify({
          type: "chat",
          content: text,
        })
      );
    }
    setInputValue("");
  };

  const handleFileChange = async (e) => {
    const selectedFile = e.target.files?.[0];
    if (!selectedFile) return;

    e.target.value = "";

    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
      return;
    }

    const formData = new FormData();
    formData.append("file", selectedFile);

    setIsUploading(true);
    try {
      const response = await fetch(`${buildHttpBaseUrl()}/upload`, {
        method: "POST",
        body: formData,
      });

      if (!response.ok) {
        throw new Error("Error al subir el archivo");
      }

      const data = await response.json();
      const attachmentMessage = `${ATTACHMENT_PREFIX} ${data.url}`;

      if (privateTarget) {
        wsRef.current.send(
          JSON.stringify({
            type: "private",
            recipients: [privateTarget],
            content: attachmentMessage,
          })
        );
      } else {
        wsRef.current.send(
          JSON.stringify({
            type: "chat",
            content: attachmentMessage,
          })
        );
      }
    } catch (err) {
      console.error("Fallo subiendo archivo:", err);
    } finally {
      setIsUploading(false);
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  };

  const togglePrivateRecipient = (targetUser) => {
    if (targetUser === username) return;
    setPrivateTarget((prev) => (prev === targetUser ? null : targetUser));
  };

  return (
    <div className="chat-layout">
      {/* Barra superior */}
      <header className="chat-header">
        <div className="header-user-info">
          <span>
            Hola, <b>{username}</b>
          </span>
          <small className="status-badge">{status}</small>
        </div>
        <button onClick={onLogout} className="logout-btn">
          Salir
        </button>
      </header>

      <div className="chat-body">
        {/* Área de mensajes con Scroll Virtual */}
        <div className="chat-main">
          <div
            ref={scrollContainerRef}
            onScroll={handleScroll}
            className="messages-area"
          >
            {messages.length === 0 ? (
              <div className="empty-chat">
                No hay mensajes aún. ¡Sé el primero en saludar!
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
                              <span className="message-time">{timeStr}</span>
                            </div>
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
                            <span className="message-time">{timeStr}</span>
                          </div>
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

          {/* Indicador de modo privado si hay un usuario seleccionado */}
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

          {/* Barra de entrada */}
          <div className="input-area">
            <input
              ref={fileInputRef}
              type="file"
              onChange={handleFileChange}
              style={{ display: "none" }}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={isUploading}
              className="attach-btn"
              title="Adjuntar imagen o archivo"
            >
              {isUploading ? "⏳" : "📎"}
            </button>
            <input
              type="text"
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
              onKeyDown={handleKeyDown}
              maxLength={MAX_MESSAGE_LENGTH}
              placeholder={
                privateTarget
                  ? `Mensaje privado para @${privateTarget}...`
                  : "Escribe un mensaje o usa @usuario para privado..."
              }
            />
            <small className="char-counter">
              {inputValue.length}/{MAX_MESSAGE_LENGTH}
            </small>
            <button
              onClick={sendMessage}
              disabled={!inputValue.trim()}
              className="send-btn"
            >
              Enviar
            </button>
          </div>
        </div>

        {/* Panel lateral de usuarios conectados desconectado del flujo del chat */}
        <aside className="users-sidebar">
          <div className="sidebar-header">
            👥 Conectados ({connectedUsers.length})
          </div>
          <ul className="users-list">
            {connectedUsers.map((u) => {
              const isMe = u === username;
              const isSelected = privateTarget === u;
              return (
                <li
                  key={u}
                  onClick={() => togglePrivateRecipient(u)}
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
            Haz clic en un usuario para hablar en privado
          </div>
        </aside>
      </div>
    </div>
  );
}

export default Chat;
