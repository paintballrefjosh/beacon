import {
  ARTNET_PORT,
  ARTNET_POLL_REPLY_LENGTH,
  FakeUdpNetwork,
  decodeArtNetPacket,
  encodeArtPollReply,
  joinPortAddress,
  splitPortAddress,
} from '@beacon/protocols';
import type { ArtAddressPacket, ArtnetRdmSocket } from '@beacon/protocols';

/** What a fake Art-Net node looks like on the wire. */
export interface FakeArtnetNodeSpec {
  address: string;
  mac: string;
  shortName: string;
  longName?: string;
  /** ESTA manufacturer code (two ASCII initials, e.g. 0x454e for ENTTEC). */
  estaManufacturer?: number;
  /** `network`: ArtAddress changes the ports. `panel`: the node ignores ArtAddress. */
  remoteConfig: 'network' | 'panel';
  /** The Port-Address of each output port. Up to four go in one bind index; more add binds. */
  outputs: number[];
  /** Input ports (the node sends onto the network), appended after the outputs. */
  inputs?: number[];
  /** The node says it can be programmed over the network but ignores ArtAddress (some do). */
  ignoresAddress?: boolean;
  /** Start answering ArtPoll offline (see {@link FakeArtnetNode.online}). Default online. */
  offline?: boolean;
}

/**
 * An Art-Net node in memory: answers ArtPoll with one ArtPollReply per bind index and obeys
 * ArtAddress when it is set up to. For tests and the e2e server; never touches the network.
 */
export class FakeArtnetNode {
  /** A node that is switched off answers nothing. */
  online: boolean;
  /** Every ArtAddress the node received, newest last. */
  readonly addressed: ArtAddressPacket[] = [];
  readonly spec: FakeArtnetNodeSpec;
  readonly #outputs: number[];
  readonly #inputs: number[];
  readonly #socket: ArtnetRdmSocket;

  constructor(network: FakeUdpNetwork, spec: FakeArtnetNodeSpec) {
    this.spec = spec;
    this.online = !spec.offline;
    this.#outputs = [...spec.outputs];
    this.#inputs = [...(spec.inputs ?? [])];
    this.#socket = network.createSocket(spec.address);
  }

  async start(): Promise<void> {
    this.#socket.onMessage((data) => this.#onMessage(data));
    await this.#socket.bind(ARTNET_PORT);
  }

  async stop(): Promise<void> {
    await this.#socket.close();
  }

  /** The Port-Address of output port `index` (0-based). */
  outputAddress(index: number): number | undefined {
    return this.#outputs[index];
  }

  /** Change a port the way the front panel would. */
  setOutputAddress(index: number, portAddress: number): void {
    this.#outputs[index] = portAddress;
  }

  #onMessage(data: Buffer): void {
    if (!this.online) return;
    const packet = decodeArtNetPacket(data);
    if (packet?.type === 'poll') this.#reply();
    else if (packet?.type === 'address') this.#address(packet);
  }

  #address(packet: ArtAddressPacket): void {
    this.addressed.push(packet);
    // Set on the device (or a node that ignores it): ArtAddress changes nothing.
    if (this.spec.remoteConfig !== 'network' || this.spec.ignoresAddress) return;
    const bind = Math.max(1, packet.bindIndex);
    const first = (bind - 1) * 4;
    packet.swOut.forEach((byte, slot) => {
      const index = first + slot;
      const current = this.#outputs[index];
      if (current === undefined) return;
      const parts = splitPortAddress(current);
      let { net, subNet, universe } = parts;
      if (packet.netSwitch & 0x80) net = packet.netSwitch & 0x7f;
      if (packet.subSwitch & 0x80) subNet = packet.subSwitch & 0x0f;
      if (byte & 0x80) universe = byte & 0x0f;
      this.#outputs[index] = joinPortAddress({ net, subNet, universe });
    });
    this.#reply();
  }

  #reply(): void {
    const ports = [
      ...this.#outputs.map((portAddress) => ({ direction: 'output' as const, portAddress })),
      ...this.#inputs.map((portAddress) => ({ direction: 'input' as const, portAddress })),
    ];
    const binds = Math.max(1, Math.ceil(ports.length / 4));
    for (let bind = 1; bind <= binds; bind++) {
      const buf = Buffer.alloc(ARTNET_POLL_REPLY_LENGTH);
      encodeArtPollReply(buf, {
        ip: this.spec.address,
        shortName: this.spec.shortName,
        longName: this.spec.longName ?? this.spec.shortName,
        mac: this.spec.mac,
        estaManufacturer: this.spec.estaManufacturer ?? 0,
        bindIndex: bind,
        // Status1 bits 5-4: 10 = Port-Addresses programmed by network or web browser, 01 = by
        // front panel controls.
        status1: this.spec.remoteConfig === 'network' ? 0x20 : 0x10,
        ports: ports.slice((bind - 1) * 4, bind * 4),
      });
      void this.#socket.send(buf, ARTNET_PORT, '255.255.255.255');
    }
  }
}

/**
 * A fake Art-Net network: nodes that answer ArtPoll and ArtAddress, and a socket factory for the
 * server (`hardware.artnetSocket`) so Beacon talks to them instead of the real network.
 */
export class FakeArtnetNetwork {
  readonly network = new FakeUdpNetwork();
  readonly nodes: FakeArtnetNode[] = [];
  readonly controllerAddress: string;

  constructor(controllerAddress = '10.0.0.2') {
    this.controllerAddress = controllerAddress;
  }

  /** Add a node and bring it on the network. */
  async addNode(spec: FakeArtnetNodeSpec): Promise<FakeArtnetNode> {
    const node = new FakeArtnetNode(this.network, spec);
    await node.start();
    this.nodes.push(node);
    return node;
  }

  /** For `ServerOptions.hardware.artnetSocket`. */
  createSocket = (): ArtnetRdmSocket => this.network.createSocket(this.controllerAddress);

  async stop(): Promise<void> {
    await Promise.all(this.nodes.splice(0).map((node) => node.stop()));
  }
}
