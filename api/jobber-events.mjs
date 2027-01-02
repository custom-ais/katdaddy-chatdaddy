import { waitUntil } from '@vercel/functions';
import { verifyJobberWebhook } from '../server/jobber-cancellations.mjs';
import { handleJobberAppDisconnect } from '../server/jobber-disconnect.mjs';
import { isReadOnlyPreview } from '../server/preview.mjs';

// The Web Request handler preserves the original bytes for Jobber's HMAC. Acknowledge
// only after durable storage; queue processing can continue after the response.
export function webhookHandler({env=process.env, runtime=async () => (await import('../server/runtime.mjs')).bobRuntime(), background=waitUntil} = {}) {
  return async function receive(request) {
    if (isReadOnlyPreview(env)) return new Response(null,{status:403});
    if (request.method !== 'POST') return new Response(null,{status:405});
    const max = 65_536;
    if (Number(request.headers.get('content-length')) > max) return new Response(null,{status:413});
    try {
      const chunks = [];
      let length = 0;
      for await (const chunk of request.body || []) {
        length += chunk.length;
        if (length > max) return new Response(null,{status:413});
        chunks.push(chunk);
      }
      const event = verifyJobberWebhook(Buffer.concat(chunks),request.headers,env);
      if (event?.topic === 'APP_DISCONNECT') {
        const {store} = await runtime();
        if (!store) throw Object.assign(new Error('Jobber disconnect storage is unavailable.'), {status:503});
        await handleJobberAppDisconnect({store, env, event});
      } else if (event) {
        const {cancellationSync} = await runtime();
        const key = await cancellationSync.enqueue(event);
        background(cancellationSync.processEvent(key).catch(() => console.warn('[jobber] Queued cancellation check will retry.')));
      }
      return new Response(null,{status:200});
    } catch (error) { return new Response(null,{status:error.status || 503}); }
  };
}
export default {fetch:webhookHandler()};
