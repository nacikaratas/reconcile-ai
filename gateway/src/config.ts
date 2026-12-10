import { z } from 'zod';

const schema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3003),
  DATABASE_URL: z.string().url().default('postgresql://postgres:postgres@localhost:5434/reconcile'),
  MATCHER_URL: z.string().url().default('http://localhost:8003'),
  CORS_ORIGINS: z.string().default('http://localhost:3004'),
  SAMPLES_DIR: z.string().default('../samples'),
  DEMO_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  MAX_UPLOAD_MB: z.coerce.number().int().min(1).max(100).default(10),
  MIGRATIONS_DIR: z.string().optional(),
});

export type Config = z.infer<typeof schema>;

/** Typed, validated environment. The process refuses to start on a bad value instead of failing later. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`invalid configuration: ${problems}`);
  }
  return parsed.data;
}
