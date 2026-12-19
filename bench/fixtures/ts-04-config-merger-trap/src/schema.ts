export interface Config {
  server: {
    host: string;
    port: number;
    tls: { enabled: boolean; cert: string };
  };
  tags: string[];
  retries: number;
}

export const defaults: Config = {
  server: {
    host: 'localhost',
    port: 8080,
    tls: { enabled: false, cert: '' },
  },
  tags: ['local'],
  retries: 2,
};
// Bounds are inclusive. host and each tag must be nonempty strings. cert can be empty.
export const bounds = { port: [1, 65535], retries: [0, 10] } as const;
