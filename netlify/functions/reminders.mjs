// Scheduled function: runs every hour and sends streak reminders, comeback nudges and the
// milestone digest (see runHourly in api.mjs). Netlify runs it on published deploys only.
import { runHourly } from './api.mjs';

export const config = { schedule: '@hourly' };

export default async () => {
  const counts = await runHourly();
  return new Response(JSON.stringify(counts), { headers: { 'content-type': 'application/json' } });
};
