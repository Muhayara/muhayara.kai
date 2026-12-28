import { AsyncLocalStorage } from "node:async_hooks";
import type { OutboundMediaPayload } from "../../core/types.js";
import { CommandJobs, JobCancelledError } from "../command-jobs.js";
import { onAccessRevoked, requireAccess } from "../group-access.js";

type Deliver = (file: OutboundMediaPayload) => Promise<void>;
type Subscriber = (file?: OutboundMediaPayload) => Promise<void>;
type Flight = { waiting: Set<Subscriber>; verified: boolean; requested(): boolean };

// Only exact ordinary, unsigned MediaFire file links. A shared file must also
// pass the official public manifest, size, checksum and header checks.
export class PublicFlights {
  private readonly active = new Map<string, Flight>();

  async run(link: string, deliver: Deliver, load: (send: Deliver, flight?: Flight) => Promise<void>) {
    requireAccess();
    if (link.length > 2048 || !/^https:\/\/(?:www\.)?mediafire\.com\/file\/[a-z0-9]{8,32}\/[\w.%+-]+(?:\/file)?$/i.test(link)) {
      return load(deliver);
    }
    const current = this.active.get(link);
    if (current) {
      if (current.waiting.size < 5 && await this.join(current, deliver)) return;
      requireAccess();
      return load(deliver);
    }
    const flight: Flight = { waiting: new Set(), verified: false, requested: () => flight.waiting.size > 0 };
    this.active.set(link, flight);
    const take = () => {
      if (this.active.get(link) === flight) this.active.delete(link);
      const subscribers = [...flight.waiting];
      flight.waiting.clear();
      return subscribers;
    };
    try {
      await load(async file => {
        // The workspace stays charged and protected until every independent ACK settles.
        const subscribers = take();
        const others = subscribers.map(receive => receive(flight.verified ? file : undefined));
        try { await deliver(file); }
        finally { await Promise.all(others); }
      }, flight);
    } finally {
      // Large, unverified or cancelled leader. Other chats keep their own turns.
      for (const receive of take()) void receive();
    }
  }

  private join(flight: Flight, deliver: Deliver): Promise<boolean> {
    CommandJobs.progress("menunggu sumber");
    return new Promise<boolean>((resolve, reject) => {
      const cancel = () => {
        if (!flight.waiting.delete(receive)) return false;
        detach();
        ticket?.finish();
        reject(new JobCancelledError());
        return true;
      };
      const ticket = CommandJobs.register(cancel);
      const detach = onAccessRevoked(cancel);
      const receive: Subscriber = AsyncLocalStorage.bind(async (file?: OutboundMediaPayload) => {
        detach();
        ticket?.finish();
        if (!file) { resolve(false); return; }
        try {
          requireAccess();
          await deliver({ ...file });
          resolve(true);
        } catch (error) { reject(error); }
      });
      flight.waiting.add(receive);
    });
  }
}
