import { createClient } from '@libsql/client';
import { createApp } from '../server/app.js';

const handle = createApp({
  db: createClient({ url: process.env.TURSO_DATABASE_URL!, authToken: process.env.TURSO_AUTH_TOKEN }),
  adminSecret: process.env.ADMIN_SECRET,
});

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const DELETE = handle;
