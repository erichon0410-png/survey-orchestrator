import { EventEmitter } from "node:events";
import { BidiClient } from "../scripts/bidi_control.mjs";

export function remoteValue(value) {
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) return { type: "array", value: value.map(remoteValue) };
  if (typeof value === "object") return { type: "object", value: Object.entries(value).map(([k, v]) => [k, remoteValue(v)]) };
  return { type: typeof value, value };
}

function validateRequest({ method, params }) {
  if (method === "browsingContext.getTree") return null;
  if (method === "script.evaluate" || method === "script.callFunction") {
    const script = method === "script.evaluate" ? params.expression : params.functionDeclaration;
    return typeof script === "string" && params.target?.context != null && typeof params.awaitPromise === "boolean" &&
      (method !== "script.callFunction" || Array.isArray(params.arguments)) ? null : "invalid argument";
  }
  if (["browsingContext.navigate", "browsingContext.close", "browsingContext.activate", "browsingContext.captureScreenshot"].includes(method)) {
    return params.context != null && (method !== "browsingContext.navigate" || typeof params.url === "string") ? null : "invalid argument";
  }
  if (method === "input.performActions") {
    const validAction = (source, action) => {
      if (source.type === "key") return ["keyDown", "keyUp"].includes(action.type) && typeof action.value === "string";
      if (action.type === "pointerMove") return Number.isFinite(action.x) && Number.isFinite(action.y);
      return ["pointerDown", "pointerUp"].includes(action.type) && Number.isInteger(action.button);
    };
    return params.context != null && Array.isArray(params.actions) && params.actions.every(s =>
      typeof s.id === "string" && ["pointer", "key"].includes(s.type) && Array.isArray(s.actions) && s.actions.every(a => validAction(s, a))) ? null : "invalid argument";
  }
  return "unknown command";
}

// Exercise the real BidiClient encoder/decoder without touching the live fleet.
export async function fakeBidi({ targets = [], evaluate = () => "Title", fail = () => null } = {}) {
  const requests = [];
  const transport = new EventEmitter();
  let closed = 0;
  transport.close = () => { closed++; transport.emit("close", 1000, "fixture closed"); };
  transport.send = data => {
    const request = JSON.parse(data);
    requests.push(request);
    queueMicrotask(() => {
      const error = fail(request) || validateRequest(request);
      if (error) return transport.emit("message", JSON.stringify({ type: "error", id: request.id, error, message: "fixture failure" }));
      let result = {};
      if (request.method === "browsingContext.getTree") result = { contexts: targets };
      if (request.method === "script.evaluate") result = { type: "success", result: remoteValue(evaluate(request.params)) };
      if (request.method === "browsingContext.captureScreenshot") result = { data: "iVBORw0KGgo=" };
      transport.emit("message", JSON.stringify({ type: "success", id: request.id, result }));
    });
  };
  const bidi = new BidiClient({ _transport: transport });
  await bidi.connect();
  return { bidi, requests, get closed() { return closed; } };
}
