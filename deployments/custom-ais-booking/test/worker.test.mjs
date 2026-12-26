import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import worker from '../dist/worker.mjs';
const base = 'https://custom-ais.com';
const route = '/dvswest/booking';
const get = (path,method='GET') => worker.fetch(new Request(base+path,{method}));
const script = await readFile(new URL('../public/page.js',import.meta.url),'utf8');
const config = JSON.parse(await readFile(new URL('../wrangler.jsonc',import.meta.url),'utf8'));

test('only intended paths serve HTML; both trailing slash forms work',async()=>{
  for(const path of [route,route+'/',route+'?start=cleaning']){
    const r=await get(path);assert.equal(r.status,200);assert.match(r.headers.get('content-type'),/^text\/html/);
  }
  for(const path of [route+'/admin',route+'/api/session',route+'/anything',route+'//'])assert.equal((await get(path)).status,404);
});

test('wildcard route siblings and unrelated existing pages pass through unchanged',async()=>{
  const original=globalThis.fetch;
  const requests=[];
  globalThis.fetch=async req=>{requests.push(req);return new Response('existing website',{status:203});};
  try{for(const path of [route+'-other','/privacy','/api/session','/dvswest/bookings']){
    const req=new Request(base+path);const r=await worker.fetch(req);assert.equal(r.status,203);assert.equal(requests.at(-1),req);
  }}finally{globalThis.fetch=original;}
});

test('HTML is static and never reflects arbitrary query markup or flags',async()=>{
  const clean=await(await get(route)).text();
  const hostile=await(await get(route+'?name=%3Cscript%3Ealert(1)%3C%2Fscript%3E&preview=true&token=private')).text();
  assert.equal(hostile,clean);assert.doesNotMatch(hostile,/alert\(1\)|token=private/);
  assert.ok(clean.includes('href="https://katdaddy-bookingbot.vercel.app/" target="_blank"'));
  assert.match(clean,/referrerpolicy="strict-origin"/);assert.match(clean,/allow="web-share"/);assert.doesNotMatch(clean,/\bsandbox=/);
  assert.match(clean,/title="BOB — Dryer Vent Squad West Valley booking assistant"/);
  assert.match(clean,/<script src="\/dvswest\/booking\/page\.js" defer><\/script>/);
  assert.doesNotMatch(clean,/<script(?![^>]*\bsrc=)/i);
  assert.doesNotMatch(clean,/googletagmanager|google-analytics|G-FPL5N6RQ9B|unsafe-inline/);
});

test('GET and HEAD assets have correct type and cache; HEAD bodies are empty',async()=>{
  for(const [path,type] of [[route,'text/html'],[route+'/page.css','text/css'],[route+'/page.js','application/javascript']]){
    const r=await get(path);assert.equal(r.status,200);assert.ok(r.headers.get('content-type').startsWith(type));assert.ok((await r.text()).length>100);
    const h=await get(path,'HEAD');assert.equal(h.status,200);assert.equal(await h.text(),'');assert.equal(h.headers.get('content-type'),r.headers.get('content-type'));
  }
  assert.equal((await get(route)).headers.get('cache-control'),'no-store');
  assert.equal((await get(route+'/page.js')).headers.get('cache-control'),'public, max-age=300');
  assert.equal(await(await get(route+'/missing','HEAD')).text(),'');
});

test('unsupported methods do not forward or create booking operations',async()=>{
  for(const method of ['POST','PUT','PATCH','DELETE','OPTIONS']){
    const r=await get(route,method);assert.equal(r.status,405);assert.equal(r.headers.get('allow'),'GET, HEAD');
  }
});

test('tight CSP permits only the bot frame; web share is delegated without secrets or main worker edits',async()=>{
  const r=await get(route),c=r.headers.get('content-security-policy');
  assert.match(c,/default-src 'none'/);assert.match(c,/frame-src https:\/\/katdaddy-bookingbot\.vercel\.app/);
  assert.match(c,/script-src 'self' https:\/\/www\.googletagmanager\.com/);
  assert.match(c,/style-src 'self'/);assert.match(c,/img-src 'self' data:/);assert.match(c,/font-src 'self'/);
  assert.match(c,/connect-src https:\/\/www\.google-analytics\.com https:\/\/region1\.google-analytics\.com https:\/\/analytics\.google\.com/);
  assert.match(c,/object-src 'none'/);assert.match(c,/base-uri 'none'/);assert.match(c,/form-action 'none'/);assert.match(c,/frame-ancestors 'self'/);
  assert.doesNotMatch(c,/unsafe-inline|unsafe-eval/);assert.doesNotMatch(c,/connect-src 'none'/);
  assert.equal(r.headers.get('x-robots-tag'),'noindex, follow');
  for(const path of [route+'/',route+'/page.css',route+'/page.js',route+'/missing']){
    const headers=(await get(path)).headers;
    assert.equal(headers.get('content-security-policy'),c);assert.equal(headers.get('x-robots-tag'),'noindex, follow');
  }
  assert.match(r.headers.get('permissions-policy'),/web-share=\(self "https:\/\/katdaddy-bookingbot\.vercel\.app"\)/);
  assert.deepEqual(config.compatibility_flags,['nodejs_compat']);
  // global_fetch_strictly_public would send pass-through fetches back through this same wildcard route
  // (Cloudflare error 1019) instead of to the main custom-ais-studio Worker, breaking sibling paths.
  assert.ok(!config.compatibility_flags.includes('global_fetch_strictly_public'));
  assert.deepEqual(config.routes.map(r=>r.pattern),['custom-ais.com/dvswest/booking*']);
  assert.equal(config.observability.enabled,false);assert.equal(config.name,'custom-ais-dvswest-booking');
  assert.equal(config.bindings,undefined);assert.equal(config.vars,undefined);
});

function browser(search='',hostname='custom-ais.com'){
  const handlers={},sent=[],timers=new Map(),scripts=[];let nextTimer=0;
  const elements=Object.fromEntries(['booking-frame','loading','fallback','minimized','reopen'].map(id=>[id,{hidden:['fallback','minimized'].includes(id),listeners:{},focus(){this.focused=true;},addEventListener(type,fn){this.listeners[type]=fn;}}]));
  const frameWindow={postMessage:(...args)=>sent.push(args)};elements['booking-frame'].contentWindow=frameWindow;
  const window={location:{search,hostname},addEventListener:(type,fn)=>{handlers[type]=fn;},setTimeout:fn=>{timers.set(++nextTimer,fn);return nextTimer;},clearTimeout:id=>timers.delete(id)};
  const document={getElementById:id=>elements[id],createElement:tag=>({tagName:String(tag).toUpperCase(),async:false,src:''}),head:{appendChild:el=>scripts.push(el)}};
  vm.runInNewContext(script,{window,document,URL,URLSearchParams,Set,Date});
  return {elements,sent,timers,scripts,window,frameWindow,message:(data,origin='https://katdaddy-bookingbot.vercel.app',source=frameWindow)=>handlers.message({data,origin,source})};
}

test('forwards only documented fixed-choice query values',()=>{
  const b=browser('?start=repair&audience=commercial&preview=1&token=private&name=hello');
  assert.equal(b.elements['booking-frame'].src,'https://katdaddy-bookingbot.vercel.app/chat?embed=1&start=repair&audience=commercial');
  const invalid=browser('?start=%3Cscript%3E&audience=admin');
  assert.equal(invalid.elements['booking-frame'].src,'https://katdaddy-bookingbot.vercel.app/chat?embed=1');
});

test('readiness and minimize messages require BOTH exact source and exact origin',()=>{
  const b=browser();
  for(const [origin,source] of [['https://evil.example',b.frameWindow],['https://katdaddy-bookingbot.vercel.app',{}]]){
    b.message({type:'bob:ready'},origin,source);assert.equal(b.elements.loading.hidden,false);
    b.message({type:'bob:minimize'},origin,source);assert.equal(b.elements.minimized.hidden,true);
  }
  b.message({type:'bob:ready'});assert.equal(b.elements.loading.hidden,true);assert.equal(b.timers.size,0);
  assert.equal(b.sent.at(-1)[0].type,'bob:restore');assert.equal(b.sent.at(-1)[1],'https://katdaddy-bookingbot.vercel.app');
  b.message({type:'bob:minimize'});assert.equal(b.elements['booking-frame'].hidden,true);assert.equal(b.elements.minimized.hidden,false);assert.equal(b.elements.reopen.focused,true);
  b.elements.reopen.listeners.click();assert.equal(b.elements['booking-frame'].hidden,false);assert.equal(b.elements.minimized.hidden,true);assert.equal(b.sent.at(-1)[0].type,'bob:restore');
});

test('loading fallback is accessible and readiness removes it; load restores child state',()=>{
  const b=browser();[...b.timers.values()][0]();assert.equal(b.elements.fallback.hidden,false);assert.equal(b.elements.loading.hidden,true);
  b.elements['booking-frame'].listeners.load();assert.equal(b.sent.at(-1)[0].type,'bob:restore');
  b.message({type:'bob:ready'});assert.equal(b.elements.fallback.hidden,true);
});

test('GA4 initializes from page.js on production hosts and never loads on dev hosts',()=>{
  const prod=browser('','custom-ais.com');
  assert.equal(prod.scripts.length,1);assert.equal(prod.scripts[0].src,'https://www.googletagmanager.com/gtag/js?id=G-FPL5N6RQ9B');assert.equal(prod.scripts[0].async,true);
  assert.equal(typeof prod.window.gtag,'function');assert.equal(prod.window.dataLayer.length,2);
  assert.equal(prod.window.dataLayer[0][0],'js');assert.equal(prod.window.dataLayer[1][0],'config');assert.equal(prod.window.dataLayer[1][1],'G-FPL5N6RQ9B');
  assert.equal(prod.elements['booking-frame'].src,'https://katdaddy-bookingbot.vercel.app/chat?embed=1');
  for(const hostname of ['localhost','127.0.0.1','[::1]','::1','booking.local','LOCALHOST','Foo.Local']){
    const b=browser('',hostname);
    assert.equal(b.scripts.length,0,hostname);assert.equal(b.window.gtag,undefined,hostname);assert.equal(b.window.dataLayer,undefined,hostname);
    assert.equal(b.elements['booking-frame'].src,'https://katdaddy-bookingbot.vercel.app/chat?embed=1');
  }
});
