export interface Clock {
  now(): number;
}

export interface Cache<K, V> {
  readonly size: number;
  set(key: K, value: V, ttlMs?: number): void;
  get(key: K): V | undefined;
  peek(key: K): V | undefined;
  delete(key: K): boolean;
  clear(): void;
}

export interface DocumentSource {
  read(path: string): Promise<string>;
}
