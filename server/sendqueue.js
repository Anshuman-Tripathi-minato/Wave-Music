// Bounded per-client send queue (fixed-size ring, O(1) push/shift).
// The broadcast loop only ever pushes; when a client cannot keep up the
// OLDEST frames are dropped and counted, so a slow client never blocks or
// delays anyone else and its audio stays as current as possible.

export class SendQueue {
  constructor(capacity = 16) {
    this.cap = capacity;
    this.items = new Array(capacity);
    this.head = 0;
    this.len = 0;
    this.dropped = 0;
  }

  get length() { return this.len; }

  /** Push; returns the number of frames dropped to make room (0 or 1). */
  push(item) {
    let dropped = 0;
    if (this.len === this.cap) {
      this.items[this.head] = undefined;
      this.head = (this.head + 1) % this.cap;
      this.len--;
      this.dropped++;
      dropped = 1;
    }
    this.items[(this.head + this.len) % this.cap] = item;
    this.len++;
    return dropped;
  }

  shift() {
    if (this.len === 0) return undefined;
    const it = this.items[this.head];
    this.items[this.head] = undefined;
    this.head = (this.head + 1) % this.cap;
    this.len--;
    return it;
  }

  clear() {
    const n = this.len;
    while (this.len) this.shift();
    return n;
  }
}
