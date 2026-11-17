import type { Socket } from 'node:dgram';

/** Bind a UDP socket, resolving once listening. */
export function bindSocket(socket: Socket, port: number, address?: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    socket.once('error', onError);
    socket.bind(port, address, () => {
      socket.off('error', onError);
      resolve();
    });
  });
}

/** Send one datagram, resolving when the OS has accepted it. */
export function sendDatagram(
  socket: Socket,
  data: Uint8Array,
  port: number,
  address: string,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    socket.send(data, port, address, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

/** Close a UDP socket; resolves immediately if it is already closed. */
export function closeSocket(socket: Socket): Promise<void> {
  return new Promise<void>((resolve) => {
    try {
      socket.close(() => resolve());
    } catch {
      resolve(); // ERR_SOCKET_DGRAM_NOT_RUNNING: already closed.
    }
  });
}

/**
 * `dgram.send` resolves its destination asynchronously (one tick, even for IP literals) and reads
 * the Buffer only then. Awaiting this lets datagrams queued by earlier `send` calls leave before
 * their Buffers are modified or their socket is closed.
 */
export function flushPendingSends(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}
