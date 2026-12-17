import { createClient } from '@libsql/client';
import { createApp } from './app.js';

export const handle = createApp({
  db: createClient({ url: process.env.TURSO_DATABASE_URL ?? 'file:data/local.db', authToken: process.env.TURSO_AUTH_TOKEN }),
  adminSecret: process.env.ADMIN_SECRET,
});
