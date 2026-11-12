import { useState } from "react";
import Login from "./Login.jsx";
import Chat from "./Chat.jsx";

function App() {
  const [user, setUser] = useState(null);
  const [authError, setAuthError] = useState("");

  const handleLogin = (name) => {
    setAuthError("");
    setUser(name);
  };

  const handleLogout = () => {
    setAuthError("");
    setUser(null);
  };

  const handleAuthError = (errorMessage) => {
    setAuthError(errorMessage);
    setUser(null);
  };

  return (
    <div className="app">
      {!user ? (
        <Login onLogin={handleLogin} initialError={authError} />
      ) : (
        <Chat
          username={user}
          onLogout={handleLogout}
          onAuthError={handleAuthError}
        />
      )}
    </div>
  );
}

export default App;
