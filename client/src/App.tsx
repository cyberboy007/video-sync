import { useCallback, useEffect, useState } from 'react';
import { HomeView } from './components/HomeView';
import { RoomView } from './components/RoomView';
import { detectClientDevice } from './lib/syncEngine';

function parseRoomFromPath(pathname: string): string | null {
  const match = pathname.match(/^\/room\/([A-Za-z0-9]{4,10})\/?$/);
  return match ? match[1].toUpperCase() : null;
}

export default function App() {
  const [roomCode, setRoomCode] = useState<string | null>(() =>
    parseRoomFromPath(window.location.pathname)
  );
  const [flashMessage, setFlashMessage] = useState<string | null>(null);
  const [displayName, setDisplayName] = useState<string>(() => {
    const saved = localStorage.getItem('videosync:name');
    if (saved && saved.trim()) return saved;
    return detectClientDevice();
  });

  useEffect(() => {
    const onPopState = () => {
      setRoomCode(parseRoomFromPath(window.location.pathname));
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const handleDisplayNameChange = useCallback((name: string) => {
    setDisplayName(name);
    localStorage.setItem('videosync:name', name);
  }, []);

  const handleEnterRoom = useCallback((code: string) => {
    const clean = code.trim().toUpperCase();
    setFlashMessage(null);
    window.history.pushState({}, '', `/room/${clean}`);
    setRoomCode(clean);
  }, []);

  const handleLeaveRoom = useCallback((reason?: string) => {
    setFlashMessage(reason ?? null);
    window.history.pushState({}, '', '/');
    setRoomCode(null);
  }, []);

  if (roomCode) {
    return (
      <RoomView
        roomCode={roomCode}
        displayName={displayName.trim() || detectClientDevice()}
        onDisplayNameChange={handleDisplayNameChange}
        onLeave={handleLeaveRoom}
      />
    );
  }

  return (
    <HomeView
      displayName={displayName}
      onDisplayNameChange={handleDisplayNameChange}
      onEnterRoom={handleEnterRoom}
      flashMessage={flashMessage}
    />
  );
}
