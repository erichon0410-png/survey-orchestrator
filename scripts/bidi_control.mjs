import WebSocket from 'ws';

/** Decode typed BiDi RemoteValue trees into plain JavaScript values. */
export function decodeRemoteValue(remoteValue) {
  if (remoteValue === null || remoteValue === undefined) return remoteValue;
  if (typeof remoteValue !== 'object') return remoteValue;

  switch (remoteValue.type) {
    case 'string':
    case 'boolean':
      return remoteValue.value;
    case 'number':
      // BiDi serializes non-JSON numeric values as strings.
      return typeof remoteValue.value === 'string' ? Number(remoteValue.value) : remoteValue.value;
    case 'null':
      return null;
    case 'undefined':
      return undefined;
    case 'object': {
      const object = {};
      // W3C MappingRemoteValue is a list of [key, RemoteValue] pairs.
      // Also accept the record-shaped objects used by the plan fixtures.
      const entries = Array.isArray(remoteValue.value)
        ? remoteValue.value : Object.entries(remoteValue.value ?? {});
      for (const [key, value] of entries) {
        Object.defineProperty(object, decodeRemoteValue(key), {
          value: decodeRemoteValue(value), enumerable: true, writable: true, configurable: true,
        });
      }
      return object;
    }
    case 'array':
      return (remoteValue.value ?? []).map(decodeRemoteValue);
    case 'date':
      return new Date(remoteValue.value);
    case 'regexp':
      return new RegExp(remoteValue.value.pattern, remoteValue.value.flags);
    default:
      return remoteValue.value ?? remoteValue;
  }
}

function decodeScriptResult(result) {
  // The proven spike returns result: {type:'success', realm, result: RemoteValue}.
  if (result?.type === 'exception') {
    throw new Error(result.exceptionDetails?.text ?? 'BiDi script exception');
  }
  return decodeRemoteValue(result?.type === 'success' ? result.result : result);
}

/** Bound browser actions. Function-valued send is supported only for legacy callers/tests.
 * Native callers never emit CDP commands or expose the underlying WebSocket.
 */
export function browserActions(client, context) {
  const legacy = typeof client === 'function';
  const buttonName = button => ['left', 'middle', 'right'][button] || 'left';
  const pointer = (type, position) => legacy
    ? client('Input.dispatchMouseEvent', {
      type: type === 'pointerDown' ? 'mousePressed' : 'mouseReleased',
      x: position.x, y: position.y, button: buttonName(position.button),
      clickCount: position.clickCount || 1,
    })
    : client.bidi('input.performActions', {
      context, actions: [{ id: 'p', type: 'pointer', actions: [{ type, button: position.button }] }],
    });
  return {
    legacy,
    async evaluate(expression, awaitPromise = true, preserveLegacyEnvelope = false) {
      if (!legacy) return client.evaluate(expression, context, awaitPromise);
      const response = await client('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
      if (response?.exceptionDetails) {
        throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text || JSON.stringify(response.exceptionDetails));
      }
      return preserveLegacyEnvelope ? response : response?.result?.value;
    },
    activate: () => legacy ? client('Page.bringToFront') : client.bidi('browsingContext.activate', { context }),
    preload: fn => legacy
      ? client('Page.addScriptToEvaluateOnNewDocument', { source: `(${fn})()` })
      : client.bidi('script.addPreloadScript', { functionDeclaration: fn, contexts: [context] }),
    move: (x, y) => legacy ? client('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }) : client.pointerMove(x, y, context),
    press: position => pointer('pointerDown', position),
    release: position => pointer('pointerUp', position),
  };
}

export class BidiClient {
  constructor({ wsUrl, _transport, timeoutMs = 15_000 } = {}) {
    this.wsUrl = wsUrl;
    this._handshakeTimeoutMs = timeoutMs;
    this._transport = _transport ?? null;
    this._id = 1;
    this._pending = new Map();
    this._ws = null;
    this._connected = false;
    this._connecting = null;
    this._connection = null;
    if (this._transport) this._attachTransport(this._transport);
  }

  _attachTransport(ws) {
    this._ws = ws;
    ws.on('message', data => {
      let message;
      try { message = JSON.parse(data.toString()); } catch { return; }
      if (!message || typeof message !== 'object') return;
      const pending = this._pending.get(message.id);
      if (!pending) return;
      this._pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.type === 'error' || message.error) {
        pending.reject(new Error(JSON.stringify(message)));
      } else {
        pending.resolve(message);
      }
    });
    ws.on('open', () => {
      this._connected = true;
      this._settleConnection();
    });
    ws.on('close', (code, reason) => {
      this._disconnect(new Error(`WebSocket closed ${code ?? ''}: ${reason ?? ''}`));
    });
    ws.on('error', error => this._disconnect(error));
  }

  _settleConnection(error) {
    const connection = this._connection;
    this._connection = null;
    this._connecting = null;
    if (!connection) return;
    if (error) connection.reject(error);
    else connection.resolve(this);
  }

  _disconnect(error) {
    this._connected = false;
    this._settleConnection(error);
    for (const pending of this._pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this._pending.clear();
    const ws = this._ws;
    this._ws = null;
    if (ws) {
      try {
        if (typeof ws.terminate === 'function') ws.terminate();
        else if (typeof ws.close === 'function') ws.close();
      } catch {}
    }
  }

  disconnect(reason = 'Disconnected by caller') {
    this._disconnect(new Error(reason));
  }

  connect() {
    if (this._connected) return Promise.resolve(this);
    if (this._connecting) return this._connecting;
    const connected = new Promise((resolve, reject) => {
      this._connection = { resolve, reject };
    });
    this._connecting = connected;
    try {
      if (!this._ws) {
        this._attachTransport(new WebSocket(this.wsUrl, { handshakeTimeout: this._handshakeTimeoutMs }));
      }
      // A supplied send/on/close-only transport is already open. Real WebSockets
      // expose readyState, so their open event is awaited before sending.
      if (this._ws.readyState === WebSocket.OPEN ||
          (this._transport && this._ws.readyState === undefined)) {
        this._connected = true;
        this._settleConnection();
      } else if (this._ws.readyState >= WebSocket.CLOSING) {
        this._disconnect(new Error('WebSocket closed before connect'));
      }
    } catch (error) {
      this._disconnect(error);
    }
    return connected;
  }

  bidi(method, params = {}, timeoutMs = 20_000) {
    if (!this._connected) throw new Error('Not connected');
    const id = this._id++;
    return new Promise((resolve, reject) => {
      const fail = error => {
        const pending = this._pending.get(id);
        if (!pending) return;
        this._pending.delete(id);
        clearTimeout(pending.timer);
        pending.reject(error);
      };
      const timer = setTimeout(() => {
        const timeoutError = new Error(`BiDi timeout: ${method} (${timeoutMs}ms)`);
        // On command timeout, terminate the stalled socket so dead connections are not reused
        this._disconnect(timeoutError);
      }, timeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      try {
        // ws can report send failures either synchronously or via its callback.
        this._ws.send(JSON.stringify({ id, method, params }), error => {
          if (error) fail(error);
        });
      } catch (error) {
        fail(error);
      }
    });
  }

  async targets() {
    const response = await this.bidi('browsingContext.getTree', {});
    return response.result.contexts;
  }

  navigate(url, context) {
    return this.bidi('browsingContext.navigate', { url, context });
  }

  async evaluate(expression, context, awaitPromise = true) {
    const response = await this.bidi('script.evaluate', {
      expression, target: { context }, awaitPromise,
    });
    return decodeScriptResult(response.result);
  }

  async callFunction(fn, args, context, awaitPromise = true) {
    const response = await this.bidi('script.callFunction', {
      functionDeclaration: fn, arguments: args, target: { context }, awaitPromise,
    });
    return decodeScriptResult(response.result);
  }

  click(x, y, context) {
    return this.bidi('input.performActions', {
      context,
      actions: [{
        id: 'p', type: 'pointer',
        actions: [
          { type: 'pointerMove', x, y },
          { type: 'pointerDown', button: 0 },
          { type: 'pointerUp', button: 0 },
        ],
      }],
    });
  }

  pointerMove(x, y, context) {
    return this.bidi('input.performActions', {
      context,
      actions: [{ id: 'p', type: 'pointer', actions: [{ type: 'pointerMove', x, y }] }],
    });
  }

  type(text, context) {
    const keyActions = [];
    for (const character of [...text]) {
      keyActions.push({ type: 'keyDown', value: character });
      keyActions.push({ type: 'keyUp', value: character });
    }
    return this.bidi('input.performActions', {
      context, actions: [{ id: 'k', type: 'key', actions: keyActions }],
    });
  }

  async screenshot(context) {
    const response = await this.bidi('browsingContext.captureScreenshot', { context });
    return response.result.data;
  }

  async setCookie(cookie) {
    if (Array.isArray(cookie)) {
      const responses = [];
      for (const entry of cookie) responses.push(await this.setCookie(entry));
      return responses;
    }
    return this.bidi('storage.setCookie', {
      cookie: {
        ...cookie,
        value: typeof cookie.value === 'string'
          ? { type: 'string', value: cookie.value } : cookie.value,
      },
    });
  }

  async close() {
    this._disconnect(new Error('Client closed'));
    this._ws?.close();
  }
}
