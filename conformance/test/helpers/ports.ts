// Ports for what the tests start and keep listening: serve, a Postgres cluster or standby, a
// MySQL or MongoDB server. A test picks a port, and the program starts on it later, sometimes
// much later: init runs in between, or serve stops and starts again on the same port. Nothing
// else may take the port in between.
//
// A port picked by listening on port 0 and closing at once is one of the system's ephemeral
// ports. The system hands those to anything that asks for any port: another test file's pick, a
// proxy or stand-in that listens on port 0, and the local end of every outgoing connection (to
// Postgres, to serve). Any of them could take the port before the program listened on it. CI
// failed that way ("Port 33999 on 127.0.0.1 is already in use").
//
// So a port comes from here instead. It is:
// - outside the system's ephemeral ports, so the system never hands it out by itself;
// - reserved for this process: the process holds a UDP socket with the same number on 127.0.0.1,
//   and another test process that tries the number finds it taken. TCP and UDP ports are
//   separate, so the reservation does not stop the program the port is for. The system closes
//   the socket when the process ends, however it ends;
// - free when picked: nothing listens on it on 127.0.0.1, or on ::1 (serve listens on both).
//
// A program outside the tests that listens on a fixed port in the range could still take a port
// between the pick and the start. Where the helpers start a program on a port they picked
// themselves, they pick again when the program says that port is in use, and only then.

import { execFileSync } from 'node:child_process';
import { createSocket, type Socket } from 'node:dgram';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { platform } from 'node:os';

/** The range freePort picks from. No test or server here uses a fixed port in it. */
export const FIRST_PORT = 21000;
export const LAST_PORT = 26999;

/** The ports this process holds, each with the UDP socket that reserves it. */
const held = new Map<number, Socket>();

/** The system's ephemeral ports, which it hands out by itself; the usual ones if it does not say. */
function ephemeralPorts(): [number, number] {
  try {
    const text =
      platform() === 'linux'
        ? readFileSync('/proc/sys/net/ipv4/ip_local_port_range', 'utf8')
        : platform() === 'darwin'
          ? execFileSync('sysctl', ['-n', 'net.inet.ip.portrange.first', 'net.inet.ip.portrange.last'], { encoding: 'utf8' })
          : '';
    const [first, last] = text.trim().split(/\s+/).map(Number);
    if (first && last) return [first, last];
  } catch {
    // The usual ones below.
  }
  return platform() === 'linux' ? [32768, 60999] : [49152, 65535];
}

const EPHEMERAL = ephemeralPorts();
/** Whether `port` is one the system hands out by itself. On a system whose ephemeral ports cover the whole range, none is skipped: the reservation still keeps test files apart. */
const ephemeral = (port: number): boolean =>
  !(EPHEMERAL[0] <= FIRST_PORT && EPHEMERAL[1] >= LAST_PORT) && port >= EPHEMERAL[0] && port <= EPHEMERAL[1];

/** A UDP socket on `port` on 127.0.0.1, or null when another socket has it. */
function reserve(port: number): Promise<Socket | null> {
  return new Promise((resolveReserve) => {
    const socket = createSocket({ type: 'udp4', reuseAddr: false });
    socket.once('error', () => {
      try {
        socket.close();
      } catch {
        // Not open.
      }
      resolveReserve(null);
    });
    socket.bind({ port, address: '127.0.0.1', exclusive: true }, () => {
      socket.removeAllListeners('error');
      socket.on('error', () => {});
      // The reservation must not keep the process alive.
      socket.unref();
      resolveReserve(socket);
    });
  });
}

/** Whether a TCP listener can take `port` on `host` now. A machine without the address (no IPv6) counts as yes when `optional`. */
function listenable(port: number, host: string, optional: boolean): Promise<boolean> {
  return new Promise((resolveListenable) => {
    const probe = createServer();
    probe.once('error', (error: NodeJS.ErrnoException) => resolveListenable(optional && (error.code === 'EADDRNOTAVAIL' || error.code === 'EAFNOSUPPORT')));
    probe.listen({ port, host, exclusive: true }, () => probe.close(() => resolveListenable(true)));
  });
}

/**
 * A port from `first` to `last`, tried from a random start, that no other test process holds
 * and nothing listens on now. This process holds it until it ends or calls releasePort. The range
 * is the caller's: a fixed range inside the ephemeral ports (MySQL's, on Linux) keeps test files
 * apart, but not the local ends of connections.
 */
export async function reservedPort(first: number, last: number, skip: (port: number) => boolean = () => false): Promise<number> {
  const span = last - first + 1;
  const start = Math.floor(Math.random() * span);
  for (let i = 0; i < span; i++) {
    const port = first + ((start + i) % span);
    if (held.has(port) || skip(port)) continue;
    const socket = await reserve(port);
    if (!socket) continue;
    if ((await listenable(port, '127.0.0.1', false)) && (await listenable(port, '::1', true))) {
      held.set(port, socket);
      return port;
    }
    socket.close();
  }
  throw new Error(`No port from ${first} to ${last} is free and not held by another test process.`);
}

/** Gives a port back, for a fixed range shared by few ports (a MySQL or MongoDB server's, once stopped). */
export function releasePort(port: number): void {
  held.get(port)?.close();
  held.delete(port);
}

/**
 * A port for serve, a Postgres cluster or a test's own server: free now, never handed out by the
 * system by itself, and held for this process until it ends, so a restart on it finds it free.
 */
export function freePort(): Promise<number> {
  return reservedPort(FIRST_PORT, LAST_PORT, ephemeral);
}
