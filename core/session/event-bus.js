import { ViceKitError, ERROR_CODES } from '../errors.js';
import { nowIso, shortId } from '../util.js';

/**
 * Event stream for a single game instance session.
 *
 * Event shape:
 *   { event_id, topic, resource, version, payload, timestamp, trace_id }
 *
 * `cursor` is a monotonically increasing integer used by Orchestrator
 * checkpoints and dynamic-analysis samples so consumers can detect state drift.
 */
export class EventBus {
  constructor({ maxRetained = 5000, clock = () => new Date() } = {}) {
    this.maxRetained = maxRetained;
    this.clock = clock;
    this.seq = 0;
    this.events = [];
    this.subscribers = new Set();
    this.waiters = new Set();
  }

  publish(topic, { resource = 'runtime', version = 0, payload = {}, trace_id = null } = {}) {
    if (typeof topic !== 'string' || topic.length === 0) {
      throw new ViceKitError(ERROR_CODES.ARG, 'event topic must be a non-empty string');
    }
    const event = {
      event_id: shortId('evt'),
      topic,
      resource,
      version,
      payload,
      timestamp: this.clock().toISOString(),
      trace_id,
      cursor: ++this.seq,
    };
    this.events.push(event);
    if (this.events.length > this.maxRetained) this.events.splice(0, this.events.length - this.maxRetained);

    for (const sub of this.subscribers) {
      try {
        sub(event);
      } catch {
        // Subscriber failures must never break the event stream.
      }
    }
    for (const waiter of [...this.waiters]) {
      let matched = false;
      try {
        matched = waiter.predicate(event);
      } catch {
        matched = false;
      }
      if (matched) {
        this.waiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve(event);
      }
    }
    return event;
  }

  /**
   * subscribe(topicOrFn[, fn][, options])
   *  - subscribe(fn)
   *  - subscribe('task.*', fn, { fromCursor })
   */
  subscribe(topicOrFn, maybeFn, options = {}) {
    let matcher;
    let fn = maybeFn;
    let opts = options;
    if (typeof topicOrFn === 'function') {
      matcher = () => true;
      fn = topicOrFn;
      opts = maybeFn ?? {};
    } else {
      const pattern = String(topicOrFn);
      matcher = (event) => {
        if (pattern === '*' || pattern === event.topic) return true;
        if (pattern.endsWith('*')) return event.topic.startsWith(pattern.slice(0, -1));
        return false;
      };
    }
    if (typeof fn !== 'function') throw new ViceKitError(ERROR_CODES.ARG, 'event subscriber must be a function');
    const fromCursor = opts.fromCursor ?? null;

    // Replay already-recorded matching events after `fromCursor`.
    if (fromCursor !== null) {
      for (const event of this.events) {
        if (event.cursor > fromCursor && matcher(event)) {
          try {
            fn(event);
          } catch {
            // ignore subscriber errors during replay
          }
        }
      }
    }

    const sub = (event) => {
      if (event.cursor > this.seq) return;
      if (matcher(event)) fn(event);
    };
    this.subscribers.add(sub);
    return () => this.subscribers.delete(sub);
  }

  eventsSince(cursor = 0, { topic = null } = {}) {
    return this.events.filter((e) => e.cursor > cursor && (topic === null || e.topic === topic));
  }

  getCursor() {
    return this.seq;
  }

  waitFor(predicateOrTopic, { timeoutMs = 2000, fromCursor = null } = {}) {
    const predicate =
      typeof predicateOrTopic === 'function'
        ? predicateOrTopic
        : (event) => event.topic === predicateOrTopic || (String(predicateOrTopic).endsWith('*') && event.topic.startsWith(String(predicateOrTopic).slice(0, -1)));

    if (fromCursor !== null) {
      const existing = this.events.find((e) => e.cursor > fromCursor && predicate(e));
      if (existing) return Promise.resolve(existing);
    }

    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        this.waiters.delete(waiter);
        reject(new ViceKitError(ERROR_CODES.TIMEOUT, `timed out waiting for event after ${timeoutMs}ms`));
      }, timeoutMs);
      if (typeof waiter.timer.unref === 'function') waiter.timer.unref();
      this.waiters.add(waiter);
    });
  }

  snapshot() {
    return { cursor: this.seq, events: this.events.map((e) => ({ ...e })) };
  }
}

export { nowIso };
