/**
 * Per-instance, best-effort cache for enrichment lookups, keyed by domain.
 *
 * Purpose: a 50-row CSV from one company must not fire 50 identical DNS and
 * HTTP lookups. It is NOT a correctness mechanism: serverless instances are
 * ephemeral and not shared, so a miss is always acceptable.
 *
 * Stores the in-flight Promise, so concurrent callers for the same key share
 * one lookup instead of all missing at once. Oldest-out eviction (Map keeps
 * insertion order).
 */

export const DEFAULT_TTL_MS = 5 * 60_000;
export const MAX_ENTRIES = 500;

type Entry<V> = { value: Promise<V>; expiresAt: number };

export class TtlCache<V> {
  private readonly map = new Map<string, Entry<V>>();

  constructor(
    private readonly maxEntries = MAX_ENTRIES,
    private readonly defaultTtlMs = DEFAULT_TTL_MS,
  ) {}

  get(key: string): Promise<V> | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (e.expiresAt <= Date.now()) {
      this.map.delete(key);
      return undefined;
    }
    return e.value;
  }

  set(key: string, value: Promise<V>, ttlMs = this.defaultTtlMs): void {
    this.map.delete(key);
    if (ttlMs <= 0) return;
    this.map.set(key, { value, expiresAt: Date.now() + ttlMs });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.map.delete(oldest.value);
    }
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }

  /**
   * Read-through. `ttlFor` lets transient failures (timeouts) expire sooner
   * than stable answers. A rejected compute is evicted, never cached.
   */
  async getOrCompute(
    key: string,
    compute: () => Promise<V>,
    ttlFor: (value: V) => number = () => this.defaultTtlMs,
  ): Promise<{ value: V; cached: boolean }> {
    const hit = this.get(key);
    if (hit) return { value: await hit, cached: true };

    const pending = compute();
    this.set(key, pending);
    try {
      const value = await pending;
      // Only re-stamp if our promise is still the live entry.
      if (this.map.get(key)?.value === pending) this.set(key, pending, ttlFor(value));
      return { value, cached: false };
    } catch (err) {
      if (this.map.get(key)?.value === pending) this.map.delete(key);
      throw err;
    }
  }
}
