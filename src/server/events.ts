import type { ServerResponse } from "node:http";
import type { DomainEvent } from "../core/types.js";
import { nowIso } from "../core/util.js";

export class ServerEventHub {
  private readonly clients = new Set<ServerResponse>();
  private sequence = 0;
  private heartbeat?: NodeJS.Timeout;

  add(response: ServerResponse): void {
    this.clients.add(response);
    response.write(`event: connected\ndata: ${JSON.stringify({ at: nowIso() })}\n\n`);
    response.on("close", () => this.clients.delete(response));
    if (!this.heartbeat) {
      this.heartbeat = setInterval(() => {
        for (const client of this.clients) client.write(`: heartbeat ${nowIso()}\n\n`);
      }, 15_000);
      this.heartbeat.unref();
    }
  }

  publish(event: DomainEvent): void {
    const id = ++this.sequence;
    const frame = `id: ${id}\nevent: ${safeEventName(event.type)}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const client of this.clients) client.write(frame);
  }

  close(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    for (const client of this.clients) client.end();
    this.clients.clear();
  }
}

function safeEventName(value: string): string {
  return /^[A-Za-z0-9_.-]+$/u.test(value) ? value : "message";
}
