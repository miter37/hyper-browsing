import { randomUUID } from "node:crypto";
import { refused } from "./profile-catalog";

interface OpenRequest {
  owner?: string;
  profile?: string;
  url?: string;
  locale?: string;
  viewport?: string;
  additional?: boolean;
  isolated?: boolean;
}
interface Entry {
  ticket: string;
  request: OpenRequest;
  since: number;
  expires: number;
  waiting: boolean;
  notify?: () => void;
}

const LEASE_MS = 90_000;
const WAIT_MS = 15_000;

/** A ticket reserves FIFO order, never a Chrome tab. Only an attached waiter may start navigation. */
export class TabQueue {
  private line: Entry[] = [];

  constructor(private available: () => number) {}

  private expire() {
    const now = Date.now();
    this.line = this.line.filter(entry => entry.expires > now);
  }

  private find(owner: string | undefined, ticket: string) {
    this.expire();
    return this.line.find(entry => entry.ticket === ticket && entry.request.owner === owner);
  }

  has(owner: string | undefined, ticket: string) {
    return Boolean(this.find(owner, ticket));
  }

  private info(entry: Entry) {
    const position = this.line.indexOf(entry) + 1;
    return {
      ticket: entry.ticket, position, status: position <= this.available() ? "ready" : "queued",
      waitedMs: Date.now() - entry.since, expiresAt: new Date(entry.expires).toISOString(),
      execution: "not_started",
      next: "Continue this request with session_wait (CLI: session wait --ticket TICKET). Do not open another tab.",
    };
  }

  owners() {
    this.expire();
    return this.line.map(entry => entry.request.owner);
  }

  status(owner?: string) {
    this.expire();
    return this.line.filter(e => e.request.owner === owner).map(e => this.info(e));
  }

  /** Check and claim synchronously, immediately before SessionStore reserves the page. */
  admit(request: OpenRequest, ticket?: string) {
    this.expire();
    if (ticket) {
      const entry = this.find(request.owner, ticket);
      if (!entry) throw refused("Queue ticket expired, cancelled or already used.");
      if (this.line.indexOf(entry) >= this.available()) return this.info(entry);
      this.line.splice(this.line.indexOf(entry), 1);
      return undefined;
    }
    const duplicate = request.owner && this.line.find(e => e.request.owner === request.owner);
    if (duplicate) return this.info(duplicate);
    if (this.line.length < this.available()) return undefined;
    if (this.line.length >= 100) throw refused("This profile's waiting list is full.");
    const since = Date.now();
    const { owner, profile, url, locale, viewport, additional, isolated } = request;
    const entry: Entry = { ticket: randomUUID(), since, expires: since + LEASE_MS, waiting: false,
      request: { owner, profile, url, locale, viewport, additional, isolated } };
    this.line.push(entry);
    return this.info(entry);
  }

  cancel(owner?: string) {
    const removed = this.line.filter(entry => entry.request.owner === owner);
    this.line = this.line.filter(entry => entry.request.owner !== owner);
    for (const entry of removed) entry.notify?.();
    this.changed();
    return removed.length;
  }

  changed() {
    this.expire();
    for (const entry of this.line.slice(0, this.available())) entry.notify?.();
  }

  async wait(owner: string | undefined, ticket: string, resume: (request: OpenRequest) => Promise<any>) {
    const entry = this.find(owner, ticket);
    if (!entry) throw refused("Unknown or expired queue ticket.");
    if (entry.waiting) throw refused("A wait for this ticket is already in progress.");
    entry.waiting = true;
    entry.expires = Date.now() + LEASE_MS;
    try {
      if (this.line.indexOf(entry) >= this.available()) {
        await new Promise<void>(resolve => {
          const timeout = setTimeout(resolve, WAIT_MS);
          entry.notify = () => { clearTimeout(timeout); resolve(); };
        });
      }
      if (!this.find(owner, ticket)) throw refused("Queue ticket cancelled or expired.");
      if (this.line.indexOf(entry) >= this.available()) return this.info(entry);
      const result = await resume(entry.request);
      return result.id ? { ...result, resumed: true, waitedMs: Date.now() - entry.since } : result;
    } finally {
      entry.waiting = false;
      entry.notify = undefined;
    }
  }
}
