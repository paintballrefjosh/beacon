import { createSocket } from 'node:dgram';
import {
  ARTNET_PORT,
  ARTNET_POLL_PACKET_LENGTH,
  decodeArtNetPacket,
  encodeArtPoll,
  type ArtPollReplyPacket,
} from './artnet-packet.js';
import { broadcastForInterface } from './network.js';
import { bindSocket, closeSocket, sendDatagram } from './udp.js';

export interface DiscoverArtNetOptions {
  /** How long to collect replies, in milliseconds. */
  timeoutMs: number;
  /** Local NIC address to poll from. */
  interfaceAddress?: string;
  /** Poll destination. Default: the broadcast address of `interfaceAddress` (or 255.255.255.255). */
  targetAddress?: string;
  /** Destination port. Default 6454. */
  port?: number;
  /**
   * Local port to listen on for replies. Default 6454: Art-Net nodes send ArtPollReply to port
   * 6454. Use 0 for an ephemeral port (tests, or when another Art-Net app owns 6454).
   */
  localPort?: number;
}

export interface ArtNetNode extends ArtPollReplyPacket {
  /** Address the reply came from. */
  sourceAddress: string;
}

/**
 * Broadcast an ArtPoll and collect ArtPollReply packets for `timeoutMs`. Multi-port nodes that use
 * binding send one reply per bind index; each is its own entry, identified by `ip` + `bindIndex`.
 * A repeated reply from the same node replaces the earlier one.
 */
export async function discoverArtNetNodes(options: DiscoverArtNetOptions): Promise<ArtNetNode[]> {
  const socket = createSocket({ type: 'udp4', reuseAddr: true });
  const nodes = new Map<string, ArtNetNode>();
  const status: { failure: Error | null } = { failure: null };
  socket.on('error', (error) => {
    status.failure = error;
  });
  socket.on('message', (msg, rinfo) => {
    const packet = decodeArtNetPacket(msg);
    if (packet?.type !== 'pollReply') return;
    const ip = packet.ip === '0.0.0.0' ? rinfo.address : packet.ip;
    nodes.set(`${ip}#${packet.bindIndex}`, { ...packet, ip, sourceAddress: rinfo.address });
  });

  try {
    await bindSocket(socket, options.localPort ?? ARTNET_PORT, options.interfaceAddress);
    socket.setBroadcast(true);
    const poll = Buffer.alloc(ARTNET_POLL_PACKET_LENGTH);
    encodeArtPoll(poll);
    await sendDatagram(
      socket,
      poll,
      options.port ?? ARTNET_PORT,
      options.targetAddress ?? broadcastForInterface(options.interfaceAddress),
    );
    await new Promise<void>((resolve) => setTimeout(resolve, options.timeoutMs));
  } finally {
    await closeSocket(socket);
  }
  if (status.failure && nodes.size === 0) throw status.failure;
  return [...nodes.values()];
}
