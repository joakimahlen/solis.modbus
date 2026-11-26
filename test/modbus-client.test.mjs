import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { ModbusClientManager } from '../lib/modbus-client.ts';
import { FakeInverter } from './fake-inverter.mjs';

const TIMINGS = { requestTimeoutMs: 200, reconnectMinMs: 50, reconnectMaxMs: 200, idleReconnectMs: 500 };
const logger = { log: () => undefined, error: () => undefined };

let inverter;
let lease;

beforeEach(async () => {
    inverter = new FakeInverter();
    await inverter.start();
});

afterEach(async () => {
    lease?.release();
    lease = undefined;
    await inverter.stop().catch(() => undefined);
});

function connect(unitId = 1) {
    lease = new ModbusClientManager(TIMINGS).acquire('127.0.0.1', inverter.port, unitId, logger);
    return lease;
}

/** Retries a read the way the 10 s poll loop does, until it succeeds or the deadline passes. */
async function readEventually(transport, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    let lastError;
    while (Date.now() < deadline) {
        try {
            return await transport.readHolding(43110, 2);
        } catch (err) {
            lastError = err;
            await sleep(25);
        }
    }
    throw new Error(`No successful read within ${timeoutMs} ms: ${lastError?.message ?? lastError}`);
}

test('connects and reads', async () => {
    const { transport } = connect();
    assert.deepEqual(await readEventually(transport), [43110, 43111]);
    assert.deepEqual(await transport.readInput(33000, 1), [33000]);
});

test('reconnects after the inverter drops the connection', async () => {
    const { transport } = connect();
    await readEventually(transport);
    inverter.dropConnections();
    assert.deepEqual(await readEventually(transport), [43110, 43111]);
});

test('reconnects after the inverter is off for a while (power outage)', async () => {
    const { transport } = connect();
    await readEventually(transport);
    const port = inverter.port;
    await inverter.stop();
    await sleep(500);
    await assert.rejects(transport.readHolding(43110, 2));
    await inverter.start(port);
    assert.deepEqual(await readEventually(transport), [43110, 43111]);
});

test('connects when the inverter comes up after the app', async () => {
    const port = inverter.port;
    await inverter.stop();
    const { transport } = connect();
    await sleep(300);
    await inverter.start(port);
    assert.deepEqual(await readEventually(transport), [43110, 43111]);
});

test('recovers after a response is cut off mid-frame', async () => {
    const { transport } = connect();
    await readEventually(transport);
    inverter.behavior = 'partialThenDrop';
    await assert.rejects(transport.readHolding(43110, 2));
    inverter.behavior = 'normal';
    assert.deepEqual(await readEventually(transport), [43110, 43111]);
});

test('reopens a connection that stays open but never answers', async () => {
    const { transport } = connect();
    await readEventually(transport);
    inverter.behavior = 'silent';
    const before = inverter.requests;
    await sleep(TIMINGS.idleReconnectMs);
    await assert.rejects(transport.readHolding(43110, 2));
    assert.ok(inverter.requests > before);
    inverter.behavior = 'normal';
    assert.deepEqual(await readEventually(transport), [43110, 43111]);
});

test('two units share one socket and both survive a reconnect', async () => {
    const manager = new ModbusClientManager(TIMINGS);
    const a = manager.acquire('127.0.0.1', inverter.port, 1, logger);
    const b = manager.acquire('127.0.0.1', inverter.port, 2, logger);
    try {
        await readEventually(a.transport);
        await readEventually(b.transport);
        assert.equal(inverter.connections, 1);
        inverter.dropConnections();
        await readEventually(a.transport);
        await readEventually(b.transport);
        assert.equal(inverter.connections, 1);
    } finally {
        a.release();
        b.release();
    }
});
