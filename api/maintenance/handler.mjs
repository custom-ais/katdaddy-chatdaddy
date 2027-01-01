import { handleReadOnlyPreview, isReadOnlyPreview } from '../../server/preview.mjs';
import { authorizeCron } from '../../server/maintenance.mjs';

export const config = { maxDuration: 60 };

function send(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

export function createMaintenanceHandler({
  env = process.env,
  loadRuntime = () => import('../../server/runtime.mjs'),
} = {}) {
  return async function handler(req, res) {
    if ((req.method || 'GET') !== 'GET') return send(res, 405, { error: 'Method not supported.' });
    if (!authorizeCron(req, env)) return send(res, 401, { error: 'Cron authorization required.' });
    if (isReadOnlyPreview(env)) return handleReadOnlyPreview(req, res);
    try {
      const { bobRuntime } = await loadRuntime();
      const { handle } = await bobRuntime();
      await handle(req, res);
    } catch (error) {
      console.error('BOB maintenance failed to start:', error);
      if (!res.headersSent) send(res, 503, { error: 'BOB is temporarily unavailable. Please call the office or try again shortly.' });
    }
  };
}
