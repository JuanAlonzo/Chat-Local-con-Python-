import { useState } from "react";
import QrModal from "./QrModal.jsx";

const USERNAME_REGEX = /^[a-zA-Z0-9_-]{3,15}$/;

function Login({ onLogin, initialError = "" }) {
  const [username, setUsername] = useState("");
  const [localError, setLocalError] = useState("");
  const [showQrModal, setShowQrModal] = useState(false);

  const displayError = localError || initialError;

  const handleSubmit = (e) => {
    e.preventDefault();
    const trimmed = username.trim();

    if (!trimmed) {
      setLocalError("Por favor ingresa un nombre de usuario.");
      return;
    }

    if (!USERNAME_REGEX.test(trimmed)) {
      setLocalError(
        "El usuario debe tener entre 3 y 15 caracteres y solo contener letras, números, '-' o '_'."
      );
      return;
    }

    setLocalError("");
    onLogin(trimmed);
  };

  return (
    <div className="login-container">
      <h2>Chat Local</h2>
      <p className="login-subtitle">
        Ingresa un alias para conectarte a la sala en tiempo real
      </p>

      {displayError && (
        <div className="login-error" role="alert">
          ⚠️ {displayError}
        </div>
      )}

      <form onSubmit={handleSubmit} className="login-form">
        <input
          type="text"
          placeholder="Ej: usuario_01"
          value={username}
          onChange={(e) => {
            setUsername(e.target.value);
            if (localError) setLocalError("");
          }}
          maxLength={15}
          autoFocus
        />
        <button type="submit">Entrar al Chat</button>
      </form>
      <small className="login-hint">
        Permitido: 3-15 caracteres (letras, números, guion y guion bajo).
      </small>

      <div className="login-qr-section">
        <button
          type="button"
          onClick={() => setShowQrModal(true)}
          className="qr-action-btn"
        >
          📱 Conectar celular con Código QR
        </button>
      </div>

      <QrModal isOpen={showQrModal} onClose={() => setShowQrModal(false)} />
    </div>
  );
}

export default Login;
