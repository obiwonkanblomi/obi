import { io, Socket } from 'socket.io-client';
import { Platform } from 'react-native';
import { API_URL } from '@/config';
import { getInviteKey } from '@/services/invite-key';

let socket: Socket | null = null;

export function connectSocket(token: string): Socket {
  // Reusing an already-open socket (e.g. one a guest opened before signing up)?
  // Re-authenticate it as this user so it isn't left as an anonymous guest socket.
  if (socket?.connected) { socket.emit('authenticate', token); return socket; }

  socket = io(API_URL, {
    // Use polling first on web — more compatible with mobile browsers
    transports: Platform.OS === 'web'
      ? ['polling']
      : ['websocket', 'polling'],
    reconnection: true,
    reconnectionAttempts: 5,
    reconnectionDelay: 2000,
    // The blanket socket invite gate was removed (invite is signup-only now),
    // so this payload is ignored server-side — harmless to keep. Real socket
    // actions authenticate via the 'authenticate' event with the JWT below.
    auth: (cb) => cb({ inviteKey: getInviteKey() || '' }),
  });

  socket.on('connect', () => {
    console.log('✓ Socket connected');
    socket?.emit('authenticate', token);
  });

  socket.on('disconnect', () => {
    console.log('Socket disconnected');
  });

  socket.on('connect_error', (err) => {
    console.log('Socket connection issue, retrying...');
  });

  return socket;
}

// Connect the socket for a GUEST (shared-stream viewer, no account). Same
// invite-gated handshake — the guest already seeded the site key at guest-pass —
// but NO user `authenticate`; guests prove access per-room with their guest
// token on live:join.
export function connectGuestSocket(): Socket {
  if (socket?.connected) return socket;
  socket = io(API_URL, {
    transports: Platform.OS === 'web' ? ['polling'] : ['websocket', 'polling'],
    reconnection: true, reconnectionAttempts: 5, reconnectionDelay: 2000,
    auth: (cb) => cb({ inviteKey: getInviteKey() || '' }),
  });
  socket.on('connect', () => console.log('✓ Guest socket connected'));
  return socket;
}

export function disconnectSocket() {
  socket?.disconnect();
  socket = null;
}

export function getSocket(): Socket | null {
  return socket;
}
