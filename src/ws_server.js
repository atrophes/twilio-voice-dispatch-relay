import crypto from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const MAX_MESSAGE_BYTES = 1024 * 1024;
const MAX_RX_BUFFER_BYTES = MAX_MESSAGE_BYTES + 4096;

/**
 * Encodes an RFC 6455 unmasked server WebSocket frame.
 */
export function encodeWsFrame(opcode, payloadBuffer = Buffer.alloc(0)) {
  const len = payloadBuffer.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuffer]);
}

/**
 * Minimal RFC 6455 WebSocket connection wrapper over a Node net.Socket.
 */
export class MinimalWsSocket {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    this.fragments = [];
    this.fragmentBytes = 0;
    this.fragmentOpcode = null;
    this.handlers = { message: [], close: [], error: [] };

    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('error', (err) => this.#emit('error', err));
    socket.on('close', () => {
      if (!this.closed) {
        this.closed = true;
        this.#emit('close', 1000, '');
      }
    });
  }

  on(event, fn) {
    if (this.handlers[event]) {
      this.handlers[event].push(fn);
    }
    return this;
  }

  sendText(text) {
    if (this.closed || this.socket.destroyed) return false;
    const payload = Buffer.from(String(text), 'utf8');
    this.socket.write(encodeWsFrame(0x1, payload));
    return true;
  }

  sendJson(obj) {
    return this.sendText(JSON.stringify(obj));
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentBytes = 0;
    this.fragmentOpcode = null;
    if (!this.socket.destroyed) {
      const reasonBuf = Buffer.from(String(reason || ''), 'utf8').subarray(0, 123);
      const payload = Buffer.alloc(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      this.socket.end(encodeWsFrame(0x8, payload));
    }
    this.#emit('close', code, reason);
  }

  #emit(event, ...args) {
    for (const fn of this.handlers[event] || []) {
      try {
        fn(...args);
      } catch (err) {
        if (event !== 'error') {
          this.#emit('error', err);
        }
      }
    }
  }

  #onData(chunk) {
    if (this.closed) return;
    if (this.buffer.length + chunk.length > MAX_RX_BUFFER_BYTES) {
      this.close(1009, 'frame buffer exceeds 1 MiB limit');
      return;
    }
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (!this.closed && this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (rsv !== 0) {
        this.close(1002, 'non-zero RSV bits without extension');
        return;
      }
      if (!masked) {
        this.close(1002, 'unmasked client frame');
        return;
      }

      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_MESSAGE_BYTES)) {
          this.close(1009, 'frame exceeds 1 MiB limit');
          return;
        }
        len = Number(bigLen);
        offset = 10;
      }

      if (len > MAX_MESSAGE_BYTES) {
        this.close(1009, 'frame exceeds 1 MiB limit');
        return;
      }

      if (opcode >= 0x8 && (!fin || len > 125)) {
        this.close(1002, 'invalid control frame');
        return;
      }

      if (![0x0, 0x1, 0x2, 0x8, 0x9, 0xA].includes(opcode)) {
        this.close(1002, 'unsupported opcode');
        return;
      }
      if (opcode === 0x2) {
        this.close(1003, 'binary frames are not supported');
        return;
      }

      if (opcode < 0x8) {
        if (opcode === 0x0 && this.fragmentOpcode === null) {
          this.close(1002, 'unexpected continuation frame');
          return;
        }
        if (opcode !== 0x0 && this.fragmentOpcode !== null) {
          this.close(1002, 'interleaved data frame during fragmentation');
          return;
        }
        const projectedBytes = opcode === 0x0 ? this.fragmentBytes + len : len;
        if (projectedBytes > MAX_MESSAGE_BYTES) {
          this.close(1009, 'message exceeds 1 MiB limit');
          return;
        }
      }

      const maskLen = masked ? 4 : 0;
      if (this.buffer.length < offset + maskLen + len) return;

      let maskKey = null;
      if (masked) {
        maskKey = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }

      const rawPayload = Buffer.from(this.buffer.subarray(offset, offset + len));
      this.buffer = this.buffer.subarray(offset + len);

      if (masked && maskKey) {
        for (let i = 0; i < rawPayload.length; i++) {
          rawPayload[i] ^= maskKey[i & 3];
        }
      }

      if (opcode === 0x8) {
        // Close frame (RFC 6455 §5.5.1 / §7.4.1: body must be 0 or >= 2 bytes with valid code)
        if (rawPayload.length === 1) {
          this.close(1002, 'invalid close payload');
          return;
        }
        const code = rawPayload.length >= 2 ? rawPayload.readUInt16BE(0) : 1000;
        if (
          rawPayload.length >= 2 &&
          (code < 1000 || code === 1004 || code === 1005 || code === 1006 || code === 1015 || code >= 5000)
        ) {
          this.close(1002, 'invalid close code');
          return;
        }
        const reason = rawPayload.length > 2 ? rawPayload.subarray(2).toString('utf8') : '';
        this.close(code, reason);
        return;
      }
      if (opcode === 0x9) {
        // Ping -> Pong
        if (!this.socket.destroyed) {
          this.socket.write(encodeWsFrame(0xA, rawPayload));
        }
        continue;
      }
      if (opcode === 0xA) {
        // Pong
        continue;
      }

      if (opcode !== 0x0) {
        this.fragmentOpcode = opcode;
        this.fragments = [rawPayload];
        this.fragmentBytes = rawPayload.length;
      } else {
        this.fragments.push(rawPayload);
        this.fragmentBytes += rawPayload.length;
      }

      if (this.fragmentBytes > MAX_MESSAGE_BYTES) {
        this.close(1009, 'message exceeds 1 MiB limit');
        return;
      }

      if (fin) {
        const full = Buffer.concat(this.fragments);
        const finalOpcode = this.fragmentOpcode;
        this.fragments = [];
        this.fragmentBytes = 0;
        this.fragmentOpcode = null;
        if (finalOpcode === 0x1) {
          this.#emit('message', full.toString('utf8'));
        } else if (finalOpcode === 0x2) {
          this.close(1003, 'binary frames are not supported');
          return;
        }
      }
    }
  }
}

/**
 * Completes an RFC 6455 HTTP/1.1 Upgrade handshake and returns a MinimalWsSocket.
 */
export function acceptWebSocketUpgrade(req, socket) {
  const upgradeHeader = String(req.headers.upgrade || '').toLowerCase();
  const key = typeof req.headers['sec-websocket-key'] === 'string'
    ? req.headers['sec-websocket-key'].trim()
    : '';
  const version = req.headers['sec-websocket-version'];
  if (version !== undefined && String(version).trim() !== '13') {
    socket.write('HTTP/1.1 426 Upgrade Required\r\nSec-WebSocket-Version: 13\r\n\r\n');
    socket.destroy();
    return null;
  }
  if (upgradeHeader !== 'websocket' || !key) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return null;
  }
  const accept = crypto
    .createHash('sha1')
    .update(`${key}${WS_GUID}`, 'utf8')
    .digest('base64');

  const responseHeaders = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '',
    '',
  ].join('\r\n');

  socket.write(responseHeaders);
  return new MinimalWsSocket(socket);
}
