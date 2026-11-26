import net from 'node:net';

/**
 * A minimal Modbus TCP server standing in for the inverter. Every holding/input register reads back as
 * its own address & 0xffff; writes are acknowledged. `behavior` simulates the failures seen in the field.
 */
export class FakeInverter {
    /** 'normal' | 'silent' (accepts requests, never answers) | 'partialThenDrop' (half a response, then close) */
    behavior = 'normal';
    requests = 0;
    port = 0;
    #server;
    #sockets = new Set();

    async start(port = this.port) {
        this.#server = net.createServer((socket) => this.#accept(socket));
        await new Promise((resolve) => this.#server.listen(port, '127.0.0.1', resolve));
        this.port = this.#server.address().port;
    }

    /** Power cut: closes the listener and every open connection. */
    async stop() {
        this.dropConnections();
        await new Promise((resolve) => this.#server.close(resolve));
    }

    dropConnections() {
        for (const socket of this.#sockets) socket.destroy();
        this.#sockets.clear();
    }

    get connections() {
        return this.#sockets.size;
    }

    #accept(socket) {
        this.#sockets.add(socket);
        socket.on('close', () => this.#sockets.delete(socket));
        socket.on('error', () => undefined);
        let buffer = Buffer.alloc(0);
        socket.on('data', (data) => {
            buffer = Buffer.concat([buffer, data]);
            while (buffer.length >= 7 && buffer.length >= 6 + buffer.readUInt16BE(4)) {
                const frame = buffer.subarray(0, 6 + buffer.readUInt16BE(4));
                buffer = buffer.subarray(frame.length);
                this.#handle(socket, frame);
            }
        });
    }

    #handle(socket, frame) {
        this.requests++;
        if (this.behavior === 'silent') return;
        const response = respond(frame);
        if (this.behavior === 'partialThenDrop') {
            socket.write(response.subarray(0, 5), () => socket.destroy());
            return;
        }
        socket.write(response);
    }
}

function respond(frame) {
    const id = frame.readUInt16BE(0);
    const unitId = frame.readUInt8(6);
    const fc = frame.readUInt8(7);
    const addr = frame.readUInt16BE(8);
    let pdu;
    if (fc === 3 || fc === 4) {
        const count = frame.readUInt16BE(10);
        pdu = Buffer.alloc(2 + count * 2);
        pdu.writeUInt8(fc, 0);
        pdu.writeUInt8(count * 2, 1);
        for (let i = 0; i < count; i++) pdu.writeUInt16BE((addr + i) & 0xffff, 2 + i * 2);
    } else if (fc === 6 || fc === 16) {
        pdu = Buffer.from(frame.subarray(7, 12));
    } else {
        pdu = Buffer.from([fc | 0x80, 0x01]);
    }
    const header = Buffer.alloc(7);
    header.writeUInt16BE(id, 0);
    header.writeUInt16BE(0, 2);
    header.writeUInt16BE(pdu.length + 1, 4);
    header.writeUInt8(unitId, 6);
    return Buffer.concat([header, pdu]);
}
