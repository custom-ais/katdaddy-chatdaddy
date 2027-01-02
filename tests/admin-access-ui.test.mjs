import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import ts from 'typescript';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseDocument } from 'htmlparser2';
import * as permissions from '../shared/admin-permissions.mjs';
import * as domain from '../shared/domain.mjs';
import * as catalog from '../shared/catalog.mjs';
import * as coverage from '../shared/coverage.mjs';
import * as techSchedule from '../shared/tech-schedule.mjs';
const require = createRequire(import.meta.url);
const compile = source => ts.transpileModule(source, {compilerOptions:{target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.CommonJS,esModuleInterop:true}}).outputText;
async function load(file, deps={}) {
  const out={};new Function('require','exports',compile(await readFile(new URL(`../src/admin/${file}`,import.meta.url),'utf8')))(id=>deps[id]||require(id),out);return out;
}
const access=await load('access.ts',{'../../shared/admin-permissions.mjs':permissions});
const member=(keys=[])=>({id:'synthetic-member',role:'member',permissions:keys,name:'Synthetic Member'});
const ui={
 Field:({label,children})=>React.createElement('label',null,label,children),
 Section:({title,description,action,children})=>React.createElement('section',null,React.createElement('h3',null,title),description,action,children),
 Toggle:({label,detail,checked,disabled})=>React.createElement('label',null,React.createElement('input',{type:'checkbox',checked:!!checked,disabled,readOnly:true}),label,detail),
 ErrorNote:({children})=>React.createElement('p',{role:'alert'},children),
};

test('initial navigation selects first allowed page while explicit denied and unknown links never fall back to appointments',()=>{
 const principal=member(['settings.business.view']);
 assert.equal(access.initialAdminTab('',principal),'settings');
 assert.equal(access.initialAdminTab('?tab=appointments',principal),'appointments');
 assert.equal(permissions.canViewTab(principal,'appointments'),false);
 assert.equal(access.initialAdminTab('?tab=unknown',principal),null);
 assert.equal(access.initialAdminTab('',member()),null);
 assert.equal(access.firstAllowedSettings(principal,[['connections','Connections'],['business','Business'],['security','Security']]),'business');
 assert.equal(permissions.canViewTab(undefined,'appointments'),false);
});

test('the API cost and billing reports are available only to a named Master Admin',()=>{
 const master={role:'master'};
 for(const report of ['api-costs','billing','unconfirmed-emails']) {
  assert.equal(access.initialAdminTab('?tab='+report,master),report);
  assert.equal(permissions.canViewTab(master,report),true);
  for(const principal of [undefined,{role:'legacy'},member(permissions.PERMISSION_KEYS)]) {
   assert.equal(permissions.canViewTab(principal,report),false);
  }
 }
});

test('itemized billing shows prior-cycle credits alongside same-cycle cancellations',async()=>{
 const {BillingStatement}=await load('BillingPage.tsx',{'../lib/api':{},'./DashboardContext':{},'./AppointmentDetailModal':{},'./ui':ui});
 const totals={bookingCount:0,cancelledCount:1,creditCount:1,bookedRevenueCents:0,creditedRevenueCents:17900,netRevenueCents:-17900,commissionCents:0,creditCents:1200,amountDueCents:-1200};
 const base={customerName:'Synthetic customer',service:'Premium',bookedAt:'2026-11-01T18:00:00Z',scheduledAt:'2026-11-22T18:00:00Z',cancelledAt:'2026-11-18T18:00:00Z'};
 const lines=[{...base,type:'credit',appointmentId:'OLD',originalPeriod:'2026-10-15',revenueCents:-17900,commissionCents:-1200},{...base,type:'cancelled',appointmentId:'NEW',revenueCents:0,commissionCents:0}];
 const html=renderToStaticMarkup(React.createElement(BillingStatement,{statement:{period:'2026-11-15',startDate:'2026-11-15',endDateExclusive:'2026-12-15',lines,totals}}));
 for(const text of ['Credit balance','Oct 15, 2026','Cancellation credit','Cancelled','-$12.00','$0.00','OLD','NEW']) assert.ok(html.includes(text),text);
});

test('the cost report displays provider groups and keeps unknown charges distinct from zero',async()=>{
 const {CostReport}=await load('ApiCostsPage.tsx',{'./DashboardContext':{},'../lib/api':{},'./ui':ui});
 const totals={calls:3,estimatedUsd:0.000019,actualUsd:null,unpricedCalls:2};
 const row={provider:'openai',operation:'interpret',model:'test-model',units:{inputTokens:150,outputTokens:1},calls:1,estimatedUsd:0.000019,actualUsd:null,unpricedCalls:0};
 const render=rows=>renderToStaticMarkup(React.createElement(CostReport,{report:{month:'2026-12',rows,totals}}));
 const html=render([row,{...row,provider:'twilio',operation:'sms',model:null,units:{messages:2},estimatedUsd:null,actualUsd:0,calls:2,unpricedCalls:2}]);
 assert.match(html,/OpenAI/); assert.match(html,/Twilio/); assert.match(html,/150 input tokens/);
 assert.match(html,/1 output token</);
 assert.match(html,/\$0\.000019/); assert.match(html,/\$0\.00</); assert.match(html,/>—</);
 assert.match(render([]),/No API usage was recorded for December 2026/);
});

test('sparse config patch includes only changed nested leaves and preserves hidden or redacted settings',()=>{
 const before={version:4,phone:'Synthetic office',messageTemplates:{confirmationEmailBody:'old'},integrations:{sms:false},serviceZips:['12345'],bookingOwnerSmsPhone:'private'};
 const draft=structuredClone(before);draft.messageTemplates.confirmationEmailBody='new';
 assert.deepEqual(access.changedConfig(before,draft),{messageTemplates:{confirmationEmailBody:'new'}});
 assert.deepEqual(access.changedConfig(before,{...before,version:5}),{});
 assert.deepEqual(access.changedConfig({version:4,phone:'old'},{version:4,phone:'new'}),{phone:'new'});
 assert.equal(Object.hasOwn(access.changedConfig(before,draft),'bookingOwnerSmsPhone'),false);
});

test('invitation capture only uses explicit invite mode and fragment token',()=>{
 assert.deepEqual(access.invitationLocation({search:'?invite=1',hash:'#token=synthetic-token'}),{kind:'invite',token:'synthetic-token'});
 assert.deepEqual(access.invitationLocation({search:'?bootstrap=1',hash:'#token=synthetic-owner'}),{kind:'bootstrap',token:'synthetic-owner'});
 assert.deepEqual(access.invitationLocation({search:'?invite=1&token=query-secret',hash:''}),{kind:'invite',token:''});
 assert.equal(access.invitationLocation({search:'?tab=users',hash:'#token=ignored'}),null);
});

test('permission editor maintains page prerequisites and cannot select master capabilities',async()=>{
 const component=await load('UsersPage.tsx',{'../../shared/admin-permissions.mjs':permissions,'./DashboardContext':{},'../lib/api':{},'./ui':ui,'../components/ConfirmDialog':{askConfirm:async()=>false}});
 assert.deepEqual(new Set(component.updatePermissionSelection([],'appointments.manage',true)),new Set(['appointments.manage','appointments.view']));
 const templ=component.updatePermissionSelection([],'settings.templates.manage',true);
 assert.ok(templ.includes('settings.templates.view'));assert.ok(templ.includes('finance.view'));
 assert.deepEqual(component.updatePermissionSelection(templ,'finance.view',false),[]);
 assert.deepEqual(component.updatePermissionSelection([],'users.manage',true),[]);
 assert.deepEqual(component.updatePermissionSelection([],'unknown.manage',true),[]);
});

test('navigation hides denied tabs, account management and office booking for a view-only member',async()=>{
 const principal=member(['appointments.view']);
 const component=await load('Header.tsx',{'../../shared/admin-permissions.mjs':permissions,'./DashboardContext':{useDashboard:()=>({data:{access:principal,appointments:[],requests:[],approvals:[],config:{},integrations:{}},can:key=>permissions.hasPermission(principal,key),loading:false,refresh(){}})}});
 const html=renderToStaticMarkup(React.createElement(component.Header,{tab:'appointments',onTab(){},onNew(){},onSignOut(){}}));
 assert.match(html,/Appointments/);assert.doesNotMatch(html,/Office booking|BOB activity|>Users<|>Settings<|>Analytics<|>Inbox</);
});

async function settings(principal,search){
 const mounted=[];
 const data={access:principal,config:structuredClone(domain.DEFAULT_CONFIG),technicians:[],faqs:[],integrations:{},appointments:[],requests:[],approvals:[]};
 data.config.bookingOwnerSmsPhone='PRIVATE-OWNER-NUMBER';
 const context={data,can:key=>permissions.hasPermission(principal,key),mutate(){throw new Error('Unexpected mutation');},refresh(){},loading:false,showToast(){}};
 const component=await load('SettingsPage.tsx',{
  react:{...React,lazy:()=>()=>null},
  '../../shared/admin-permissions.mjs':permissions,'./access':access,'./DashboardContext':{useDashboard:()=>context},'./ui':ui,
  '../../shared/domain.mjs':domain,'../../shared/catalog.mjs':catalog,'../../shared/coverage.mjs':coverage,'../../shared/tech-schedule.mjs':techSchedule,'../customer/appointmentCard':{displayPhone:value=>value},
  '../lib/api':{api(){throw new Error('Unexpected request');}},'../components/PhoneInput':{PhoneInput:({onValueChange,...props})=>React.createElement('input',{...props,readOnly:true})},'../components/ConfirmDialog':{askConfirm:async()=>false},
  './OwnerSmsConsent':{OwnerSmsConsent:()=>{mounted.push('owner');return React.createElement('p',null,'OWNER-CONSENT-CONTENT');}},
  './ClientHubSettings':{ClientHubSettings:()=>{mounted.push('client-hub');return null;}},
  './MessageTemplates':{MessageTemplates:props=>{mounted.push(['templates',props.allowOwner,props.allowMessaging]);return null;}},
 });
 const prior=globalThis.location;globalThis.location={search,hash:'',origin:'http://synthetic.example'};
 try{return {html:renderToStaticMarkup(React.createElement(component.SettingsPage,{active:false})),mounted};}finally{globalThis.location=prior;}
}

test('denied settings panels and owner/provider components never mount for a business viewer',async()=>{
 const {html,mounted}=await settings(member(['settings.business.view']),'?tab=settings&settings=business');
 assert.match(html,/data-settings-panel="business"/);assert.match(html,/fieldset disabled/);
 assert.doesNotMatch(html,/data-settings-panel="(?:connections|booking|schedule|services|coverage|answers|templates|security)"/);
 assert.doesNotMatch(html,/PRIVATE-OWNER-NUMBER|OWNER-CONSENT-CONTENT|Download backup/);assert.deepEqual(mounted,[]);
});

test('connection status access mounts no provider management or account lookup controls',async()=>{
 const {html,mounted}=await settings(member(['settings.connections.view']),'?tab=settings&settings=connections');
 assert.match(html,/Connection status/);assert.match(html,/Refresh recorded status/);
 assert.doesNotMatch(html,/Refresh account names|Connect Jobber account|Disconnect account|Enable appointment texts|Client Hub link/);
 assert.deepEqual(mounted,[]);
});

test('direct denied settings URL shows denial rather than mounting the restricted panel',async()=>{
 const {html,mounted}=await settings(member(['settings.business.view']),'?tab=settings&settings=booking');
 assert.match(html,/You do not have access to this settings page/);assert.doesNotMatch(html,/data-settings-panel="booking"/);assert.deepEqual(mounted,[]);
});

test('legacy owner alert settings remain available but only a named Master mounts the consent form',async()=>{
 const legacy=await settings({id:'legacy',role:'legacy',permissions:[]},'?tab=settings&settings=booking');
 assert.match(legacy.html,/Owner booking alerts/);assert.match(legacy.html,/Your mobile number for booking alerts/);
 assert.match(legacy.html,/PRIVATE-OWNER-NUMBER/);
 assert.doesNotMatch(legacy.html,/owner-sms-consent|OWNER-CONSENT-CONTENT/);
 assert.equal(legacy.mounted.includes('owner'),false);
 const master=await settings({id:'synthetic-master',role:'master',permissions:[]},'?tab=settings&settings=booking');
 assert.match(master.html,/id="owner-sms-consent"/);assert.match(master.html,/OWNER-CONSENT-CONTENT/);
 assert.equal(master.mounted.filter(value=>value==='owner').length,1);
 const staff=await settings(member(['settings.booking.view','settings.booking.manage']),'?tab=settings&settings=booking');
 assert.doesNotMatch(staff.html,/Owner booking alerts|owner-sms-consent|OWNER-CONSENT-CONTENT/);
 assert.equal(staff.mounted.includes('owner'),false);
});

test('owner alert controls use the exact consent-dependent copy and service-error toggle remains off and protected',async()=>{
 const {html}=await settings({id:'synthetic-master',role:'master',permissions:[]},'?tab=settings&settings=booking');
 const all=(node,predicate)=>[...(predicate(node)?[node]:[]),...(node.children||[]).flatMap(child=>all(child,predicate))];
 const text=node=>node.type==='text'?node.data:(node.children||[]).map(text).join('');
 const doc=parseDocument(html),labels=all(doc,node=>node.name==='label');
 assert.ok(text(doc).includes('Optional texts to you after ChatDaddy confirms an appointment, and when something needs your attention. These are separate from emergency same-day approval requests and never hold up a booking.'));
 const booking=labels.find(node=>text(node).startsWith('Text me when an appointment is booked'));
 assert.equal(text(booking),'Text me when an appointment is bookedOff by default. Also needs the text message consent below for this number and an approved Twilio sender. Saving this setting does not send a test text.');
 const errors=labels.find(node=>text(node).startsWith('Text me about service errors'));
 assert.equal(text(errors),"Text me about service errorsOff by default. Texts you when a ChatDaddy booking needs your review, a customer can't finish booking because of a Jobber error, or the Jobber, phone-code, AI or email connection fails. At most one text per problem every 6 hours and 10 per day. Uses the number below and needs the text message consent below.");
 assert.equal(Object.hasOwn(all(errors,node=>node.name==='input')[0].attribs,'checked'),false);
 const staff=await settings(member(['settings.booking.view','settings.booking.manage']),'?tab=settings&settings=booking');
 assert.doesNotMatch(staff.html,/Text me about service errors|Text me when an appointment is booked/);
});

test('non-master technician editing cannot change or remove the reserved SMS recipient',async()=>{
 const source=await readFile(new URL('../src/admin/SettingsPage.tsx',import.meta.url),'utf8');
 // The technician cards and their Edit dialog (TECH_STATUS, TechEditor, Technicians).
 const part=source.slice(source.indexOf('const TECH_STATUS'),source.indexOf('\nfunction Answers('));
 const techs=[{id:'tech-ryan',name:'Synthetic reserved technician',phone:'+16235550100',color:'#123456',status:'available'},{id:'tech-other',name:'Synthetic other technician',phone:'+16235550101',color:'#654321',status:'available'}];
 const PhoneInput=()=>null;const icon=()=>null;const out={};const confirms=[];const removed=[];const saved=[];
 const Modal=({children})=>React.createElement('div',null,children);
 const state=[];const useState=init=>{const value=typeof init==='function'?init():init;const slot=[value,next=>state.push(next)];return slot;};
 const deps={react:{...React,useState,useEffect:()=>{}},fixture:{useDashboard:()=>({data:{integrations:{},appointments:[]},can:()=>false,showToast(){}}),PhoneInput,TechSchedule:()=>null,ScheduleGaps:()=>null,Section:ui.Section,Field:ui.Field,ErrorNote:ui.ErrorNote,Modal,Users:icon,Plus:icon,Trash2:icon,Pencil:icon,Save:icon,Loader2:icon,askConfirm:async(o)=>{confirms.push(o);return true;},displayPhone:v=>v,api:()=>{throw Error('Unexpected request');}}};
 const prelude="const {useState,useEffect}=require('react');const {useDashboard,PhoneInput,TechSchedule,ScheduleGaps,Section,Field,ErrorNote,Modal,Users,Plus,Trash2,Pencil,Save,Loader2,askConfirm,displayPhone,api}=require('fixture');const inputClass='',secondaryButton='',subtleButton='',primaryButton='';";
 new Function('require','exports',compile(prelude+part+'\nexports.Technicians=Technicians;exports.TechEditor=TechEditor;'))(id=>deps[id]||require(id),out);
 const walkAll=tree=>{const all=[];(function walk(node){if(!node||typeof node!=='object')return;all.push(node);for(const child of React.Children.toArray(node.props?.children))walk(child);})(tree);return all;};

 // The cards: the reserved recipient can't be removed; another tech can.
 const cards=walkAll(out.Technicians({techs,config:{},onChange(){},onSaveSchedule:async()=>{},onSaveTech:async t=>saved.push(t),onRemoveTech:async id=>removed.push(id)}));
 const removals=cards.filter(node=>node.type==='button'&&React.Children.toArray(node.props.children).includes('Remove'));
 assert.equal(removals.length,2);
 assert.equal(removals[0].props.disabled,true);await removals[0].props.onClick();assert.equal(confirms.length,0);assert.deepEqual(removed,[]);
 assert.equal(removals[1].props.disabled,false);await removals[1].props.onClick();await new Promise(r=>setTimeout(r,0));
 assert.equal(confirms.length,1);assert.deepEqual(removed,['tech-other']);
 const edits=cards.filter(node=>node.type==='button'&&React.Children.toArray(node.props.children).includes('Edit'));
 assert.equal(edits.length,2,'every tech has an Edit button');

 // The Edit dialog for the reserved recipient: phone locked with the reason, bio restricted.
 state.length=0;
 const dialog=walkAll(out.TechEditor({tech:techs[0],isNew:false,users:null,taken:{},onCancel(){},onSave:async t=>saved.push(t)}));
 const phone=dialog.find(node=>node.type===PhoneInput);
 assert.equal(phone.props.disabled,true);
 phone.props.onValueChange('+16235550199');assert.equal(state.length,0,'the number is not changed');
 assert.ok(dialog.some(node=>node.props?.hint==='Master Admin controls this SMS recipient number.'));
 const bio=dialog.find(node=>node.type==='textarea');
 assert.ok(bio.props.disabled&&bio.props.placeholder==='Restricted');
 bio.props.onChange({target:{value:'Unpermitted bio edit'}});assert.equal(state.length,0);
 // Another tech's number can be changed.
 const other=walkAll(out.TechEditor({tech:techs[1],isNew:false,users:null,taken:{},onCancel(){},onSave:async()=>{}})).find(node=>node.type===PhoneInput);
 assert.equal(other.props.disabled,false);other.props.onValueChange('+16235550198');assert.equal(state.length,1);
});
