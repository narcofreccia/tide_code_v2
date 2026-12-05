/**
 * Tells this turn's execution end from an earlier, unconfirmed command's. Execution events
 * name no input, but the session's event stream is one ordered durable log, and core 2.0.27
 * publishes `execution.started` before it delivers inbox input. So an end is this turn's only
 * after its input was delivered, or after an execution that started with the input enqueued.
 * Arrival time against the HTTP calls proves nothing.
 */
import type { OpencodeEvent } from "./wire.ts";

export class TurnFence {
  /** inputs enqueued since this turn sent its own */
  #queued = new Set<string>();
  /** those an execution has taken on */
  #owned = new Set<string>();
  /** the prompt's admitted id; null = the server named none (commands); undefined = not answered yet */
  #admitted: string | null | undefined;
  /** ends seen before the answer, each with what was owned when it arrived */
  #held: { event: OpencodeEvent; owned: Set<string> }[] = [];
  #sent = false;

  /** Call right before the request that admits this turn's input. */
  sending(): void {
    this.#sent = true;
  }

  /** The request answered; returns the held end that turns out to be this turn's. */
  admit(id: string | undefined): OpencodeEvent | undefined {
    this.#admitted = id ?? null;
    const mine = this.#held.find((held) => this.#mine(held.owned));
    this.#held = [];
    return mine?.event;
  }

  /** An input of this turn's reached the inbox, so the stream still owes an end. */
  get enqueued(): boolean {
    return typeof this.#admitted === "string" ? this.#queued.has(this.#admitted) : this.#queued.size > 0;
  }

  /** An execution has taken this turn's input. */
  get owned(): boolean {
    return this.#mine(this.#owned);
  }

  #mine(owned: Set<string>): boolean {
    if (this.#admitted === undefined) return false;
    return this.#admitted === null ? owned.size > 0 : owned.has(this.#admitted);
  }

  /** Records the event; false = an execution end that is not (yet known to be) this turn's. */
  pass(event: OpencodeEvent): boolean {
    const inboxId = (event as { data?: { inboxID?: unknown } }).data?.inboxID;
    switch (event.type) {
      case "session.inbox.enqueued":
        if (this.#sent && typeof inboxId === "string") this.#queued.add(inboxId);
        return true;
      case "session.inbox.delivered":
        if (typeof inboxId === "string" && this.#queued.has(inboxId)) this.#owned.add(inboxId);
        return true;
      case "session.execution.started":
        for (const id of this.#queued) this.#owned.add(id);
        return true;
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted":
        if (this.owned) return true;
        if (this.#admitted === undefined) this.#held.push({ event, owned: new Set(this.#owned) });
        return false;
      default:
        return true;
    }
  }
}
