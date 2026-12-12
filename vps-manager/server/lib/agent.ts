// The routes' way into bot control (server/bots/control.js), which runs inside this server. agent(env, method, path)
// keeps the call sites the same as when it was a separate program, and turns its errors into HTTP errors.
import type { Env } from "../env";

export interface Control {
  call(method: string, path: string, body?: unknown): Promise<any>;
  openConsole(id: string): ReadableStream<Uint8Array>;
}

let control: Control | null = null;
export function setControl(c: Control) {
  control = c;
}

export class AgentError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function asAgentError(e: any) {
  const status = Number(e?.status);
  return new AgentError(status >= 400 && status < 600 ? status : 500, e?.message || "Bot control failed");
}

export async function agent<T = any>(_env: Env, method: "GET" | "POST", path: string, body?: unknown, _timeoutMs?: number): Promise<T> {
  if (!control) throw new AgentError(503, "Bot control isn't running.");
  try {
    return (await control.call(method, path, body ?? {})) as T;
  } catch (e) {
    throw asAgentError(e);
  }
}

/** The live console stream for a bot (Server-Sent Events). */
export function openConsole(botId: string): ReadableStream<Uint8Array> {
  if (!control) throw new AgentError(503, "Bot control isn't running.");
  try {
    return control.openConsole(botId);
  } catch (e) {
    throw asAgentError(e);
  }
}
