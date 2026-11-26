import type { Logger, ModbusTransport } from '@digistrada/modbus-core';
import * as Modbus from 'jsmodbus';
import net from 'net';

export interface ModbusTimings {
    requestTimeoutMs: number;
    reconnectMinMs: number;
    reconnectMaxMs: number;
    /** No successful response for this long while connected → the socket is assumed dead and reopened. */
    idleReconnectMs: number;
}

const TIMINGS: ModbusTimings = {
    requestTimeoutMs: 5000,
    reconnectMinMs: 5000,
    reconnectMaxMs: 60_000,
    idleReconnectMs: 120_000,
};

type TcpClient = InstanceType<typeof Modbus.client.TCP>;

const SOCKET_EVENTS = ['connect', 'close', 'data'] as const;

interface UnitClient {
    client: TcpClient;
    refCount: number;
    /** Listeners the jsmodbus client added to the current socket, removed when the unit is released. */
    listeners: Array<[string, (...args: unknown[]) => void]>;
}

/** A device's view of a shared connection: a transport bound to its unit id. */
export interface ModbusLease {
    readonly transport: ModbusTransport;
    readonly online: boolean;
    release(): void;
}

interface Link {
    key: string;
    host: string;
    port: number;
    socket: net.Socket;
    clients: Map<number, UnitClient>;
    refCount: number;
    online: boolean;
    queue: Promise<unknown>;
    lastSuccessAt: number;
    backoffMs: number;
    reopening: boolean;
    reconnectTimer?: ReturnType<typeof setTimeout>;
    closed: boolean;
    logger: Logger;
}

/** One TCP socket per host:port, shared by every device on it; requests are serialized per socket. */
export class ModbusClientManager {
    private readonly links = new Map<string, Link>();
    private readonly timings: ModbusTimings;

    constructor(timings: Partial<ModbusTimings> = {}) {
        this.timings = { ...TIMINGS, ...timings };
    }

    acquire(host: string, port: number, unitId: number, logger: Logger): ModbusLease {
        const link = this.link(host, port, logger);
        link.refCount++;
        let unit = link.clients.get(unitId);
        if (!unit) {
            unit = { refCount: 0, ...this.createClient(link, unitId) };
            link.clients.set(unitId, unit);
        }
        unit.refCount++;
        const unitClient = unit;
        // The client is looked up per request: it is replaced on every reconnect.
        const request = <T>(run: (tcp: TcpClient) => Promise<T>) => this.request(link, () => run(unitClient.client));
        let released = false;
        return {
            transport: {
                readHolding: (addr, len) => request((tcp) => tcp.readHoldingRegisters(addr, len)).then((r) => [...r.response.body.values]),
                readInput: (addr, len) => request((tcp) => tcp.readInputRegisters(addr, len)).then((r) => [...r.response.body.values]),
                writeSingle: (addr, value) => request((tcp) => tcp.writeSingleRegister(addr, value)).then(() => undefined),
                writeMultiple: (addr, values) => request((tcp) => tcp.writeMultipleRegisters(addr, values)).then(() => undefined),
            },
            get online() {
                return link.online;
            },
            release: () => {
                if (released) return;
                released = true;
                unitClient.refCount--;
                if (unitClient.refCount <= 0) {
                    unitClient.listeners.forEach(([event, listener]) => link.socket.off(event, listener));
                    link.clients.delete(unitId);
                }
                link.refCount--;
                if (link.refCount <= 0) this.close(link);
            },
        };
    }

    /** A jsmodbus client on the link's current socket, plus the listeners it added there. */
    private createClient(link: Link, unitId: number): Pick<UnitClient, 'client' | 'listeners'> {
        const before = new Map(SOCKET_EVENTS.map((event) => [event, link.socket.listeners(event)]));
        const client = new Modbus.client.TCP(link.socket, unitId, this.timings.requestTimeoutMs);
        const listeners = SOCKET_EVENTS.flatMap((event) => link.socket.listeners(event)
            .filter((listener) => !before.get(event)!.includes(listener))
            .map((listener) => [event, listener as (...args: unknown[]) => void] as [string, (...args: unknown[]) => void]));
        // A jsmodbus client goes online only on a connect event; replay it when joining a live socket.
        if (link.online) listeners.filter(([event]) => event === 'connect').forEach(([, listener]) => listener());
        return { client, listeners };
    }

    private link(host: string, port: number, logger: Logger): Link {
        const key = `${host}:${port}`;
        const existing = this.links.get(key);
        if (existing) return existing;

        const link: Link = {
            key, host, port, logger,
            socket: new net.Socket(),
            clients: new Map(),
            refCount: 0,
            online: false,
            queue: Promise.resolve(),
            lastSuccessAt: Date.now(),
            backoffMs: this.timings.reconnectMinMs,
            reopening: false,
            closed: false,
        };
        this.links.set(key, link);
        this.connect(link);
        return link;
    }

    /**
     * Opens a new socket with new jsmodbus clients on it. Nothing is reused across connections: jsmodbus
     * never clears its receive buffer, so a frame cut off by a dropped connection (e.g. a power outage)
     * would sit in front of every later response and make all requests time out until the app restarts.
     */
    private connect(link: Link): void {
        link.reconnectTimer = undefined;
        if (link.closed) return;
        const { key, logger } = link;
        const socket = new net.Socket();
        link.socket.removeAllListeners();
        link.socket.destroy();
        link.socket = socket;
        socket.setKeepAlive(true);
        socket.on('connect', () => {
            logger.log(`=== Shared connection [${key}] connected`);
            link.online = true;
            link.lastSuccessAt = Date.now();
            link.backoffMs = this.timings.reconnectMinMs;
        });
        socket.on('error', (err) => logger.log(`=== Shared connection [${key}] error: ${err.message}`));
        socket.on('close', () => {
            if (socket !== link.socket) return;
            link.online = false;
            if (link.closed) return;
            const delayMs = link.reopening ? 0 : link.backoffMs;
            link.reopening = false;
            logger.log(`=== Shared connection [${key}] closed. Reconnecting in ${delayMs / 1000}s...`);
            link.reconnectTimer = setTimeout(() => this.connect(link), delayMs);
            if (delayMs > 0) link.backoffMs = Math.min(link.backoffMs * 2, this.timings.reconnectMaxMs);
        });
        for (const [unitId, unit] of link.clients) Object.assign(unit, this.createClient(link, unitId));
        socket.connect({ host: link.host, port: link.port });
    }

    private reopen(link: Link): void {
        // Already closed: a reconnect is scheduled, and a stale flag would skip the next close's backoff.
        if (!link.online) return;
        link.reopening = true;
        link.socket.destroy();
    }

    private request<T>(link: Link, run: () => Promise<T>): Promise<T> {
        const result = link.queue.then(async () => {
            if (!link.online) {
                throw new Error(`No Modbus connection to ${link.key}`);
            }
            try {
                const value = await run();
                link.lastSuccessAt = Date.now();
                return value;
            } catch (err) {
                if (Date.now() - link.lastSuccessAt > this.timings.idleReconnectMs) {
                    link.logger.log(`== No successful read for ${this.timings.idleReconnectMs / 1000} s, reconnecting [${link.key}]`);
                    link.lastSuccessAt = Date.now();
                    this.reopen(link);
                }
                throw err;
            }
        });
        link.queue = result.catch(() => undefined);
        return result;
    }

    private close(link: Link): void {
        link.closed = true;
        link.online = false;
        clearTimeout(link.reconnectTimer);
        link.socket.destroy();
        this.links.delete(link.key);
    }
}

/** Shared by every device in the app. */
export const modbusClients = new ModbusClientManager();
