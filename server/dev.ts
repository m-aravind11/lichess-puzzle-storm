import { createClient } from '@libsql/client';
import { createApp } from './app.js';

export const handle = createApp({
  db: createClient({ url: process.env.TURSO_DATABASE_URL ?? 'file:data/local.db', authToken: process.env.TURSO_AUTH_TOKEN }),
  adminSecret: process.env.ADMIN_SECRET,
  inviteSecret: process.env.STORM_INVITE_SECRET,
  slack:
    process.env.SLACK_BOT_TOKEN && process.env.SLACK_CHANNEL_ID
      ? { token: process.env.SLACK_BOT_TOKEN, channel: process.env.SLACK_CHANNEL_ID }
      : undefined,
});
