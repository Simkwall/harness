import { EventEmitter } from 'node:events';
import type { BusMessage } from '@harness/core';

/** In-process pub/sub between the dispatcher and the SSE endpoint. */
export class Bus {
  private readonly ee = new EventEmitter();

  constructor() {
    this.ee.setMaxListeners(100);
  }

  emit(msg: BusMessage): void {
    this.ee.emit('msg', msg);
  }

  subscribe(fn: (msg: BusMessage) => void): () => void {
    this.ee.on('msg', fn);
    return () => this.ee.off('msg', fn);
  }
}
