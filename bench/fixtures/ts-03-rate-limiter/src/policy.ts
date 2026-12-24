export interface Policy {
  limit: number;
  windowMs: number;
  burst: number;
  refillPerSecond: number;
}

export interface PolicyStore {
  get(key: string): Policy | undefined;
}

export class Policies implements PolicyStore {
  private byClient = new Map<string, Policy>();
  set(client: string, policy: Policy) {
    this.byClient.set(client, { ...policy });
  }

  get(key: string) {
    return this.byClient.get(key);
  }
}
