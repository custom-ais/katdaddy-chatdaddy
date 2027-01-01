import {createHash} from 'node:crypto';
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const NAMES=['verification','sms','email','assistant','database','jobber'];
/** Observes real operations; it never manufactures a send or paid model request. */
export function createConnectionHealth({store,env={},clock=Date.now,maxAgeMs=15*60_000,jobber,onError}) {
  const revision=(name,c)=>hash(name==='verification'?[env.TWILIO_ACCOUNT_SID,env.TWILIO_API_KEY_SID,env.TWILIO_API_KEY_SECRET,env.TWILIO_VERIFY_SERVICE_SID,env.BOOKING_VERIFICATION_PROVIDER]:name==='sms'?[env.TWILIO_ACCOUNT_SID,env.TWILIO_API_KEY_SID,env.TWILIO_API_KEY_SECRET,env.TWILIO_MESSAGING_SERVICE_SID,env.BOOKING_SMS_PROVIDER,env.TWILIO_SMS_SENDER_APPROVED]:name==='email'?[env.BOOKING_EMAIL_PROVIDER,env.SENDGRID_API_KEY,env.SENDGRID_FROM_EMAIL,env.SENDGRID_SENDER_VERIFIED,env.GMAIL_SMTP_USER,env.GMAIL_SMTP_APP_PASSWORD,env.GMAIL_FROM_EMAIL,env.GMAIL_FROM_NAME]:name==='assistant'?[c.aiProvider||'gemini',(c.aiProvider||'gemini')==='openai'?env.OPENAI_API_KEY:env.GEMINI_API_KEY,(c.aiProvider||'gemini')==='openai'?env.OPENAI_MODEL:env.GEMINI_MODEL]:['database',store.db?.kind,env.DATABASE_URL||env.POSTGRES_URL||env.SUPABASE_DB_URL||'',env.SUPABASE_URL||env.NEXT_PUBLIC_SUPABASE_URL||'',env.SUPABASE_SERVICE_ROLE_KEY||'',env.BOB_PGLITE_DIR||'']);
  const enabled=(name,c)=>name==='database'||(name==='assistant'?c.aiAssistant!==false:c.integrations?.[name]!==false);
  const key=name=>`connection-observation:v1:${name}`;
  async function context(name){const c=await store.config();const rev=name==='jobber'?hash(['jobber',await jobber?.accountIdentityRevision?.()]):revision(name,c);return {enabled:enabled(name,c),revision:rev,provider:c.aiProvider||'gemini'};}
  // The AI assistant has a fallback (BOB's own rules) and an occasional slow or busy moment is
  // normal, so the owner is only texted when it keeps failing: 3 failures in a row, or still failing
  // 10 minutes after the first. Every other connection alerts on its first failure, as before.
  const PERSISTENT={assistant:{failures:3,ms:600_000}};
  async function record(name,operation,status,meaning,before,reason=''){
    try{
      const now=await context(name);if(!now.enabled||before.revision!==now.revision)return;
      const prior=await store.kvGet(key(name));const at=clock();
      const same=prior?.revision===now.revision,failing=status==='error',continuing=failing&&same&&prior.status==='error';
      const failStreak=failing?(continuing?(prior.failStreak||1)+1:1):0;
      const failingSince=failing?(continuing?(prior.failingSince??prior.checkedAt??at):at):null;
      // Records saved before streaks existed count as already reported.
      const reported=continuing&&(prior.alerted??true);
      const rule=PERSISTENT[name];
      const due=failing&&!reported&&(!rule||failStreak>=rule.failures||at-failingSince>=rule.ms);
      await store.kvSet(key(name),{revision:now.revision,status,operation,meaning,checkedAt:at,lastSuccessAt:status==='healthy'?at:same?prior.lastSuccessAt||null:null,failStreak,failingSince,alerted:failing?reported||due:false,reason:failing?String(reason||'').slice(0,30):''});
      if(due){
        try{await onError?.({name,operation,at,reason:String(reason||''),failures:failStreak,since:failingSince});}catch{}
      }
    }catch{} // Observability cannot undo a booking or successful provider request.
  }
  function observe(name,operation,fn,{meaning='response_received',valid=()=>true,provider}={}){
    return async(...args)=>{
      let before;try{before=await context(name);}catch{}
      try{
        const result=await fn(...args);
        if(before?.enabled&&(!provider||before.provider===provider))await record(name,operation,valid(result)?'healthy':'error',meaning,before);
        return result;
      }catch(error){
        if(before?.enabled&&(!provider||before.provider===provider)&&error?.code!=='INTEGRATION_DISABLED')await record(name,operation,'error',meaning,before,/^[a-z_]{1,30}$/.test(error?.reason||'')?error.reason:'');
        throw error;
      }
    };
  }
  async function snapshot(){
    const out={};
    for(const name of NAMES){
      try{
        const c=await context(name),saved=await store.kvGet(key(name));const current=saved?.revision===c.revision;
        const fresh=current&&Number.isFinite(saved.checkedAt)&&clock()>=saved.checkedAt&&clock()-saved.checkedAt<maxAgeMs;
        out[name]={status:!c.enabled?'off':fresh?saved.status:'unknown',checkedAt:current?saved.checkedAt:null,lastSuccessAt:current?saved.lastSuccessAt:null,operation:current?saved.operation:null,meaning:current?saved.meaning:null,stale:Boolean(current&&!fresh)};
      }catch{out[name]={status:'unknown',checkedAt:null,lastSuccessAt:null,operation:null,meaning:null,stale:false};}
    }
    return out;
  }
  async function refresh({integrationAccounts}={}){
    // Durable cross-instance cooldown; never unlock early. No provider calls if unavailable.
    let acquired=false;try{acquired=await store.lock('connection-refresh',30);}catch{return {checked:false,reason:'database_unavailable'};}
    if(!acquired)return {checked:false,reason:'cooldown'};
    const check=observe('database','select_one',()=>store.db.query('select 1 as ok'),{meaning:'read_check_succeeded',valid:r=>Array.isArray(r)&&r.length>0});
    try{await check();}catch{}
    // Account lookup is explicitly read-only. A denied name lookup must not mark
    // messaging operations unhealthy, since scoped sending keys may omit it.
    try { const before=await context('jobber');const names=await integrationAccounts?.refresh();if(before.enabled&&names?.jobber?.status==='verified')await record('jobber','account_read','healthy','read_check_succeeded',before);else if(before.enabled&&names?.jobber?.status==='unavailable'&&Number.isFinite(names.jobber.checkedAt))await record('jobber','account_read','error','read_check_failed',before); } catch {}
    return {checked:true};
  }
  return {observe,snapshot,refresh};
}

export function observeMessaging({health,twilio,sendgrid,assistant}){
  const twilioOut={...twilio,
    sendVerification:health.observe('verification','send_code',twilio.sendVerification.bind(twilio),{meaning:'code_request_accepted',valid:r=>r?.status==='pending'}),
    checkVerification:health.observe('verification','check_code',twilio.checkVerification.bind(twilio),{meaning:'verification_response_received',valid:r=>typeof r?.status==='string'}),
    sendSms:health.observe('sms','send_message',twilio.sendSms.bind(twilio),{meaning:'accepted_not_delivered',valid:r=>Boolean(r?.messageId)&&['accepted','queued','sending','sent','delivered'].includes(r?.status)})};
  const sendgridOut={...sendgrid,sendEmail:health.observe('email','send_email',sendgrid.sendEmail.bind(sendgrid),{meaning:'accepted_not_delivered',valid:r=>r?.status==='accepted'})};
  const adapt=provider=>{const a=assistant.forProvider(provider);return {...a,interpret:health.observe('assistant','interpret',a.interpret.bind(a),{provider,valid:r=>Boolean(r&&typeof r==='object')})};};
  const assistantOut={...assistant,...adapt('gemini'),providers:assistant.providers,forProvider:adapt};
  return {twilio:twilioOut,sendgrid:sendgridOut,assistant:assistantOut};
}
