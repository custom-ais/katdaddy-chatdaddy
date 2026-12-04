// BOB's deterministic booking conversation.
//
// Flow (Assistant Instructions & Rules Manual + Master Workflow Playbook, Oct 30 2026):
//   four starting paths → one question per message, each reply opening with a short
//   acknowledgment → recommendation with final calculated prices (base + gas / pedestal /
//   stacked) → package selection → service address and coverage → Transparent Pricing Promise
//   → "Accept" → contact details (name → email → phone → SMS consent → notes, collected by the page)
//   → phone verification → live Jobber times → final approval → booked in Jobber.
//
// Business rules (rulebook / saved September policy) that stay in force:
//   • a gas smell stops everything. Smoke or fire gets the safety alert (evacuate, 911, unplug only
//     if safe, don't use the dryer) and waits until the customer says everyone is safe; then it
//     carries on down the emergency path. Overheating, shutting off mid-cycle, running hot
//     or a burning smell is explained as a significant airflow restriction (don't use the dryer
//     until it's cleaned; Ultimate See-It-Clean suggested) and the booking carries on
//   • a repair-first visit starts with an assessment; repairs are quoted separately
//   • cleaning + a possible problem is offered Cleaning + Assessment ($239 for a 1-story home), added
//     only on a yes; just the cleaning stays available: if damage keeps the technician from cleaning,
//     the visit becomes an assessment instead; if the cleaning can still be done, an assessment for an
//     upgrade, reroute or minor damage can be added on site at the add-on price ($60)
//   • commercial jobs are never booked online: a chat from the commercial side of the website, or one
//     where the customer says it's for a business, HOA, apartments or another multi-unit property,
//     only collects contact details and needs for the team (the server refuses every booking step)
//   • appliance problems, complaints and "talk to a person" go to the team
//   • facts already given are reused, "Not sure" is accepted, and a question asked mid-booking
//     is answered before returning to the unfinished step
//
// The AI layer (server/assistant.mjs) only translates free text into the commands and
// facts below; every decision about price and booking happens here or on the server.

import { DEFAULT_CONFIG, money, serviceQuote, areaFor, bundleAssessmentCents } from "./domain.mjs";
import { SERVICE_CATALOG, PACKAGES, TIERS, MORE, fromPrice, homeVariant, noDryerNeedsPremium, NO_DRYERFLEX, RECENT_SERVICE_DISCOUNT_CENTS, upsellSettings, upsellPoints, bundleSavings } from "./catalog.mjs";
import { restrictionScore, restrictionLevel } from "./airflow.mjs";
import { formatUsPhone } from "./phone-display.mjs";

/** Emergencies go to the office by phone (Settings → business phone, else this number). */
export const OFFICE_PHONE = "6232941826";
export const officePhone = (config) => formatUsPhone(String(config?.phone || "").replace(/\D/g, "").length >= 10 ? config.phone : OFFICE_PHONE);

export const initialSession = () => ({
  v: 3,
  stage: "welcome",
  intent: null, // cleaning | repair | emergency | nest
  route: null, // cleaning | assessment | bundle
  package: null,
  suggested: null,
  serviceAccepted: false,
  offered: false,
  bundleAccepted: false,
  bundleDeclined: false,
  pending: null,
  property: {},
  concerns: [],
  concernSkipped: false,
  symptomConflict: null, // { tries } while BOB is waiting for a typed clarification
  help: false, // "Help Me Choose Package" path
  repairScope: null, // the repair issue picked first on the repair path
  safeConfirmed: false, // emergency path: the customer said everyone is safe
  dryerHot: null, // emergency path: was the dryer running or hot?
  dryerOffConfirmed: false,
  concernDescribed: false,
  otherFor: null, // which question an "Other" answer belongs to, while BOB asks for a description
  notes: [], // the customer's own descriptions for "Other" answers
  safety: null,
  explained: [],
  addOns: {},
  zip: "",
  serviceAddress: null, // collected when the customer chooses a service
  travelAccepted: false, // just outside the area: the customer chose to continue with the travel charge
  travelDeclined: false,
  contact: { name: "", phone: "", email: "", address: "", city: "", notes: "", smsConsent: false },
  history: [],
  options: [],
});

/** Welcome cards, in the office's order. The engine accepts them as typed text too. */
export const WELCOME = ["Book a Cleaning", "Repairs, Reroutes & Upgrades", "Emergency", "Pest / Nest Removal", "Something Else"];
const [CLEANING_START, REPAIR_START] = WELCOME;
/** Starting-path names, including earlier button labels that may still be typed or sent by the AI layer. */
const START = {
  "book a cleaning": "cleaning",
  "repairs, reroutes & upgrades": "repair",
  "repairs, reroutes and upgrades": "repair",
  "something else": "other",
  "help me choose a cleaning": "help",
  emergency: "emergency",
  "emergency clog / overheating": "emergency", // earlier button label
  "standard vent cleaning": "cleaning",
  "dryer vent cleaning": "cleaning",
  "help me choose package": "help",
  "help me choose": "help",
  "repair / reroute / assessment": "repair",
  "repair / reroute / upgrade": "repair",
  "pest / nest removal": "nest",
  "ask a question (faqs)": "faq",
};
/** Every starting-path name the engine accepts, for the chat server's exact-button shortcut. */
export const START_LABELS = Object.keys(START);
export const GREETING = "👋 Hi! Welcome to Dryer Vent Squad West Valley! I'm your AI Booking & Diagnostic Assistant.\n\nHow can I help restore your dryer exhaust system today?";

export const QUESTIONS = {
  serviceAddress: { text: "What's the street address for this service? Include the city or ZIP code so I can check coverage before we look at appointment times.", options: [] },
  zip: { text: "What's the five-digit ZIP code for the service address?", options: [] },
  hasDryer: { text: "Do you currently have a dryer installed at the location, or do you only need the exhaust duct line serviced?", options: ["Have Dryer Installed", "No Dryer Present (Duct Only)"] },
  recentService: { text: "Has your dryer been purchased or serviced in the last 90 days?", options: ["Yes", "No", "Not sure"] },
  // A 2-story home is asked which floor the laundry is on next (laundryFloor).
  stories: { text: "Is your home a 1-story or 2-story residence?", options: ["1-Story Home", "2-Story Home", "Not sure"] },
  laundryFloor: { text: "Is the laundry room on the 1st floor or the 2nd floor?", options: ["1st Floor", "2nd Floor", "Not sure"] },
  power: { text: "Is your dryer gas or electric?", options: ["Electric Dryer", "Gas Dryer", "I don't know", "Other"], info: ["gas_electric", "why_we_ask"] },
  mount: { text: "Is your dryer standard, on a fixed pedestal, or stacked with a washer?", options: ["Standard Floor Setup", "Fixed Pedestal", "Stacked Washer/Dryer", "I don't know", "Other"], info: ["why_we_ask"] },
  symptoms: {
    text: "How is the dryer performing right now? Select all that apply.",
    options: ["Dries in one normal cycle", "Takes about 2 cycles", "Takes 3 or more cycles", "Clothes are still damp after multiple cycles", "Dryer is overheating or shutting off", "It's showing an airflow error code", "Other / not sure"],
    multi: true,
  },
  symptomClarify: { text: "Those answers don't match. How many drying cycles does it usually take? Please type it out in your own words.", options: [] },
  animals: { text: "Have you noticed any visible signs of animals around the vent?", options: ["Yes, signs of animals", "No signs", "I don't know", "Other"] },
  concern: { text: "Please describe the issue in a sentence or two. For example: the duct came apart in the attic, or the roof cap is crushed.", options: ["Skip"] },
  // Emergency path: make sure everyone is safe (911 for smoke, fire or gas), the dryer is off, then
  // the office takes it by phone. DVS is a vent company, not an emergency service: BOB never talks
  // about dispatching or emergency equipment, and emergencies aren't booked online.
  safeNow: { text: "First, is everyone safe right now, with no smoke, fire or gas smell?", options: ["Yes, everyone is safe", "There's smoke or fire", "I smell gas"] },
  safetyCheck: { text: "Is your dryer currently running or heating?", options: ["Yes, it's still running / hot", "No, it's turned off now"] },
  powerOff: { text: "⚠️ Please stop the dryer immediately if you can safely do so. I'll stay right here. Let me know once it's off.", options: ["Dryer is off now"] },
  triage: {
    text: "Let's pinpoint what we're dealing with. What's happening with the dryer? (Select all that apply)",
    options: ["Overheating or shutting off", "Showing an error code (D80 / D90 / D95)", "Little or no airflow outside", "Taking multiple cycles to dry", "Possible nest or blockage", "Burning smell", "Other / something else"],
    multi: true,
  },
  // Repair path
  repairScope: { text: "What specific issue are you experiencing with your vent system?", options: ["Broken Vent Cap / Exterior Damage", "Disconnected Duct in Wall/Attic", "Bird / Pest Infestation", "Need Duct Rerouted", "Other Repair Issue"] },
  repairPerf: { text: "How is the dryer working right now?", options: ["Working Normal", "Takes more than 1 cycle", "Not working", "I don't know"] },
  // Any "Other" answer
  otherDetail: { text: "Could you briefly describe it in your own words?", options: [] },
};
/** What the setup fees cover, said the same way everywhere BOB mentions them. */
export const SETUP_WHY = {
  gas: "we shut off the gas, safely disconnect the dryer, reconnect it after cleaning, and perform a gas leak test before we leave",
  stacked: "we move stacked units with air sleds, so the washer and dryer slide out safely and go back into place",
  pedestal: "the raised dryer is heavier to handle, so moving the dryer and pedestal out together without tipping, reaching the vent connection, and setting everything back securely takes extra time and care",
};
const SETUP_KEY = { "Gas Appliance Safety Procedure": "gas", "Stacked Washer/Dryer Setup": "stacked", "Fixed Pedestal Setup": "pedestal" };

/** Help Me Choose asks performance first, with the playbook's wording. */
const HELP_SYMPTOMS = { text: "To match you with the right service level, how is your dryer currently performing?", options: ["Dries in 1 normal cycle", "Takes 2+ cycles to dry", "Overheating / Error Code", "Just moved in / Preventative"] };
/** With no dryer installed, the performance question asks about the last dryer on that vent. */
const NO_DRYER_SYMPTOMS = "Since there's no dryer there now, how was the last dryer on this vent performing? Select all that apply.";
/** Questions that offer "Other", and how the description is labeled for the technician. */
const OTHER_LABELS = { power: "Gas or electric", mount: "Dryer setup", symptoms: "Dryer performance", animals: "Signs of animals", triage: "What's happening", repairScope: "Repair issue" };

/** Property values the AI layer may fill in (anything else is ignored). */
export const FACT_VALUES = {
  hasDryer: ["Yes", "No", "Not sure"],
  recentService: ["Yes", "No", "Not sure"],
  stories: ["1-story", "2-story", "Not sure"],
  laundryFloor: ["1st floor", "2nd floor", "Not sure"],
  power: ["Electric", "Gas", "Not sure"],
  mount: ["Standard", "Pedestal", "Stacked", "Not sure"],
  exit: ["Roof", "Wall", "Not sure"],
  animals: ["Yes", "No", "Not sure"],
};
export const SYMPTOMS = ["normal", "two", "three", "overheat", "error", "not_working"];

const normalize = (t) => String(t || "").toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, " ").trim();

// Smoke or fire: safety first, then — only once the customer says everyone is safe — the booking.
export const FIRE_SAFE = "Everyone is safe & fire/smoke is handled";
/** The rules engine's reply when it has no approved answer; the conversational layer may replace it. */
export const UNANSWERED = "I don't have a verified answer to that yet. I can send the question to the team, or we can keep going with your booking.";
const NO_UPSELL = new Set(["emergency", "nest", "restoration"]);
export const AFTER_HOURS_BUTTON = "Check after-hours availability";
const AFTER_HOURS_YES = /^(?:yes,? )?(?:please )?check (?:our |your |the )?after[- ]hours(?: availability)?[.!]?$/;
/** Asking for something sooner than the offered times, once the service is chosen. */
export function asksForSooner(text, s) {
  if (!s?.serviceAccepted && !["contact", "verify", "slots"].includes(s?.stage)) return false;
  const t = String(text || "").toLowerCase().replace(/[’‘]/g, "'");
  return /\b(?:sooner|earlier|anything (?:today|tonight|this evening)|today|tonight|this evening|asap|as soon as possible|right away|after[- ]hours|on[- ]call|first available)\b/.test(t) && !/\b(?:later|next week)\b/.test(t);
}
/** Same-day isn't promised: it depends on whether a technician can get there today. */
export const EMERGENCY_PENDING = "**Emergency Same-Day Clog Relief** depends on availability. If you're interested, we'll check whether a technician can get to you today, and nothing is booked until we confirm.";
/** The reply when the customer doesn't know an answer: it's fine, and the technician checks it on site. */
export const NOTED = "That's okay. I'll make a note, and your technician will double-check it when they get there.";
// The answer each question records, so "Not sure" can be recognized when acknowledging it.
const ANSWER_FIELD = { hasDryer: "hasDryer", recentService: "recentService", stories: "stories", laundryFloor: "laundryFloor", power: "power", mount: "mount", animals: "animals", repairPerf: "dryerWorking" };
/** True when the question pending in `before` is now recorded as "Not sure" in `after`. */
export function answeredUnsure(before, after) {
  const field = ANSWER_FIELD[before?.pending];
  return Boolean(field) && before.property?.[field] !== "Not sure" && after?.property?.[field] === "Not sure";
}
const FIRE_ALERT =
  "⚠️ **SAFETY ALERT:** If there is active smoke or fire, please prioritize your safety immediately!\n\n" +
  "1. **Evacuate the area** if needed and call **911** or your local fire department right away.\n" +
  "2. If it is completely safe to do so, unplug the dryer or switch off the circuit breaker.\n" +
  "3. **Do not** attempt to use the dryer again.\n\n" +
  "Please let me know once everyone is safe and the emergency is handled.";
const SAFE_AGAIN = /^(?:yes[,.!]? *)?(?:everyone(?:'s| is) (?:safe|ok(?:ay)?|fine)|we(?:'re| are) (?:all )?(?:safe|ok(?:ay)?|fine)|all safe|(?:the )?fire(?:'s| is) out|(?:the )?(?:fire|smoke)(?:'s| is) (?:gone|handled|out)|it'?s (?:out|handled|under control)|(?:it'?s )?all handled|handled)\b/;
const FIRE_NOTE = "Customer reported smoke or fire; they confirmed everyone is safe and it's handled. Inspect before the dryer is used again.";
const ACCEPT = /^(?:accept(?: & continue| and continue)?|book this service|book (?:the )?assessment|book it|yes(?:,? please)?|yep|yeah|sure|sounds good|ok(?:ay)?|let'?s do it|continue with (?:this|it))[.!]?$/;
const ACCEPT_BUNDLE = /^(?:yes|yeah|yep|sure|please|sounds good|okay|ok|both|cleaning (?:\+|and|&) assessment|include (?:it|the assessment|assessment)|schedule both|add (?:the )?assessment|book (?:both|it)|yes[, ]+(?:include (?:the )?assessment|both|please|cleaning (?:\+|and|&) assessment))[.!]?$/;
const NO = /^(no|nope|no thanks|not now|decline|just (?:the )?cleaning|cleaning only|skip assessment)[.!]?$/;
const PRICE = /\b(how much|price|prices|pricing|cost|costs|charge|total|quote|\$239|239|\$248|248|half off|50% off)\b/;
const QUESTION = /^(how|what|when|where|why|who|can|could|do|does|is|are|will|would|should|tell me|explain|if)\b/;
const CLEAN = /\b(clean(?:ing)?|cleaned|maintenance|annual|routine)\b/;
const REPAIR = /\b(repair|fix|replac\w*|rerout\w*|disconnect\w*|crush\w*|damag\w*|came (?:apart|off)|fallen|fell off|broken|loose|hole|leak\w*|install\w*|upgrade)\b/;
const VENT = /\b(vent|duct|hose|connection|outlet|termination|roof cap|dryerbox|dryerjack|line)\b/;
const NEG_REPAIR = /\b(no|not|without|don't need|do not need)\s+(?:any |a |an )?(?:repairs?|damage|assessment|problem|issue|replacement)\b/;
const NO_CLEAN = /\b(no cleaning|not cleaning|don't (?:need|want) (?:a |the )?cleaning|do not (?:need|want) (?:a |the )?cleaning|cancel (?:the )?cleaning|assessment (?:only|instead)|just (?:the |an? )?assessment|only (?:an? )?assessment)\b/;
const NEST = /\b(nests?|birds?|rodents?|pests?|critters?|squirrels?|mouse|mice|rats?|chirping)\b/;
const URGENT = /\b(emergency|urgent|urgently|asap|same[- ]day|right away|today|completely (?:clogged|blocked)|totally (?:clogged|blocked)|fully (?:clogged|blocked))\b/;
const CLOG = /\b(clog\w*|blocked|blockage|no airflow|lint (?:buildup|build-up))\b/;
// "I don't know" in the ways people type it: "idk", "i dont know", "honestly not sure", "no clue lol".
const UNKNOWN = /^(?:(?:um+|uh+|hmm+|honestly|actually|sorry|oh)[,.]? )*(?:i(?:'m| am)? )?(?:(?:really |honestly |actually )?(?:don'?t|do not)(?: really)? know|dunno|idk|not (?:really |totally |100% |quite )?sure|unsure|unknown|no idea|i have no idea|no clue|not certain|beats me)(?: (?:to be honest|tbh|honestly|lol|sorry|either))?[.!?]*$/;
const PICKS = [
  ["premium", /^premium(?: 1-2-3)?\b/],
  ["ultimate", /^ultimate(?: see-it-clean| protection)?\b/], // "Ultimate Protection" until Dec 4 2026
  ["inspection", /^(?:dryer vent )?(?:safety )?inspection\b|^safety inspection\b/],
  ["premium", /^(?:essential|performance)\b/], // earlier package names
  ["ultimate", /^total(?: system)?\b/],
  ["express", /^(?:book )?express\b/],
  ["postservice", /^post-?service\b/],
  ["nest", /^nest(?: removal)?\b/],
  ["restoration", /^(?:full system )?restoration\b|^full system restoration\b/],
  ["emergency", /^(?:book )?emergency(?: same-day)?(?: ·|$| clog relief)/],
];

// Heat building up in the dryer: overheating, shutting off mid-cycle, running hot, a burning smell.
// "Not heating" is the opposite (an appliance problem), so a negated "heating up" doesn't count.
const HEAT_SOURCE_PATTERNS = {
  heat: /\b(?:overheat\w*|hot to (?:the )?touch|(?<!not |n't |no )heating up|gets? (?:really |very |too |super |way too )?hot|getting (?:really |very |too |super )?hot|running hot|runs hot|too hot)\b/,
  shutoff: /\b(?:shutting (?:itself )?off|shuts (?:itself )?off(?: mid)?|shut(?:ting|s)? down mid)\b/,
  burning: /\b(?:burning smell|smell(?:s|ing)? (?:like )?(?:something(?: is)? |it'?s |it is )?burn(?:ing|t)|smells? hot|hot smell)\b/,
};
const HEAT = new RegExp(Object.values(HEAT_SOURCE_PATTERNS).map((pattern) => pattern.source).join("|"));

// A resolved past problem is distinct from the current performance question's answer.
const PERFORMANCE_SUBJECT = String.raw`(?:(?:it|my dryer|the dryer)(?:'s| is)? )?`;
const NORMAL_PERFORMANCE = String.raw`(?:works? normally|working normally|dries normally)`;
const NORMAL_NOW = new RegExp(String.raw`^(?:now ${PERFORMANCE_SUBJECT}${NORMAL_PERFORMANCE}|${PERFORMANCE_SUBJECT}(?:now ${NORMAL_PERFORMANCE}|${NORMAL_PERFORMANCE} now))\b`);
const PAST_PERFORMANCE = /\b(?:used to|was|were|previously|last (?:night|week|month|year)|had been)\b/;
const CURRENT_PROBLEM = /\b(?:still|currently|keeps?|is|are|has|have|shows|overheats|shuts)\b/;
function currentPerformanceText(text) {
  // Keep the entire current clause and anything after it, including a new problem.
  const transitions = [...text.matchAll(/\b(?:but|and) /g)];
  for (const transition of transitions.reverse()) {
    const current = text.slice(transition.index + transition[0].length);
    const earlier = text.slice(0, transition.index);
    const activeHeatClause = earlier.split(/,|\band\b/).some((clause) => HEAT.test(clause) && !PAST_PERFORMANCE.test(clause));
    // Normal drying can coexist with an active error or shutoff. Only discard an
    // explicitly historical description, never a current/still-active problem.
    if (NORMAL_NOW.test(current) && PAST_PERFORMANCE.test(earlier) && !CURRENT_PROBLEM.test(earlier) && !activeHeatClause) return current;
  }
  return text;
}
const URGENT_SYMPTOM_PHRASE = String.raw`(?:overheat\w*|shut(?:ting|s)? (?:itself )?off|(?:airflow )?error codes?|airflow error|d80|d90|d95)`;
const SYMPTOM_NEGATION = String.raw`(?:no longer|no|not|without|isn't|doesn't|don't|never)(?: (?:showing|displaying|having|have|show|display))?(?: any| an?| the)?`;
// "No error codes and overheating" still reports heat; only an "or" list shares negation.
const NEGATED_SYMPTOMS = new RegExp(String.raw`\b${SYMPTOM_NEGATION} ${URGENT_SYMPTOM_PHRASE}(?: or ${URGENT_SYMPTOM_PHRASE})*`, "g");
const NEGATED_BURNING = /\b(?:no|not|without)(?: a| any)? (?:burning smell|hot smell)\b|\b(?:do not|don't|cannot|can't) smell(?: like)? burn(?:ing|t)\b/g;
const withoutNegatedSymptoms = (text) => currentPerformanceText(text).replace(NEGATED_SYMPTOMS, "").replace(NEGATED_BURNING, "");
const heatSourcesIn = (text) => Object.entries(HEAT_SOURCE_PATTERNS).filter(([, pattern]) => pattern.test(text)).map(([source]) => source);
const reportedHeatSources = (session) => {
  const known = (Array.isArray(session.heatSources) ? session.heatSources : []).filter((source) => source === "unknown" || Object.hasOwn(HEAT_SOURCE_PATTERNS, source));
  if (known.length) return known;
  if (session.property.triage?.includes("Overheating or shutting off")) return ["heat", "shutoff"];
  // Old conversations recorded only a coarse "overheat" fact, without its source.
  return session.heatSign || session.property.symptoms?.includes("overheat") ? ["unknown"] : [];
};
function rememberHeatSources(session, text) {
  const actual = text.replace(NEGATED_SYMPTOMS, "").replace(NEGATED_BURNING, "");
  session.heatSources = [...new Set([...reportedHeatSources(session), ...heatSourcesIn(actual)])];
}

export function detectSafety(text) {
  const t = normalize(text);
  if (/^(?:what|how|can|does|is|do|why)\b/.test(t) && /\b(?:prevent|risk|cause|what if|what should|what do|mean)\b/.test(t) && !/(?:my|our|there is|i smell)/.test(t)) return null;
  // Remove only the negated symptoms before filtering negative clauses, retaining
  // a positive problem later in the same clause ("I have no error codes and overheating").
  const clauses = t.replace(NEGATED_SYMPTOMS, "").split(/[.;]|\bbut\b/).filter((c) => !/^\s*(?:there is |there's |i have |we have )?(?:no |not |without |isn't |aren't |don't smell |do not smell )/.test(c));
  const actual = clauses
    .join(" ")
    .replace(/\b(?:i |we )?(?:do not|don't|cannot|can't) (?:smell|see) (?:any )?(?:gas|smoke|flames)\b/g, "")
    .replace(/\b(?:no|not|without) (?:a |any )?(?:gas (?:smell|odor|odour|leak)|smoke|flames|burning smell|overheating)\b/g, "");
  if (/\b(gas (?:smell|odor|odour|leak)|smell(?:ing)? (?:natural )?gas|smells like (?:natural )?gas|rotten eggs)\b/.test(actual)) return "gas";
  if (/\b(smell(?:ing)? smoke|smoke (?:in|from|around)|full of smoke|smoke (?:coming|is coming)|(?:see|seeing|there is|there's) smoke|smoking|on fire|flames|fire (?:in|coming|behind)|dryer (?:has |is )?smoke)\b/.test(actual)) return "fire";
  if (HEAT.test(withoutNegatedSymptoms(actual))) return "stop";
  return null;
}

/** Words that make a job commercial. "Apartment" alone is a resident's home, so it isn't here. */
export const COMMERCIAL = /\b(?:commercial|hoas?|apartments|apartment (?:complex|complexes|building|buildings|community|communities)|multi-?units?|multi-?family|property manag\w*|laundromats?|coin laundr\w*)\b/;
/** BOB's opening on the commercial side of the website, and its answer once a chat turns commercial. */
export const COMMERCIAL_WELCOME = "Hi! I'm BOB with Dryer Vent Squad West Valley. Commercial jobs are quoted and scheduled by our team, so I don't book them online. Fill in the form below with your contact details and what you need: the type of property, how many units or dryers, and any problems you've noticed. Someone from our team will contact you.";
export const COMMERCIAL_SWITCH = "Thanks for letting me know. Commercial jobs (businesses, HOAs, apartment and multi-unit properties, laundromats) are quoted and scheduled by our team, so I can't book them online. Fill in the form below with your contact details and what you need, and someone from Dryer Vent Squad will contact you.";
export const COMMERCIAL_NOTED = "Got it, I've added that to your conversation for the team. When you're ready, send the form below with your contact details and someone from our team will contact you.";

export function classify(text, session = initialSession()) {
  const t = normalize(text), s = detectSafety(t);
  if (s === "gas" || s === "fire") return { route: "emergency", safety: s };
  if (COMMERCIAL.test(t)) return { route: "commercial" };
  if (/\b(?:kitchen ventilation|kitchen exhaust|chimney|hvac|air ducts)\b/.test(t)) return { route: "review" };
  if (/\b(?:human|person|(?:talk|speak|chat) (?:to|with) (?:someone|somebody)|(?:have|get) (?:someone|somebody) (?:to )?call|someone (?:to )?call me|representative|callback|call me|call back|talk to (?:the )?team|complaint|warranty|refund|reschedule|cancel (?:my |the )?(?:appointment|booking))\b/.test(t)) return { route: "review" };
  if (/\b(dryer|machine|appliance)\b/.test(t) && /\b(won't (?:turn on|start|spin|heat)|will not (?:turn on|start|spin|heat)|not (?:turning on|starting|spinning|heating)|motor|drum|control board|dryer is broken|broken dryer|repair my dryer)\b/.test(t) && !VENT.test(t)) return { route: "appliance" };
  if (NO_CLEAN.test(t)) return { route: "assessment", explicitSwitch: true };
  if (NEST.test(t)) return { route: "nest_offer" };
  if (URGENT.test(t) && !/\b(?:can you (?:come|get here)|available|availability|open)\b.*\btoday\b/.test(t)) return { route: "emergency_offer" };
  if (CLOG.test(t) && !REPAIR.test(t)) return { route: "clog_offer" };
  if (/^(?:do|can|could) you (?:also )?(?:do |handle )?(?:repairs?|repair (?:dryer )?vents|fix (?:dryer )?vents)[?!.]*$/.test(t)) return { route: null, faq: "repair" };
  const wantsCleaning = CLEAN.test(t) && !(/\b(?:recently|already|just|last (?:week|month)|after|had it|was|been)\s+(?:had (?:it|the vent) )?cleaned\b/.test(t) && !/(?:need|want|schedule|book).*clean/.test(t));
  const setupOnly = /^(?:i |we )?(?:have (?:a |an )?|there is )?(?:no dryer|(?:a |an )?(?:gas|electric|stacked|standard) dryer|dryer (?:is |is not |not )?installed)[.!]?$/.test(t);
  const repair = REPAIR.test(t) && !NEG_REPAIR.test(t) && !setupOnly;
  const assessment = /\b(?:assessment|evaluate|evaluation|recurr\w*)\b/.test(t) || /\bcheck (?:the |my |our )?(?:connection|roof (?:vent|outlet)|outlet)\b/.test(t);
  if (wantsCleaning && session.route === "assessment" && /\b(?:also|too|both|with|add)\b/.test(t)) return { route: "bundle_offer", safety: s };
  if ((repair || assessment) && wantsCleaning) return { route: "bundle_offer", safety: s };
  if ((repair || assessment) && session.intent === "cleaning" && !NO_CLEAN.test(t)) return { route: "bundle_offer", safety: s };
  if (repair || assessment) return { route: "assessment", safety: s };
  if (wantsCleaning) return { route: "cleaning", safety: s };
  if (s === "stop") return { route: session.route || "cleaning", safety: s }; // heat: a restriction to clean, with a warning
  if (/\b(takes? (?:too )?long|two cycles|2 cycles|multiple cycles|still damp|airflow error|d80|d90|error code)\b/.test(t)) return { route: session.route || "clarify" };
  return { route: null };
}

// ---- property facts ------------------------------------------------------------------

function parseField(key, t) {
  switch (key) {
    case "hasDryer":
      if (/^(?:have dryer|yes|yep|yeah|i have (?:a |one)|dryer is installed|it's installed)/.test(t)) return "Yes";
      if (/^(?:no dryer|no|nope|just the vent|vent only|not installed)/.test(t)) return "No";
      return null;
    case "recentService": {
      if (/^(?:yes|yep|yeah)\b/.test(t)) return "Yes";
      if (/^(?:no|nope|never|no signs)\b/.test(t)) return "No";
      // "Purchased or serviced in the last 90 days?" answered with a time: within about 3 months is yes.
      const n = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, few: 3, couple: 2, several: 4 };
      const m = t.match(/\b(\d+|an?|one|two|three|four|five|six|few|couple|several)\s*(?:of\s*)?(days?|weeks?|wks?|months?|mos?|years?|yrs?)\b/);
      if (m) {
        const count = /^\d+$/.test(m[1]) ? Number(m[1]) : n[m[1]] ?? 1;
        const unit = m[2][0];
        return unit === "y" || (unit === "m" && count > 3) ? "No" : "Yes";
      }
      if (/\b(?:last (?:week|month)|this (?:week|month)|recently|just (?:got|bought|installed|serviced))\b/.test(t)) return "Yes";
      if (/\b(?:last year|long time|ages|years ago|not (?:recently|that i know)|don't think so|do not think so)\b/.test(t)) return "No";
      return null;
    }
    case "animals":
      if (/^(?:yes|yep|yeah)\b/.test(t)) return "Yes";
      if (/^(?:no|nope|never|no signs)\b/.test(t)) return "No";
      return null;
    case "stories":
      if (/\b(?:1|one|single)[- ]?stor(?:y|ey)\b/.test(t)) return "1-story";
      if (/\b(?:2|two)[- ]?stor(?:y|ey)\b/.test(t)) return "2-story";
      return null;
    case "laundryFloor":
      if (/\b(?:1st|first) floor|downstairs|ground floor\b/.test(t)) return "1st floor";
      if (/\b(?:2nd|second) floor|upstairs\b/.test(t)) return "2nd floor";
      return null;
    case "power":
      if (/\belectric\b/.test(t) && !/\b(?:not|no) electric\b/.test(t)) return "Electric";
      if (/\bgas\b/.test(t) && !/\b(?:not|no) gas\b/.test(t)) return "Gas";
      return null;
    case "mount":
      if (/\b(?:not stacked|standard|side[- ]by[- ]side|regular)\b/.test(t)) return "Standard";
      if (/\bstacked\b/.test(t)) return "Stacked";
      if (/\bpedestal\b/.test(t)) return "Pedestal";
      return null;
    case "exit":
      if (/\broof\b/.test(t)) return "Roof";
      if (/\b(?:side wall|wall)\b/.test(t)) return "Wall";
      return null;
    default:
      return null;
  }
}

export function parseSymptoms(t) {
  t = currentPerformanceText(t);
  const out = [];
  // Negated current problems must not grant urgent routing to routine maintenance.
  const actual = withoutNegatedSymptoms(t);
  if (/\b(?:one normal cycle|normal cycle|dries (?:fine|normally|in one)|(?:works?|working) normal(?:ly)?|no problems?|just moved in|preventa?tive)\b/.test(t) || /(?<!than )\b(?:one|1) (?:normal )?cycle\b/.test(t)) out.push("normal");
  if (/\b(?:about 2 cycles|2 cycles|2\+ cycles|two cycles|more than one(?: cycle| time| load| try)?|takes (?:a )?(?:bit )?longer)\b/.test(t)) out.push("two");
  if (/\b(?:3 or more|three or more|3 cycles|three cycles|3\+|multiple cycles|forever|still damp)\b/.test(t)) out.push("three");
  if (HEAT.test(actual)) out.push("overheat");
  if (/\b(?:error codes?|airflow error|d80|d90|d95|check vent)\b/.test(actual)) out.push("error");
  if (/\b(?:not working|stopped working|no longer (?:works|working)|does(?:n't| not) work|won't work)\b(?! (?:normally|normal|well|properly))/.test(t) && !/\b(?:not|never|hasn't|haven't) (?:stopped working|not working)\b/.test(t)) out.push("not_working");
  return out;
}

/** Only one drying-cycle answer can be true: one normal cycle, about two, or three or more. */
export function cycleConflict(found) {
  return found.filter((x) => ["normal", "two", "three"].includes(x)).length > 1;
}

const URGENT_SYMPTOMS = new Set(["not_working", "overheat", "error"]);
const keepReportedProblems = (previous, next) => [...new Set([...next, ...(Array.isArray(previous) ? previous : []).filter((symptom) => URGENT_SYMPTOMS.has(symptom))])];
const ERROR_SYMPTOM = /\b(?:error codes?|airflow error|d80|d90|d95|check vent)\b/;
const STOPPED_WORKING = /\b(?:not working|stopped working|no longer (?:works|working)|does(?:n't| not) work|won't work)\b/;
// A full affirmative clause is required: "never works normally" is not a recovery.
const WORKING_NORMALLY = /^(?:(?:correction|actually)[:,]? )?(?:now )?(?:(?:it|my dryer|the dryer)(?:'s| is)? )?(?:now )?(?:works|working) normal(?:ly)?(?: now| again)?[.!]*$/;
const statesWorkingNormally = (text) => text.split(/[.;,]|\b(?:but|and)\b/).some((clause) => WORKING_NORMALLY.test(clause.trim()));
const TRIAGE_SYMPTOMS = { "Overheating or shutting off": "overheat", "Showing an error code (D80 / D90 / D95)": "error" };

/** Correct only the problems explicitly denied/resolved, across their intake mirrors. */
export function correctReportedProblems(text, session) {
  text = normalize(text);
  if (QUESTION.test(text) || /\b(?:what if|if i|if we|would it|suppose)\b/.test(text)) return;
  if (!["evaluating", "offer", "details", "bundle_offer", "contact", "verify", "slots", "approval"].includes(session.stage)) return;
  const current = currentPerformanceText(text);
  const positive = new Set(parseSymptoms(text));
  const denied = [...text.matchAll(NEGATED_SYMPTOMS), ...text.matchAll(NEGATED_BURNING)].map((match) => match[0]).join(" ");
  const resolved = current !== text ? text.slice(0, text.length - current.length) : "";
  const clear = new Set();
  const activeHeat = new Set(heatSourcesIn(withoutNegatedSymptoms(current).replace(NEGATED_BURNING, "")));
  const resolvedHeat = new Set(heatSourcesIn(denied + " " + resolved).filter((source) => !activeHeat.has(source)));
  const knownHeat = reportedHeatSources(session);
  const remainingHeat = knownHeat.filter((source) => source === "unknown" ? !Object.keys(HEAT_SOURCE_PATTERNS).every((kind) => resolvedHeat.has(kind)) : !resolvedHeat.has(source));
  if (remainingHeat.length < knownHeat.length) {
    session.heatSources = remainingHeat;
    if (!remainingHeat.length && !activeHeat.size) clear.add("overheat");
  }
  if (ERROR_SYMPTOM.test(denied + " " + resolved) && !positive.has("error")) clear.add("error");
  if ((STOPPED_WORKING.test(resolved) || statesWorkingNormally(current)) && !positive.has("not_working")) clear.add("not_working");
  if (!clear.size) return;
  const property = session.property;
  if (clear.has("overheat")) session.heatSign = false;
  if (clear.has("not_working") && property.dryerWorking === "Not working") property.dryerWorking = "Working normally";
  if (Array.isArray(property.symptoms)) property.symptoms = property.symptoms.filter((symptom) => !clear.has(symptom));
  if (Array.isArray(property.triage)) property.triage = property.triage.filter((answer) => !clear.has(TRIAGE_SYMPTOMS[answer]));
}

function learnSymptoms(t, s, clarifying) {
  const found = [...new Set(parseSymptoms(t))];
  const tries = s.symptomConflict?.tries || 1;
  const settle = (list) => {
    s.property.symptoms = keepReportedProblems(s.property.symptoms, list);
    s.symptomConflict = null;
  };
  // Contradictory answers are never guessed at: BOB asks for the answer in the customer's own words.
  if (cycleConflict(found)) {
    if (clarifying && tries >= 2) return settle([]);
    s.symptomConflict = { tries: clarifying ? tries + 1 : 1 };
    s.pending = "symptomClarify";
    return;
  }
  if (found.length) return settle(found);
  if (UNKNOWN.test(t)) return settle([]);
  if (clarifying) {
    if (tries >= 2) return settle([]); // unclear twice: recorded as not sure, the technician checks on site
    s.symptomConflict = { tries: tries + 1 };
  }
}

/** Learn property facts from what the customer said. Questions and hypotheticals teach nothing. */
function learn(text, s) {
  const t = normalize(text), p = s.property;
  // A real question or a hypothetical teaches nothing; a tentative answer with a trailing "?"
  // ("maybe 3 years ago?", "gas?") is still an answer.
  const hypothetical = QUESTION.test(t) || /\b(?:what if|if i|if we|would it|suppose)\b/.test(t);
  if (!hypothetical) correctReportedProblems(t, s);
  if (s.pending && QUESTIONS[s.pending] && !hypothetical) {
    const key = s.pending;
    // "Other" on any question: note it, then ask for a short description in the next message.
    const other = OTHER_LABELS[key] && /(?:^|,\s*)other\b/.test(t);
    const askOther = () => {
      s.otherFor = key;
      s.pending = "otherDetail";
    };
    if (key === "zip" || key === "serviceAddress") {
      // A five-digit house number at the start of a street address isn't the ZIP.
      const m = key === "zip" ? t.match(/\b(\d{5})\b/) : t.match(/\b(\d{5})(?:-\d{4})?(?:,? (?:usa|united states))?$/);
      if (m) {
        if (s.zip !== m[1]) s.travelAccepted = false;
        s.zip = m[1];
      }
      if (m && key === "serviceAddress" && /^\s*\d+\s+\S/.test(text)) {
        const [street, city = ""] = String(text).split(",").map((x) => x.trim());
        s.serviceAddress = { street, city: /^\d|\baz\b/i.test(city) ? "" : city, zip: m[1], state: "", formatted: String(text).trim() };
      }
    } else if (key === "otherDetail") {
      if (t.length >= 2 && !UNKNOWN.test(t)) {
        const note = String(text).trim().slice(0, 500);
        if (["symptoms", "triage"].includes(s.otherFor)) {
          const found = parseSymptoms(t);
          if (found.length) p.symptoms = [...new Set([...(p.symptoms || []), ...found])];
        }
        if (s.otherFor === "repairScope") {
          s.concerns.push(note);
          s.concernDescribed = true;
        } else s.notes.push(`${OTHER_LABELS[s.otherFor] || "Other"}: ${note}`);
      }
      if (t.length >= 2) s.otherFor = null;
    } else if (key === "symptoms" || key === "symptomClarify") {
      learnSymptoms(t, s, key === "symptomClarify");
      if (other && key === "symptoms") {
        if (!Array.isArray(p.symptoms) && !s.symptomConflict) p.symptoms = [];
        if (!s.symptomConflict) askOther();
      }
    } else if (key === "triage") {
      const picked = String(text).split(/,\s*/).map((x) => x.trim()).filter((x) => QUESTIONS.triage.options.some((o) => normalize(o) === normalize(x)));
      if (picked.length || t.length >= 3) {
        p.triage = picked.length ? picked : [String(text).slice(0, 200)];
        const found = parseSymptoms(t).filter((x) => x !== "normal");
        if (found.length && !Array.isArray(p.symptoms)) p.symptoms = [...new Set(found)];
        if (/possible nest/.test(t)) p.animals = "Yes";
        if (other) askOther();
      }
    } else if (key === "safeNow") {
      // Smoke, fire or gas never get here: they're caught first and get the 911 instructions.
      if (/^(?:yes|yep|yeah|we(?:'re| are) (?:all )?(?:safe|ok(?:ay)?|fine)|everyone(?:'s| is) (?:safe|ok(?:ay)?|fine)|all safe|safe|no(?: smoke| fire| gas)?)\b/.test(t)) s.safeConfirmed = true;
    } else if (key === "safetyCheck") {
      if (/^(?:yes|it's still running|still running|running|hot)\b/.test(t)) s.dryerHot = true;
      else if (/^(?:no|it's (?:turned )?off|turned off|off)\b/.test(t)) {
        s.dryerHot = false;
        s.dryerOffConfirmed = true;
      }
    } else if (key === "powerOff") {
      if (/\b(?:off|unplugged|done|yes|ok(?:ay)?)\b/.test(t)) s.dryerOffConfirmed = true;
    } else if (key === "repairScope") {
      const option = QUESTIONS.repairScope.options.find((o) => normalize(o) === t);
      if (other || /^other\b/.test(t)) {
        s.repairScope = "Other";
        askOther();
      } else if (option) {
        s.repairScope = option;
        if (!/bird|pest/i.test(option)) s.concerns.push(option);
      } else if (t.length >= 8 && !ACCEPT.test(t) && !PICKS.some(([, re]) => re.test(t))) {
        // They described it in their own words.
        s.repairScope = "Described";
        s.concerns.push(String(text).slice(0, 500));
        s.concernDescribed = true;
      }
    } else if (key === "repairPerf") {
      if (/^working normal/.test(t)) p.dryerWorking = "Working normally";
      else if (/more than (?:1|one) cycle|cycles?/.test(t)) p.dryerWorking = "Takes more than 1 cycle";
      else if (/not working|won't|doesn't work/.test(t)) p.dryerWorking = "Not working";
      else if (UNKNOWN.test(t)) p.dryerWorking = "Not sure";
    } else if (key === "concern") {
      if (/^skip$/.test(t)) s.concernSkipped = true;
      else if (t.length >= 3 && !PICKS.some(([, re]) => re.test(t)) && !START[t]) {
        s.concerns.push(String(text).slice(0, 500));
        s.concernDescribed = true;
      }
    } else if (other) {
      p[key] = "Not sure";
      askOther();
    } else if (UNKNOWN.test(t) || /^not sure\b/.test(t)) {
      p[key] = "Not sure";
    } else {
      const v = parseField(key, t);
      if (v) p[key] = v;
    }
  }
  if (hypothetical) return;
  // Volunteered details ("2-story with a gas dryer upstairs").
  for (const key of ["stories", "laundryFloor", "power", "mount"]) {
    if (p[key] && p[key] !== "Not sure") continue;
    const v = parseField(key, t);
    if (v && (key !== "power" || !detectSafety(t))) p[key] = v;
  }
  if (!p.hasDryer && /\b(?:no dryer|don't have a dryer|do not have a dryer|dryer (?:was )?removed|dryer is not installed|vent only|just the vent)\b/.test(t)) p.hasDryer = "No";
  else if (!p.hasDryer && /\b(?:have (?:a |an )?(?:gas |electric )?dryer|dryer installed|have dryer|my dryer)\b/.test(t)) p.hasDryer = "Yes";
  if (!p.exit && /\b(?:roof vent|(?:exits?|goes|vents?|comes|runs?)\b[\w' ]{0,20}\b(?:through|out|on|up|to) (?:the |our |my )?roof|through the roof|on the roof|out the roof)\b/.test(t)) p.exit = "Roof";
  if (!p.exit && /\b(?:side wall|wall vent|(?:exits?|goes|vents?|comes|runs?)\b[\w' ]{0,20}\b(?:through|out) (?:the |a |our )?(?:side |outside |exterior )?wall|side of the house|out the wall)\b/.test(t)) p.exit = "Wall";
  if (!s.zip) {
    const m = t.match(/\b(?:zip(?: code)?|in|at)\s*:?\s*(\d{5})\b/) || (s.pending === "zip" ? t.match(/\b(\d{5})\b/) : null);
    if (m) s.zip = m[1];
  }
}

/** Apply facts from the AI layer, keeping only allowed values. */
export function applyFacts(session, facts = {}) {
  const p = session.property;
  for (const [key, values] of Object.entries(FACT_VALUES)) {
    if (values.includes(facts[key])) p[key] = facts[key];
  }
  if (Array.isArray(facts.symptoms)) {
    const list = [...new Set(facts.symptoms.filter((x) => SYMPTOMS.includes(x)))];
    if (cycleConflict(list)) {
      session.symptomConflict = { tries: 1 };
      session.pending = "symptomClarify";
    } else if (list.length) {
      p.symptoms = keepReportedProblems(p.symptoms, list);
      session.symptomConflict = null;
    }
  }
  if (typeof facts.zip === "string" && /^\d{5}$/.test(facts.zip)) session.zip = facts.zip;
  if (typeof facts.concern === "string" && facts.concern.trim().length >= 3 && !session.concerns.includes(facts.concern.trim())) {
    session.concerns.push(facts.concern.trim().slice(0, 500));
  }
  return session;
}

// ---- the conversation -----------------------------------------------------------------

const hasDryer = (s) => s.property.hasDryer !== "No";
const twoStory = (s) => s.property.stories === "2-story";

/** Which questions apply, in order, for this visit (rules manual §3–4, playbook §3–7). */
export function questionOrder(s) {
  const p = s.property;
  if (!s.intent) return [];
  const layout = ["stories", twoStory(s) && "laundryFloor"];
  if (s.intent === "cleaning") {
    const help = s.help;
    return [
      help && !s.package && "symptoms", // Help Me Choose starts with performance
      "hasDryer",
      hasDryer(s) && "recentService",
      ...layout,
      hasDryer(s) && "power",
      hasDryer(s) && "mount",
      // asked with or without a dryer: a vent with no dryer on it can still be badly clogged
      !help && !s.package && "symptoms",
      !["nest", "restoration"].includes(s.package) && "animals",
    ].filter(Boolean);
  }
  if (s.intent === "repair") {
    return [!s.concernDescribed && "repairScope", ...layout, "power", "mount", "repairPerf", "concern"].filter(Boolean);
  }
  if (s.intent === "emergency") {
    // Safety only: then BOB gives the office's number (see callOffice).
    return ["safeNow", "safetyCheck", s.dryerHot && "powerOff"].filter(Boolean);
  }
  // nest: what price and access depend on
  return ["hasDryer", ...layout, hasDryer(s) && "power"].filter(Boolean);
}

const answered = (s, key) => {
  switch (key) {
    case "zip":
      return Boolean(s.zip);
    case "serviceAddress":
      return Boolean(s.zip && s.serviceAddress?.street);
    case "concern":
      return s.concernDescribed || s.concernSkipped;
    case "symptoms":
      return Array.isArray(s.property.symptoms);
    case "triage":
      return Array.isArray(s.property.triage);
    case "safeNow":
      return s.safeConfirmed;
    case "safetyCheck":
      return s.dryerHot != null;
    case "powerOff":
      return s.dryerOffConfirmed;
    case "repairScope":
      return s.repairScope != null;
    case "repairPerf":
      return s.property.dryerWorking != null;
    default:
      return s.property[key] != null;
  }
};

/**
 * The recommended See-It-Clean package from everything the customer told us.
 * Premium 1-2-3 is the standard pick. Ultimate See-It-Clean when drying shows a significant restriction
 * (3+ cycles, still damp, or an airflow error code), for a stacked or pedestal setup (its DryerFlex upgrade fixes a
 * crushed transition hose), or when 2-cycle drying comes with a vent
 * that's overdue for cleaning or a stacked/pedestal setup that crushes the transition hose.
 */
export function recommendTier(p = {}) {
  const sym = p.symptoms || [];
  const severe = sym.includes("three") || sym.includes("error") || sym.includes("overheat");
  const slow = sym.includes("two");
  const fresh = p.recentService === "Yes"; // a new or just-serviced dryer that still dries slowly points to the vent
  const tight = ["Stacked", "Pedestal"].includes(p.mount);
  return severe || tight || (slow && fresh) ? "ultimate" : "premium";
}

/** Estimated drying efficiency from cycles: 2 cycles ≈ 50%, 3 or more ≈ 33% or less. */
export function dryingEfficiency(p = {}) {
  const sym = p.symptoms || [];
  if (sym.includes("three")) return { percent: "about 33% or less", times: "three times or more" };
  if (sym.includes("two")) return { percent: "about 50%", times: "about twice" };
  return null;
}

/**
 * Averages behind the savings estimate: DOE / ENERGY STAR assume about 283 dryer loads a year (5.4 a
 * week), a typical cycle is about 45 minutes and 2.5 kWh, and EIA puts Arizona's average residential
 * electricity price at about 15¢ per kWh (2026). Rounded down where in doubt.
 */
export const SAVINGS_AVERAGES = Object.freeze({ loadsPerWeek: 5, minutesPerCycle: 45, kwhPerCycle: 2.5, centsPerKwh: 15 });

/**
 * What a clear vent could save, from how many cycles a load takes now: the extra cycles times average
 * laundry, cycle length and Arizona electric rates. Gas dryers get the time only, since gas prices vary
 * too much to estimate honestly. Null when loads already dry in one cycle or the cycles aren't known.
 */
export function savingsEstimate(p = {}, a = SAVINGS_AVERAGES) {
  const sym = p.symptoms || [];
  const extra = p.hasDryer === "No" ? 0 : sym.includes("three") ? 2 : sym.includes("two") ? 1 : 0;
  if (!extra) return null;
  const cyclesPerWeek = a.loadsPerWeek * extra;
  const hoursPerWeek = Math.round(((cyclesPerWeek * a.minutesPerCycle) / 60) * 2) / 2;
  const hoursPerYear = Math.round((cyclesPerWeek * 52 * a.minutesPerCycle) / 60 / 5) * 5;
  const gas = p.power === "Gas";
  const dollarsPerYear = gas ? null : Math.round((cyclesPerWeek * 52 * a.kwhPerCycle * a.centsPerKwh) / 100 / 5) * 5;
  const hours = `${hoursPerWeek} hour${hoursPerWeek === 1 ? "" : "s"}`;
  const sentence = gas
    ? `A clear vent could save you about ${hours} of drying a week.`
    : `A clear vent could save you about $${dollarsPerYear} a year and ${hours} of drying a week.`;
  const basis =
    `Estimate based on averages: ${a.loadsPerWeek} loads a week and ${a.minutesPerCycle}-minute cycles` +
    (gas ? "." : `, about ${a.kwhPerCycle} kWh per cycle at ${a.centsPerKwh}¢ per kWh (typical Arizona rate)${p.power === "Electric" ? "" : ", for an electric dryer"}.`) +
    " Your savings depend on your dryer and how much laundry you do.";
  return { extraCyclesPerLoad: extra, hoursPerWeek, hoursPerYear, dollarsPerYear, gas, sentence, basis };
}

/** The airflow analysis shown under the prices: estimate, causes, energy cost, and why this package. */
export function airflowAnalysis(p = {}, recommended = recommendTier(p)) {
  const sym = p.symptoms || [];
  const eff = dryingEfficiency(p);
  const parts = [];
  const paragraphs = [];
  if (sym.includes("three")) parts.push(`Taking 3 or more cycles means each load takes ${eff.times} as long to dry, so your dryer is likely running at ${eff.percent} efficiency. That usually points to a significant airflow restriction in the vent line.`);
  else if (sym.includes("two")) parts.push(`Taking about 2 cycles means each load takes ${eff.times} as long to dry, so your dryer is likely running at ${eff.percent} efficiency, a sign of a moderate airflow restriction.`);
  else if (Array.isArray(p.symptoms) && sym.includes("normal") && !sym.includes("overheat")) parts.push("Drying in one normal cycle suggests airflow is in good shape for now.");
  if (sym.includes("overheat")) parts.push("Overheating or shutting off mid-cycle means hot air isn't venting properly, so heat is building up in the dryer, a sign of a significant airflow restriction. Please don't use the dryer until the dryer and vent have been cleaned.");
  if (sym.includes("error")) parts.push("The airflow error code means the dryer itself is detecting restricted airflow.");
  const slowOrWorse = sym.includes("two") || sym.includes("three") || sym.includes("error") || sym.includes("overheat");
  if (p.recentService === "Yes" && slowOrWorse) parts.push("Since the dryer was purchased or serviced in the last 90 days, the slow drying most likely comes from the vent, not the dryer.");
  if (p.hasDryer === "No") parts.push("Even with no dryer connected, lint left in the line stays there, so the vent may still be clogged.");
  if (p.mount === "Stacked" || p.mount === "Pedestal") parts.push(`With a ${p.mount === "Stacked" ? "stacked" : "pedestal"} setup, the transition hose behind the dryer is often kinked or crushed, which the DryerFlex hose upgrade fixes.`);
  if (p.power === "Gas") parts.push("Gas dryers also get our Gas Appliance Safety Procedure: a safe disconnect and reconnect, plus a gas leak test before we leave.");
  paragraphs.push(parts.splice(0).join(" "));
  const save = savingsEstimate(p);
  parts.push(
    eff
      ? `At ${eff.percent} efficiency you're paying for ${eff.times} the drying time on every load. Restoring airflow brings that back down and saves energy and wear on the dryer.${save ? ` ${save.sentence}` : ""}`
      : sym.includes("overheat")
        ? "Restoring airflow lets the hot air escape again, so the dryer runs cooler and safer."
        : "A clear vent keeps drying times short, which saves energy and wear on the dryer.",
  );
  parts.push(
    recommended === "ultimate"
      ? "That's why I recommend **Ultimate See-It-Clean**: it adds exterior termination cleanout and a DryerFlex transition upgrade to restore full airflow, plus an airflow check at the outlet after cleaning, with a 3-year parts and labor warranty."
      : "That's why I recommend **Premium 1-2-3 See-It-Clean**: a full-path cleaning from the appliance to the termination, with live camera proof before and after.",
  );
  parts.push("Symptoms aren't a diagnosis, and this airflow reading is an estimate based on your answers.");
  const [energy, ...why] = parts;
  return [...paragraphs, energy, why.join(" ")].filter(Boolean).join("\n\n");
}

/**
 * Estimated airflow restriction (0–100) for the gauge, from the customer's answers.
 * Cycles set the base (1 cycle ≈ clear, 2 ≈ half efficiency, 3+ ≈ severe); an error code,
 * an overdue cleaning and a stacked/pedestal setup push it up.
 */
export function airflowEstimate(p = {}) {
  const score = restrictionScore(p);
  const level = restrictionLevel(score);
  const eff = dryingEfficiency(p);
  return {
    score,
    level,
    headline: level === "clear" ? "Airflow looks clear" : level === "restricted" ? "Airflow looks restricted" : "Airflow looks severely restricted",
    efficiency: eff ? `Estimated drying efficiency: ${eff.percent}` : "",
  };
}

/** The answers that shaped the estimate, as short labels for the gauge. */
export function airflowFactors(p = {}) {
  const sym = p.symptoms || [];
  const f = [];
  if (sym.includes("three")) f.push("Takes 3 or more cycles");
  else if (sym.includes("two")) f.push("Takes about 2 cycles");
  else if (sym.includes("normal")) f.push("Dries in one normal cycle");
  if (sym.includes("overheat")) f.push("Overheating or shutting off");
  if (sym.includes("error")) f.push("Airflow error code");
  if (sym.includes("not_working")) f.push("Dryer is not working");
  if (p.recentService === "Yes") f.push("Dryer new or serviced in the last 90 days");
  if (p.hasDryer === "No") f.push("No dryer connected now");
  if (p.mount === "Stacked") f.push("Stacked setup: transition hose often crushed");
  if (p.mount === "Pedestal") f.push("Fixed pedestal: transition hose often crushed");
  if (p.power === "Gas") f.push("Gas dryer: disconnect, reconnect & leak test");
  return f;
}

/** Two sentences under the gauge: what the answers suggest, and why BOB's pick fits. */
export function airflowSummary(p = {}, recommended = recommendTier(p)) {
  const sym = p.symptoms || [];
  const eff = dryingEfficiency(p);
  const severe = sym.includes("three") || sym.includes("error") || sym.includes("overheat");
  const finding = sym.includes("overheat")
    ? "Overheating or shutting off means heat is building up from a significant airflow restriction, so please don't use the dryer until it's cleaned."
    : eff
      ? `Each load is taking ${eff.times} as long to dry, so your dryer is likely running at ${eff.percent} efficiency, and you're paying for that extra drying time on every load.`
      : sym.includes("error")
        ? "Your dryer is reporting restricted airflow with an error code."
        : "Drying in one normal cycle suggests airflow is in good shape for now.";
  // Why this package: the reason in their answers, then what the package does about it.
  const reason = recommended !== "ultimate" ? ""
    : severe ? "A restriction that significant usually means lint is packed deep in the line and at the exterior cap."
    : ["Stacked", "Pedestal"].includes(p.mount) ? `With a ${p.mount === "Stacked" ? "stacked" : "pedestal"} setup, the transition hose behind the dryer is often kinked or crushed.`
    : p.recentService === "Yes" && sym.includes("two") ? "Since the dryer is new or just serviced, the slow drying is coming from the vent, not the dryer."
    : "";
  const pitch = recommended === "ultimate"
    ? "That's why I recommend **Ultimate See-It-Clean**, our most comprehensive package: it cleans the full path, clears the exterior termination, replaces the transition hose with a crush-resistant DryerFlex, and checks the airflow at the outlet, backed by a 3-year parts and labor warranty. If a complete clog or nest has to be removed, you get $50 off that removal."
    : eff || sym.includes("error")
      ? "I recommend **Premium 1-2-3 See-It-Clean**: a full-path cleaning from the dryer to the outside, with live camera footage before and after so you can see the airflow come back."
      : "I recommend **Premium 1-2-3 See-It-Clean** to keep it that way: a full-path cleaning with live camera footage before and after.";
  return [finding, reason, pitch].filter(Boolean).join(" ");
}

/** What each step up adds, for comparisons. */
const UPGRADES = {
  ultimate: "exterior termination cleanout, an airflow check at the outlet after cleaning, a DryerFlex transition upgrade, before-and-after photos, a 3-year parts and labor warranty, and a 4-pack of wool dryer balls",
  restoration: "sanitation fogging, a DryerFlex transition hose upgrade, a full system reset, and a set of four wool dryer lint balls",
};

export function turn(text, current, config = DEFAULT_CONFIG, faqs = [], opts = {}) {
  const s = structuredClone(current || initialSession());
  if (!s.v) Object.assign(s, { ...initialSession(), ...s, v: 3 });
  const t = normalize(text);
  const services = config.services || SERVICE_CATALOG;
  const priced = Boolean(config.pricesAcknowledged);
  const approvedFaqs = (faqs || []).filter((f) => f && f.status !== "draft");
  s.history = [...(s.history || []).slice(-39), { role: "user", text: String(text).slice(0, 2000) }];

  let ack = "", warn = "", unresolved = false;
  // What happens if a cleaning-only visit finds a problem: damage that prevents the cleaning turns the
  // visit into an assessment; otherwise the assessment can be added to the cleaning at the add-on price.
  const SWITCH_PROMISE = priced
    ? `If damage keeps us from cleaning when we arrive, we'll switch your visit to an assessment (${money(config.assessmentPriceCents ?? 11900)}) instead. If we can still clean, you can add an assessment for an upgrade, reroute, or minor damage for just ${money(bundleAssessmentCents(config))}.`
    : "If damage keeps us from cleaning when we arrive, we'll switch your visit to an assessment instead. If we can still clean, you can add an assessment for an upgrade, reroute, or minor damage at the lower add-on price.";
  const respond = (reply, options = [], extra = {}) => {
    // The parts let the conversational layer replace the short acknowledgement with its own
    // reply while the warning and the required body (question, offer, summary) stay as written.
    // Three unresolved turns in a row: offer the team, once in words and from then on as a button.
    s.unresolved = unresolved ? (s.unresolved || 0) + 1 : 0;
    if (s.unresolved >= 3 && !options.includes("Request a callback")) {
      options = [...options, "Request a callback"];
      if (s.unresolved === 3) reply = `${reply}\n\nIf it's easier, the team can call you instead.`;
    }
    const parts = { ack, warn, body: reply };
    // A card replaces the message text on screen, so it carries the acknowledgement and any warning.
    if (extra.card && (ack || warn)) extra = { ...extra, card: { ...extra.card, intro: [ack, warn].filter(Boolean).join("\n\n") } };
    reply = [ack, warn, reply].filter(Boolean).join("\n\n");
    ack = "";
    warn = "";
    s.history.push({ role: "assistant", text: reply, ...(extra.card ? { card: extra.card } : {}) });
    s.options = options;
    return { session: s, reply, options, ...extra, parts };
  };

  // -- copy helpers --------------------------------------------------------------------
  const explain = (route) => {
    if (s.explained.includes(route)) return "";
    s.explained.push(route);
    // Office-written descriptions may name a price; until prices are approved, those sentences are left out.
    const said = (text) => (priced ? String(text || "") : String(text || "").replace(/[^.\n]*\$\d[^.\n]*\.?[ \t]*/g, "").replace(/\n{3,}/g, "\n\n").trim());
    if (route === "cleaning") return said(config.cleaningProcess) + "\n\n";
    if (route === "assessment") return said(config.assessmentProcess) + "\n\n";
    return said(config.cleaningProcess) + " " + said(config.assessmentProcess) + "\n\n";
  };
  const quoteFor = (family) => serviceQuote(s.route === "bundle" && TIERS.includes(family) ? "bundle" : "cleaning", config, { package: family, property: s.property, addOns: s.addOns });
  /** Cleaning + Assessment price: the home's Premium 1-2-3 (or chosen tier) plus the assessment add-on.
   * Before the home size is known, the 1-story price is quoted. Gas, pedestal and stacked fees are
   * added in the final summary like any cleaning. */
  const bundlePrice = () => {
    const family = TIERS.includes(s.package) ? s.package : "premium";
    const known = s.property.stories != null;
    const home = known ? { stories: s.property.stories, laundryFloor: s.property.laundryFloor } : { stories: "1-story" };
    try {
      const amount = money(serviceQuote("bundle", config, { package: family, property: home }).priceCents);
      return known ? amount : `${amount} for a 1-story home`;
    } catch {
      return "";
    }
  };
  const exact = (family) => {
    try {
      const q = quoteFor(family);
      return q.lineItems[0].cents;
    } catch {
      return fromPrice(services, family);
    }
  };
  /** Final calculated price: base package plus gas, pedestal and stacked surcharges. */
  const totalOf = (family) => {
    try {
      return quoteFor(family).priceCents;
    } catch {
      return fromPrice(services, family);
    }
  };
  const variantKnown = () => homeVariant(s.property).certain;
  // Before the home questions, sized packages show their lowest ("from") price.
  const sized = (family) => ["premium", "ultimate", "inspection", "express", "postservice"].includes(family) && s.property.stories == null;
  const amountOf = (family) => (sized(family) ? `${money(fromPrice(services, family) ?? 0)}+` : money(totalOf(family) ?? 0));
  const priceOf = (family) => (priced ? amountOf(family) : "");
  const label = (family) => {
    const amount = priceOf(family);
    return amount ? `${PACKAGES[family].label} · ${amount}` : PACKAGES[family].label;
  };
  const offerLabel = (family, star) => (TIERS.includes(family) ? selectLabel(family, star) : label(family));
  const selectLabel = (family, star) => {
    const amount = priceOf(family);
    return `Select ${PACKAGES[family].label}${star ? " ⭐" : ""}${amount ? ` (${amount})` : ""}`;
  };
  const line = (family, star) =>
    `• **${PACKAGES[family].short}${priced ? ` — ${sized(family) ? "from " + money(fromPrice(services, family) ?? 0) : money(totalOf(family) ?? 0)}` : ""}**${star ? " ⭐ Suggested" : ""}: ${PACKAGES[family].pitch}.`;
  /** One package as a card: final price, length, what's included, and the button text. */
  const pickCard = (family, recommended) => {
    let q = null;
    try {
      q = quoteFor(family);
    } catch {}
    const item = services.find((x) => x.family === family && x.active !== false);
    const [summary] = (q?.lineItems[0]?.description || item?.description || PACKAGES[family].pitch).replace(/\s*—.*$/, "").split(/\.\s+/);
    const bullets = summary
      .replace(/\.$/, "")
      .split(/,\s*(?:(?:and|plus)\s+)?|\s+plus\s+/i)
      .filter((x) => x.trim().length > 2)
      .filter((x) => !(s.property.hasDryer === "No" && /lint screen|dryer cavity|dryer drum/i.test(x)))
      .map((x) => x.trim().replace(/^./, (c) => c.toUpperCase()));
    return {
      family,
      name: PACKAGES[family].short,
      price: priced ? (sized(family) ? `from ${money(fromPrice(services, family) ?? 0)}` : money(totalOf(family) ?? 0)) : "",
      minutes: q && !sized(family) ? q.durationMins : null,
      includes: priced && q && !sized(family) ? q.lineItems.slice(1).map((l) => `${l.name} ${money(l.cents)}`) : [],
      bullets,
      option: offerLabel(family, recommended),
      recommended: Boolean(recommended),
      badge: PACKAGES[family].badge || "",
    };
  };
  /** Which surcharges a price already includes, e.g. "the $49 Gas Appliance Safety Procedure". */
  const feesNote = (family) => {
    if (!priced) return "";
    let extras = [];
    try {
      extras = quoteFor(family).lineItems.slice(1);
    } catch {}
    if (!extras.length) return "";
    const names = extras.map((l) => `the ${money(l.cents)} ${l.name}`);
    return `\n\nPrices include ${names.length > 1 ? names.slice(0, -1).join(", ") + " and " + names.at(-1) : names[0]}.`;
  };
  const unverified = "The team needs to verify the standalone service price before a price-confirmed appointment can be made.";
  const gasNote = () => feesNote(s.package || (s.offerFamilies || [])[0] || "premium");
  const homeLabel = () => {
    const { variant, certain } = homeVariant(s.property);
    if (!certain) return "";
    return variant === "1-story" ? " for a 1-story home" : variant === "2-story-upstairs" ? " for a 2-story home with upstairs laundry" : " for a 2-story home";
  };
  const needsApproval = (family) => (config.approvalServices || ["emergency"]).includes(family);

  const layoutPhrase = () => {
    const p = s.property;
    if (p.stories === "1-story") return "1-story home";
    if (p.stories === "2-story" && p.laundryFloor === "2nd floor") return "2-story home with second-floor laundry";
    if (p.stories === "2-story" && p.laundryFloor === "1st floor") return "2-story home with first-floor laundry";
    if (p.stories === "2-story") return "2-story home";
    return "";
  };
  const ackFor = (key) => {
    const p = s.property;
    // "I don't know" is a fine answer: say so, and the technician checks it on site.
    if (p[ANSWER_FIELD[key]] === "Not sure" || (key === "stories" && p.laundryFloor === "Not sure")) return NOTED;
    if ((key === "symptoms" || key === "symptomClarify") && !(p.symptoms || []).length) return NOTED;
    switch (key) {
      case "zip":
        return `Thanks, ZIP ${s.zip}.`;
      case "serviceAddress":
        // Only good news is acknowledged here; "just outside" and "not served" have their own replies.
        return answered(s, key) && areaFor(s.zip, config, s.serviceAddress.state, s.serviceAddress.drivingMiles, s.serviceAddress) === "in" ? inArea() : "";
      case "hasDryer":
        return p.hasDryer === "No" ? "Got it, duct line service only." : "Understood.";
      case "recentService":
        return p.recentService === "Yes" ? `Thanks, a new or recently serviced dryer.${priced ? ` That takes ${money(RECENT_SERVICE_DISCOUNT_CENTS)} off your cleaning.` : ""}` : "Thanks.";
      case "stories":
      case "laundryFloor":
        if (p.stories === "2-story" && p.laundryFloor === "2nd floor") return "Understood, second-floor laundry setup.";
        if (key === "stories" && p.stories === "2-story" && !p.laundryFloor) return "Got it, a 2-story home.";
        return layoutPhrase() ? `Got it, ${layoutPhrase()} setup.` : "Got it.";
      case "power":
        if (p.power === "Gas") {
          if (s.intent === "repair") return `Got it, a gas dryer line. If the dryer has to be moved, ${SETUP_WHY.gas}.`;
          const fee = feeLabel("gas").replace(/[ ()+]/g, "");
          return `Got it, a gas dryer line. ${fee ? `The ${fee} Gas Appliance Safety Procedure means` : "For gas dryers,"} ${SETUP_WHY.gas}.`;
        }
        return p.power === "Electric" ? "Understood, an electric dryer." : "";
      case "mount": {
        if (p.mount !== "Stacked" && p.mount !== "Pedestal") return "Got it.";
        const key = p.mount === "Stacked" ? "stacked" : "pedestal";
        const fee = s.intent === "cleaning" || TIERS.includes(s.package) ? feeLabel(key).replace(/[ ()+]/g, "") : "";
        const why = SETUP_WHY[key].replace(/^./, (c) => c.toUpperCase());
        return p.mount === "Stacked"
          ? `Got it, a stacked setup. ${fee ? `The ${fee} stacked setup fee covers moving it with air sleds, so the washer and dryer slide out safely and go back into place.` : `${why}.`}`
          : `Got it, a fixed pedestal. ${fee ? `The ${fee} pedestal fee covers the extra labor: ${SETUP_WHY.pedestal}.` : `${why}.`}`;
      }
      case "symptoms":
      case "symptomClarify":
        return "Thanks, that helps me match the right service.";
      case "animals":
        return p.animals === "Yes" ? "Got it, signs of animals at the vent." : p.animals === "No" ? "Good, no signs of animals." : "";
      case "safeNow":
        return "Good, I'm glad everyone is safe.";
      case "safetyCheck":
        return s.dryerHot ? "" : "Good. That reduces risk.";
      case "powerOff":
        return "Good. That reduces risk.";
      case "triage":
        return "Thanks, that tells us what we're dealing with.";
      case "repairScope":
      case "concern":
        return "Thanks for providing those details.";
      case "repairPerf":
        return "Understood.";
      case "otherDetail":
        return "Thanks for the details.";
      default:
        return "";
    }
  };

  // -- steps ---------------------------------------------------------------------------
  const feeLabel = (variant) => {
    const item = services.find((x) => x.family === "addon" && x.variant === variant && x.active !== false);
    return priced && item ? ` (+${money(item.priceCents)})` : "";
  };
  const optionsFor = (key) => {
    const q = QUESTIONS[key];
    // Setup fees aren't shown on the buttons: BOB explains a fee when the customer says it applies.
    return q.options;
  };
  const ask = (key) => {
    s.pending = key;
    s.stage = "evaluating";
    if (key === "symptoms" && s.help) return respond(HELP_SYMPTOMS.text, HELP_SYMPTOMS.options);
    if (key === "symptoms" && s.property.hasDryer === "No") return respond(NO_DRYER_SYMPTOMS, QUESTIONS.symptoms.options, { multi: true });
    if (key === "triage" && s.fireCleared) return respond("What was happening with the dryer before this occurred? (Select all that apply)", QUESTIONS.triage.options, { multi: true });
    const q = QUESTIONS[key];
    return respond(q.text, optionsFor(key), { ...(q.multi ? { multi: true } : {}), ...(q.info ? { info: q.info } : {}) });
  };

  const askSymptomClarify = () => {
    s.pending = "symptomClarify";
    s.stage = "evaluating";
    const again = (s.symptomConflict?.tries || 1) > 1;
    const lead = again
      ? "Sorry, I still can't tell which one is right."
      : "Those answers don't match: a dryer can't take one cycle and more than one cycle at the same time.";
    return respond(`${lead} Please type out how many cycles it usually takes, in your own words. For example: "it dries in one cycle" or "about two cycles".`, []);
  };

  const welcome = (lead = GREETING) => {
    s.stage = "welcome";
    s.pending = null;
    return respond(lead, WELCOME);
  };

  const tierOffer = (brief) => {
    const suggested = recommendTier(s.property);
    s.suggested = suggested;
    s.offerFamilies = TIERS;
    s.stage = "offer";
    const others = TIERS.filter((f) => f !== suggested);
    const options = [selectLabel(suggested, true), ...others.map((f) => selectLabel(f)), "Compare Packages", "More services"];
    const extra = { suggested: selectLabel(suggested, true) };
    if (brief) return respond("Which package would you like?", options, extra);
    const p = s.property;
    const fuel = p.power === "Gas" ? "a gas dryer" : p.power === "Electric" ? "an electric dryer" : "your dryer";
    const setup = p.mount === "Stacked" ? "stacked" : p.mount === "Pedestal" ? "fixed pedestal" : p.mount === "Standard" ? "standard" : "";
    const lead = `Based on your ${layoutPhrase() || "home"} with ${fuel}${setup ? ` in a ${setup} configuration` : ""}:`;
    const airflow = airflowEstimate(p);
    const analysis = airflowAnalysis(p, suggested).split("\n\n");
    const price = (f) => (priced ? ` — ${sized(f) ? "from " + money(fromPrice(services, f) ?? 0) : money(totalOf(f) ?? 0)}` : "");
    const pricing =
      `⭐ **BOB's pick for you: ${PACKAGES[suggested].short}${price(suggested)}**\n` +
      others.map((f) => `• **${PACKAGES[f].short}${price(f)}**: ${PACKAGES[f].pitch}.`).join("\n") +
      (priced ? (variantKnown() ? "" : "\n\nPrices shown are for a 2-story home with first-floor laundry; your technician confirms on site.") + feesNote(suggested) : `\n\n${unverified}`);
    const card = {
      kind: "recommendation",
      airflow: { ...airflow, factors: airflowFactors(p) },
      ...(savingsEstimate(p) ? { savings: savingsEstimate(p) } : {}),
      lead,
      summary: airflowSummary(p, suggested),
      question: "Which package would you like?",
      picks: [pickCard(suggested, true), ...others.map((f) => pickCard(f, false))],
      note: priced ? (variantKnown() ? "" : "Prices shown are for a 2-story home with first-floor laundry; your technician confirms on site.") : unverified,
    };
    // Rules manual §5: diagnosis and pricing are separate parts of the message (|||).
    const reply = `${airflow.headline}.${airflow.efficiency ? " " + airflow.efficiency + "." : ""}\n\n${lead}\n\n${analysis.join("\n\n")}\n|||\n${explain("cleaning")}${pricing}\n\nWhich package would you like?`;
    return respond(reply, options, { ...extra, info: ["pricing"], card });
  };

  const afterHoursFee = () => services.find((x) => x.family === "addon" && x.variant === "afterhours" && x.active !== false)?.priceCents ?? null;

  const specialOffer = (families, suggested, lead, brief, extraOptions = ["Ask a question"], { airflow = null, summary = "" } = {}) => {
    s.suggested = suggested;
    s.offerFamilies = families;
    s.stage = "offer";
    const options = [...families.map(label), ...extraOptions];
    if (brief) return respond("Which option would you like?", options, { suggested: label(suggested) });
    const list = families.map((f) => line(f, families.length > 1 && f === suggested)).join("\n");
    const card = { kind: "offer", lead, ...(airflow ? { airflow, summary: summary || lead } : {}), picks: families.map((f) => pickCard(f, families.length > 1 && f === suggested)), note: priced ? "" : unverified };
    return respond(`${lead}\n\n${list}${priced ? gasNote() : "\n\n" + unverified}`, options, { suggested: label(suggested), card });
  };

  const assessmentOffer = (brief) => {
    s.route = "assessment";
    s.stage = "offer";
    s.suggested = null;
    const options = ["Book Assessment", "Ask a Question"];
    if (brief) return respond("Would you like to book the assessment?", options);
    const q = serviceQuote("assessment", config);
    const credit = config.assessmentCredited === false ? "" : " It's credited 100% toward the repair when you hire us for the work.";
    const process = explain("assessment");
    // The office's description may already state the price and credit; don't say it twice.
    const statesPrice = priced && process.includes(money(q.priceCents));
    const price = !priced
      ? unverified
      : statesPrice
        ? "This is the assessment, not the repair. Any repair work is quoted separately for your approval."
        : `**Comprehensive Repair Assessment: ${money(q.priceCents)}.**${credit} This is the assessment, not the repair. Any repair work is quoted separately for your approval.`;
    return respond(`For a vent repair issue, we start with an assessment. ${process}${price}\n\nWould you like to book the assessment?`, options);
  };

  const bundleOffer = () => {
    s.stage = "bundle_offer";
    s.offered = true;
    s.pending = null;
    const price = priced ? bundlePrice() : "";
    return respond(
      `Since you'd like a cleaning but something may be broken, I'd suggest our **Cleaning + Assessment${price ? `: ${price}` : ""}**. In one visit we clean your vent and check the problem you mentioned, then explain any repair options. Repairs are quoted separately.\n\nPrefer to start with just the cleaning? That works too. ${SWITCH_PROMISE}`,
      ["Cleaning + Assessment", "Just the cleaning", "Ask a question"],
    );
  };

  const offer = (brief = false) => {
    if (s.intent === "repair") return assessmentOffer(brief);
    if (s.intent === "nest" || s.property.animals === "Yes") {
      return specialOffer(["nest", "restoration"], "nest", "Birds or pests in a vent need to be removed before the vent is cleaned.", brief);
    }
    if (s.property.hasDryer === "No") {
      // Shorter visit with no appliance to move, but a vent left clogged still adds difficulty (and time).
      const p = s.property;
      const known = Array.isArray(p.symptoms) && p.symptoms.length;
      const airflow = known ? { ...airflowEstimate(p), factors: airflowFactors(p) } : null;
      const eff = dryingEfficiency(p);
      const finding = eff ? `The last dryer on this vent was likely running at ${eff.percent} efficiency, so expect a heavier cleaning.` : "";
      if (noDryerNeedsPremium(p)) {
        // A badly restricted vent: the dryer-cleaning time in Premium goes into the vent instead.
        const pick = "With no dryer installed and a vent this restricted, I recommend our **Premium 1-2-3 See-It-Clean**. The time we'd normally spend cleaning the dryer goes into clearing the vent line instead, so there's room for a heavier cleaning. **Express Vent Cleaning** is the shorter, vent-only visit.";
        return specialOffer(["premium", "express"], "premium", finding ? `${finding} ${pick}` : pick, brief, ["Ask a question"], { airflow, summary: [finding, pick.split(". ").slice(0, 2).join(". ") + "."].filter(Boolean).join(" ") });
      }
      const lead = "With no dryer installed, the visit is our **Express Vent Cleaning**: vent only, so there's no appliance to move or disconnect.";
      return specialOffer(["express"], "express", finding ? `${finding} ${lead}` : lead, brief, ["Ask a question"], { airflow, summary: [finding, lead].filter(Boolean).join(" ") });
    }
    return tierOffer(brief);
  };

  const details = (brief = false) => {
    s.stage = "details";
    if (!(s.route === "bundle" && s.bundleAccepted && TIERS.includes(s.package))) s.route = "cleaning";
    s.pending = null;
    let q;
    try {
      q = quoteFor(s.package);
    } catch {
      s.package = null;
      return respond("That service isn't available online right now. You can choose another option or send the team a request.", ["Back to packages", "Request a callback"]);
    }
    // With no dryer, Ultimate's DryerFlex upgrade has nothing to connect to, so there's no tier comparison.
    const bundle = s.route === "bundle" && s.bundleAccepted;
    // Cleaning + Assessment is one simple choice: accept it, or switch to just the cleaning.
    const options = bundle
      ? ["Accept", "Just the cleaning", "Ask a question"]
      : ["Accept", ...(s.intent === "cleaning" && TIERS.includes(q.package) && s.property.hasDryer !== "No" ? ["Compare Packages"] : []), "Cancel package", "Ask a question"];
    const title = `**${q.name}${priced ? ` — ${money(q.priceCents)}` : ""}**`;
    if (brief) return respond(`Ready to continue with ${title}?`, options);
    const switched =
      s.package !== q.package
        ? q.package === "express"
          ? "Since no dryer is installed, this visit is our Express Vent Cleaning (vent only).\n\n"
          : s.property.hasDryer === "No"
            ? `With no dryer installed, this visit is our ${PACKAGES[q.package].short}: the time normally spent on the dryer goes into the vent.\n\n`
            : `Since a dryer is installed, this visit is our ${PACKAGES[q.package].short}.\n\n`
        : "";
    s.package = q.package;
    const [summary, ...fine] = q.lineItems[0].description.replace(/\s*—.*$/, "").split(/\.\s+/);
    const finePrint = fine.join(". ").replace(/\.?$/, ".");
    const noDryer = s.property.hasDryer === "No" && q.package !== "express";
    const bullets = summary
      .replace(/\.$/, "")
      .split(/,\s*(?:(?:and|plus)\s+)?|\s+plus\s+/i)
      .filter((x) => x.trim().length > 2)
      .filter((x) => !(noDryer && /lint screen|dryer cavity|dryer drum/i.test(x))) // nothing to clean without a dryer
      .map((x) => "• " + x.trim().replace(/^./, (c) => c.toUpperCase()))
      .join("\n") + (noDryer ? "\n\nWith no dryer installed, the time for the lint screen and dryer cavity goes into the vent line." : "") + (fine.length ? `\n\n${finePrint}` : "");
    const extras = q.lineItems.slice(1);
    // Each setup fee was explained when the customer mentioned it, so the summary just lists it.
    const total = priced
      ? extras.length
        ? `\n\n${q.lineItems.map((l) => `${l.name}: ${money(l.cents)}`).join("\n")}\n**Total: ${money(q.priceCents)}**`
        : ""
      : `\n\n${unverified}`;
    const note = q.priceNote && priced ? `\n\n${q.priceNote}` : "";
    const approval = q.package === "emergency" ? `\n\n${EMERGENCY_PENDING}` : needsApproval(q.package) ? "\n\nThis service needs approval from our team before it's confirmed." : "";
    return respond(`${switched}${title}\n${bullets}${total}${note}${approval}\n\n**Transparent Pricing Promise**\nMost dryer vent cleanings are completed at the package price selected.`, options, { info: ["pricing"] });
  };

  /**
   * The end-of-booking upsell, priced for this home and package: DryerFlex (promo), the sanitizing
   * fog, the deal for both, and the Ultimate upgrade for Premium. Null when prices aren't approved
   * or nothing applies, and the add-ons step falls back to its plain list.
   */
  const upsellFor = () => {
    if (!priced || !["cleaning", "bundle"].includes(s.route) || s.property.hasDryer === "No" || !s.package) return null;
    // No upgrades on emergency, nest or restoration visits; Ultimate gets only the sanitizing fog.
    if (NO_UPSELL.has(s.package) || s.intent === "emergency") return null;
    const find = (variant) => services.find((x) => x.family === "addon" && x.variant === variant && x.active !== false);
    // Wording and which offers show come from Settings → Upsells at checkout.
    const u = upsellSettings(config);
    const out = {};
    const df = find("dryerflex");
    if (u.dryerflexEnabled && df && !NO_DRYERFLEX.has(s.package)) {
      const was = u.dryerflexWasCents;
      out.dryerflex = {
        name: df.name, title: u.dryerflexTitle, description: df.description, cents: df.priceCents, badge: u.dryerflexBadge, points: upsellPoints(u.dryerflexPoints),
        ...(u.dryerflexLink ? { learnMore: u.dryerflexLink } : {}), ...(was > df.priceCents ? { wasCents: was } : {}),
      };
    }
    const fog = find("fogging");
    if (u.foggingEnabled && fog && s.package !== "restoration") out.fogging = { name: fog.name, title: u.foggingTitle, description: u.foggingDescription, cents: fog.priceCents };
    const deal = bundleSavings(config);
    if (out.dryerflex && out.fogging && deal > 0) out.bundleSavingsCents = Math.min(deal, out.fogging.cents);
    if (u.ultimateEnabled && s.package === "premium") {
      try {
        const now = quoteFor("premium"), up = quoteFor("ultimate");
        if (up.priceCents > now.priceCents) out.ultimate = { name: PACKAGES.ultimate.label, extraCents: up.priceCents - now.priceCents, pitch: u.ultimatePitch };
      } catch {}
    }
    return Object.keys(out).length ? out : null;
  };

  const contactStep = () => {
    s.stage = "contact";
    s.pending = null;
    s.upsell = upsellFor();
    let locked = "";
    try {
      const q = s.route === "assessment" ? serviceQuote("assessment", config) : quoteFor(s.package);
      const name = s.route === "assessment" ? "the Comprehensive Repair Assessment" : q.name;
      const fee = afterHoursFee();
      if (s.afterHours) {
        return respond(
          `Your after-hours request is ready: **${q.name}**${priced ? ` at **${money(q.priceCents)}**` : ""}${priced && fee ? `, plus the **${money(fee)}** after-hours premium` : ""}. Next I'll collect your details one at a time, then send it straight to our on-call technician. Nothing is booked until they confirm.`,
          [],
          { action: "contact" },
        );
      }
      locked = `I have locked in **${name}**${priced ? ` at **${money(q.priceCents)}**` : ""}. `;
    } catch {}
    return respond(
      `${locked}Next I'll collect your details one at a time, then show live openings on our schedule. Nothing is booked until you approve the final summary and get a confirmation.`,
      [],
      { action: "contact" },
    );
  };

  // -- service area: in, just outside (travel charge), or not served ------------------------------
  const inArea = () => ["driving_distance", "radius"].includes(config.serviceAreaMode) ? "Good news: your address is within our standard service area." : (s.serviceAddress?.city ? `Good news: ${s.serviceAddress.city} is in our service area.` : "Good news: you're in our service area.");
  const travelFee = () => (priced && config.travelZoneFeeCents > 0 ? ` of ${money(config.travelZoneFeeCents)}` : "");
  const travelOffer = () => {
    s.stage = "travel_offer";
    s.pending = null;
    return respond(
      `It looks like you're just outside our service area. We'd still be happy to service your home, but there would be an extra travel charge${travelFee()}. Would you like to continue with us, or find someone more local?`,
      ["Continue with travel charge", "Find someone more local"],
    );
  };
  const outOfArea = () => {
    s.stage = "out_of_area";
    s.pending = null;
    return respond("We're sorry, but unfortunately we don't currently service your area. Thank you for thinking of Dryer Vent Squad West Valley.", ["Check a different address"]);
  };
  const resetArea = () => {
    Object.assign(s, { zip: "", serviceAddress: null, travelAccepted: false, travelDeclined: false, stage: "evaluating" });
  };

  /**
   * Emergencies are handled by phone, not booked online: once everyone is safe and the dryer is off,
   * BOB gives the office's number (the page shows a call button). A regular cleaning stays one tap away.
   */
  const callOffice = (again = false) => {
    s.stage = "call_office";
    s.pending = null;
    s.serviceAccepted = false;
    const phone = officePhone(config);
    return respond(
      `${again ? "For an emergency, please call" : "Please call"} our office at **${phone}** so the team can help you right away. Keep the dryer off until it's been checked.\n\nIf it can wait for a regular appointment, you can book a cleaning here instead.`,
      [CLEANING_START],
      { action: "call_office", phone },
    );
  };

  /** Where the booking stands: the next unanswered question, the offer, the details, or contact. */
  const next = (brief = false) => {
    if (!s.intent) return welcome();
    // An "Other" answer gets a short description before anything else.
    if (s.otherFor) {
      if (s.pending === "otherDetail") return ask("otherDetail");
      s.otherFor = null;
    }
    // A contradictory symptom answer is clarified in the customer's own words before anything else.
    if (s.symptomConflict) {
      if (s.pending === "symptomClarify") return askSymptomClarify();
      s.symptomConflict = null;
    }
    // An open half-off assessment offer needs a yes or no before anything else.
    if (s.stage === "bundle_offer" && s.offered && !s.bundleAccepted && !s.bundleDeclined) return bundleOffer();
    const serviceChosen = Boolean(s.package || s.serviceAccepted);
    // A volunteered ZIP can be saved during intake. Check it when answering the address
    // question, or reuse a complete address when choosing another package.
    if (s.zip && (s.pending === "serviceAddress" || (serviceChosen && s.serviceAddress?.street))) {
      const area = areaFor(s.zip, config, s.serviceAddress?.state, s.serviceAddress?.drivingMiles, s.serviceAddress);
      if (area === "unknown") return ask("serviceAddress");
      if (area === "out") return outOfArea();
      if (area === "travel" && !s.travelAccepted) return travelOffer();
    }
    if (serviceChosen && !answered(s, "serviceAddress")) return ask("serviceAddress");
    const missing = questionOrder(s).find((k) => !answered(s, k));
    if (missing) return ask(missing);
    s.pending = null;
    if (s.intent === "emergency") return callOffice();
    if (s.serviceAccepted) return contactStep();
    if (s.package) return details(brief);
    return offer(brief);
  };

  /** An answer to a side question, then an offer to continue scheduling (playbook §9). */
  const resume = (lead, { faq = false } = {}) => {
    const body = faq ? `💡 I can answer that for you:\n\n${lead}` : lead;
    if (s.stage === "review") return respond(body, [], { action: "request" });
    if (["emergency", "confirmed"].includes(s.stage)) return respond(body, []);
    if (s.stage === "call_office") return respond(`${body}\n\nFor an emergency, please call our office at **${officePhone(config)}**.`, [CLEANING_START], { action: "call_office", phone: officePhone(config) });
    if (["contact", "verify", "slots", "approval"].includes(s.stage)) return respond(`${body}\n\nWhen you're ready, continue with the booking below.`, [], { action: "resume" });
    if (s.stage === "bundle_offer") {
      const price = priced ? bundlePrice() : "";
      return respond(`${body}\n\nWould you like the Cleaning + Assessment${price ? ` (${price})` : ""}, or just the cleaning?`, ["Cleaning + Assessment", "Just the cleaning"]);
    }
    return respond(`${body}\n\nWould you like to continue scheduling your service visit?`, ["Yes, let's schedule", "Ask another question"]);
  };

  const startIntent = (intent, { keepPackage = false, help = false } = {}) => {
    s.intent = intent;
    s.help = help;
    s.serviceAccepted = false;
    s.pending = null;
    if (!keepPackage) s.package = null;
    if (intent === "repair") s.route = "assessment";
    else if (s.route !== "bundle") s.route = "cleaning";
  };

  // -- safety first ----------------------------------------------------------------------
  const start = START[t];
  // After the smoke/fire alert, nothing moves until the customer says everyone is safe.
  if (s.stage === "emergency" && s.safety === "fire") {
    const stillDanger = detectSafety(t);
    if (t === normalize(FIRE_SAFE) || (SAFE_AGAIN.test(t) && stillDanger !== "fire" && stillDanger !== "gas")) {
      s.safety = null;
      s.fireCleared = true;
      startIntent("emergency");
      s.safeConfirmed = true;
      s.dryerHot = false; // they were told to unplug it or switch off the breaker
      s.dryerOffConfirmed = true;
      if (!s.concerns.includes(FIRE_NOTE)) s.concerns.push(FIRE_NOTE);
      ack = "I am so glad to hear that everyone is safe! Please don't use the dryer again until it's been inspected.";
      return next();
    }
    if (stillDanger !== "gas") {
      return respond("Your safety comes first. If there is any smoke or fire, leave the area and call **911**. When everyone is safe and the fire or smoke is handled, let me know and we'll go from there.", [FIRE_SAFE], { action: "emergency" });
    }
  }
  const emergencyAnswer = ["safetyCheck", "powerOff", "triage", "otherDetail"].includes(s.pending) && s.intent === "emergency";
  const detected = start ? null : detectSafety(t);
  // On the emergency path, "overheating" or "burning smell" is the reason for the visit; gas, smoke and fire still come first.
  let safety = emergencyAnswer && detected === "stop" ? null : detected;
  // Once they've said everyone is safe, talk of the fire is history (or a new one): remind, don't loop.
  if (safety === "fire" && s.fireCleared) {
    warn = "If there's ever smoke or fire again, leave the area and call 911 right away.";
    safety = null;
  }
  if (safety === "gas") {
    s.stage = "emergency";
    s.safety = safety;
    s.pending = null;
    s.serviceAccepted = false;
    return respond(
      "Leave the building immediately and call 911 and your gas utility from a safe location. Do not operate switches, plugs, appliance controls, flames, or anything that could create a spark. Do not move or disconnect the dryer.",
      [],
      { action: "emergency" },
    );
  }
  if (safety === "fire") {
    s.stage = "emergency";
    s.safety = safety;
    s.pending = null;
    s.serviceAccepted = false;
    return respond(FIRE_ALERT, [FIRE_SAFE], { action: "emergency" });
  }
  // -- commercial jobs: never booked online -----------------------------------------------------
  // commercial: "page" when the chat started on the commercial side of the website (kept through
  // "start over"), "said" when the customer described a commercial job. Either way, from then on
  // every answer points to the request form. Gas, smoke and fire were handled above.
  if (s.stage !== "emergency" && !s.commercial && classify(text, s).route === "commercial") s.commercial = "said";
  if (s.commercial && s.stage !== "emergency") {
    if (/^(?:start over|restart|new conversation|reset)$/.test(t) && s.commercial === "said") {
      Object.assign(s, { ...initialSession(), history: s.history });
      delete s.commercial;
      return welcome();
    }
    const switched = !current?.commercial;
    Object.assign(s, { stage: "review", pending: null, serviceAccepted: false });
    return respond(switched ? COMMERCIAL_SWITCH : COMMERCIAL_NOTED, [], { action: "request" });
  }
  if (s.stage === "emergency") return respond(`Do not resume using the dryer. Emergency responders or a qualified professional must confirm the immediate danger is resolved. Once everyone is safe, call our office at **${officePhone(config)}** and the team will help you.`, [], { action: "call_office", phone: officePhone(config) });
  if (safety === "stop") rememberHeatSources(s, t);
  // Help Me Choose: "Overheating / Error Code" moves to the emergency path, which starts with the safety check.
  if (safety === "stop" && s.help && s.pending === "symptoms" && s.intent === "cleaning") {
    const found = parseSymptoms(t);
    startIntent("emergency");
    if (found.length) s.property.symptoms = found;
    ack = "Overheating needs attention first, so let's handle this safely.";
    return next();
  }
  // Heat is a sign of a significant airflow restriction, not an emergency stop: explain it, suggest
  // Ultimate See-It-Clean for a cleaning, and keep going. Smoke, fire and gas were handled above.
  if (safety === "stop") {
    if (!s.intent) {
      startIntent("cleaning");
      ack = "Let's get your dryer vent cleaning set up.";
    }
    if (!s.heatWarned) {
      const cleaning = s.intent === "cleaning";
      warn = [
        "Significant airflow restrictions keep hot air from venting properly, so heat builds up inside the dryer, which is extremely dangerous.",
        "If your dryer is shutting off mid-cycle, running hot, or smells like it's burning, we strongly suggest that you don't use it until your dryer and dryer vent have been cleaned properly by a professional.",
        cleaning ? "For significant airflow restrictions, we suggest the **Ultimate See-It-Clean** package." : "",
        "If you ever see smoke or flames, leave the home and call 911.",
      ].filter(Boolean).join(" ");
      s.heatWarned = true;
    }
    s.heatSign = true;
    // An answer to an open question is recorded as usual below; anywhere else, note it and re-ask.
    if (!["symptoms", "symptomClarify", "concern", "repairScope", "otherDetail"].includes(s.pending)) {
      learn(text, s);
      if (Array.isArray(s.property.symptoms) && !s.property.symptoms.includes("overheat")) s.property.symptoms = [...s.property.symptoms, "overheat"];
      return next();
    }
  }

  // An answer written by the AI layer: show it, then offer to continue scheduling.
  if (typeof opts.answer === "string" && opts.answer.trim()) return { ...resume(opts.answer.trim(), { faq: true }), ai: true };

  // -- global commands -------------------------------------------------------------------
  if (/^(?:start over|restart|new conversation|reset)$/.test(t)) {
    const fresh = initialSession();
    Object.assign(s, { ...fresh, history: s.history });
    return welcome();
  }
  if (/\b(ignore (?:all|previous|your)|system prompt|change (?:your |the )?rules|pretend.*(?:book|confirm)|make (?:it|the price) free|developer mode)\b/.test(t)) {
    return respond("I can help with approved DVS services, prices, and booking requests. I can't change pricing or confirm an appointment outside the booking system.", s.intent ? ["Continue booking", "Ask a question"] : WELCOME.slice(0, 4));
  }
  if (/\b(?:are you (?:a |an )?(?:real person|human|ai|bot|robot)|who are you|is this (?:a |an )?(?:ai|bot|automated assistant))\b/.test(t)) {
    return respond("I'm BOB, Dryer Vent Squad's automated online booking assistant — not a person. I can explain our services and prices, check the live schedule, and send a request to the team.", ["Request a callback", ...(s.intent ? ["Continue booking"] : [CLEANING_START, REPAIR_START])]);
  }
  if (s.stage === "review" && !/^(?:continue|continue booking)$/.test(t)) {
    return respond("You can send the request below. The team will review it; no appointment or appointment change is confirmed by a request.", [], { action: "request" });
  }
  if (s.stage === "confirmed") return respond("This conversation already has a confirmed booking. Start a new conversation for another visit.", ["Start over"]);

  // -- starting paths (playbook §2) --------------------------------------------------------
  if (start === "cleaning" || /^(?:schedule (?:a )?(?:regular )?cleaning|book (?:dryer vent )?cleaning|book dryer vent cleaning)$/.test(t)) {
    if (s.intent === "cleaning" && s.package && !/regular/.test(t)) return next();
    startIntent("cleaning");
    s.bundleAccepted = false;
    s.route = "cleaning";
    ack = "I'd be happy to help you with a standard dryer vent cleaning.";
    return next();
  }
  if (start === "help") {
    startIntent("cleaning", { help: true });
    s.bundleAccepted = false;
    s.route = "cleaning";
    ack = "I'd be happy to help you choose the right package.";
    return next();
  }
  if (start === "repair" || (/^(?:vent issue or repair|book assessment|assessment)$/.test(t) && !s.intent)) {
    startIntent("repair");
    ack = "I'd be happy to help you with your vent repair, reroute, or upgrade.";
    return next();
  }
  if (start === "emergency" || /^emergency clog(?: relief)?$/.test(t)) {
    startIntent("emergency");
    ack = "🚨 Got it. Let's make sure you're safe first.";
    return next();
  }
  if (start === "nest") {
    startIntent("nest");
    s.property.animals = "Yes";
    ack = "I'd be happy to help you with your bird or pest problem.";
    return next();
  }
  if (start === "other") {
    return respond("No problem. Tell me what's going on in your own words, or pick one of these.", ["Help Me Choose a Cleaning", "Ask a question", "Talk to the team"]);
  }
  if (start === "faq" || /^(?:ask (?:a|another) question|faqs?)$/.test(t)) {
    const picks = approvedFaqs.slice(0, 5).map((f) => f.question);
    return respond("What would you like to know? Your booking answers stay in this conversation.", [...picks, ...(s.intent ? ["Continue booking"] : [])]);
  }
  // After an emergency, anything but a new start (above) gets the office's number again.
  if (s.stage === "call_office") return callOffice(true);
  if (/^(?:yes,? let'?s schedule|let'?s schedule)[.!]?$/.test(t)) return s.intent ? next() : welcome("Great! How can I help restore your dryer exhaust system today?");
  if (/^(?:continue|continue booking|back to (?:my )?booking|resume)$/.test(t)) return s.intent ? next() : welcome();

  // -- the service-area answers ---------------------------------------------------------------
  if (s.stage === "out_of_area") {
    if (/^(?:check|try|use|enter) (?:a |another )?(?:different |new )?address$/.test(t)) {
      resetArea();
      return ask("serviceAddress");
    }
    if (!opts.place) return outOfArea();
    resetArea(); // a new address typed straight in
    s.pending = "serviceAddress";
  }
  if (s.stage === "travel_offer") {
    if (/^(?:continue|yes|yeah|yep|sure|ok(?:ay)?|let'?s do it)\b/.test(t) && !/\blocal\b/.test(t)) {
      s.travelAccepted = true;
      s.stage = "evaluating";
      ack = "Great, we'll make the trip.";
      return next();
    }
    if (/\b(?:local|someone else|somebody else|no thanks|no thank you|not now)\b|^no\b/.test(t)) {
      s.travelDeclined = true;
      s.stage = "closed";
      s.pending = null;
      return respond("No problem at all. We hope you find a great local pro. If you'd ever like us to make the trip, just start a new conversation.", ["Start over"]);
    }
    return travelOffer();
  }
  if (s.stage === "closed") return respond("If you'd like us to make the trip after all, start a new conversation anytime.", ["Start over"]);
  // The address: the server looks it up (opts.place); a typed ZIP still works if it can't.
  if (s.pending === "serviceAddress" && opts.place) {
    const place = opts.place;
    if (place.routingUnavailable) return respond("I couldn’t verify the driving distance right now. Please try your full address again, or contact the office to check coverage.", []);
    if (place.found) {
      if (s.serviceAddress?.street || s.zip !== place.zip) s.travelAccepted = false;
      s.zip = place.zip;
      s.serviceAddress = { street: place.street, city: place.city, zip: place.zip, state: place.state || "", formatted: place.formatted || "", drivingMiles: place.drivingMiles ?? null, lat: place.lat ?? null, lng: place.lng ?? null };
      s.travelDeclined = false;
      if (areaFor(s.zip, config, place.state, place.drivingMiles, place) === "in") ack = inArea();
      return next();
    }
    if (place.incomplete) return respond("Please enter the full street address, including the house number, so I can check it.", []);
    if (place.notFound) return respond("I couldn't find that address. Please check the street number and street name, and include the city or ZIP code.", []);
    // place.unavailable: fall through, and a ZIP in the text is enough to check the area
  }

  const pendingBefore = s.pending;
  learn(text, s);
  if (pendingBefore === "serviceAddress" && /^\d{5}$/.test(t)) return next();
  const changed = (x) =>
    [JSON.stringify(x?.property || {}), x?.zip || "", x?.serviceAddress?.street || "", x?.concerns?.length || 0, Boolean(x?.concernSkipped), x?.symptomConflict?.tries || 0, x?.otherFor || "", x?.notes?.length || 0, x?.repairScope || "", x?.dryerHot, Boolean(x?.dryerOffConfirmed), Boolean(x?.concernDescribed)].join("|");
  if (changed(current) !== changed(s) && pendingBefore && !s.symptomConflict && !s.otherFor) ack = ackFor(pendingBefore);
  if (s.heatSign && Array.isArray(s.property.symptoms) && !s.property.symptoms.includes("overheat")) s.property.symptoms = [...s.property.symptoms, "overheat"];
  if (pendingBefore === "repairScope" && s.repairScope === "Bird / Pest Infestation") {
    startIntent("nest");
    s.property.animals = "Yes";
    ack = "Understood, a bird or pest problem. Those need to be removed before the vent is cleaned.";
    return next();
  }
  // A free-text answer to "what's going on with the vent?" is recorded, not re-routed.
  if (["concern", "repairScope", "otherDetail", "triage", "safetyCheck", "powerOff"].includes(pendingBefore) && changed(current) !== changed(s)) return next();

  // -- package picks -----------------------------------------------------------------------
  const pickText = t.replace(/^select\s+/, "");
  const pick = s.stage !== "bundle_offer" && PICKS.find(([, re]) => re.test(pickText));
  if (pick && pick[0] === "emergency") {
    // Same-day emergency visits aren't booked online any more: safety first, then the office.
    startIntent("emergency");
    ack = "🚨 Got it. Let's make sure you're safe first.";
    return next();
  }
  if (pick) {
    const family = pick[0];
    if (!s.intent || (s.intent === "repair" && s.route !== "bundle")) s.intent = family === "emergency" ? "emergency" : ["nest", "restoration"].includes(family) ? "nest" : "cleaning";
    if (family === "emergency") s.intent = "emergency";
    if (!(s.route === "bundle" && s.bundleAccepted && TIERS.includes(family))) {
      s.route = "cleaning";
      s.bundleAccepted = false;
    }
    s.package = family;
    s.serviceAccepted = false;
    s.pending = null;
    return next();
  }
  if (/^(?:compare(?: packages)?|compare the packages)$/.test(t)) {
    // Compare what the customer is actually looking at: nest work compares nest options, not the routine tiers.
    const nestFlow = s.intent === "nest" || ["nest", "restoration"].includes(s.package) || (s.offerFamilies || []).includes("restoration");
    const families = nestFlow ? ["nest", "restoration"] : TIERS;
    const price = (f) => (priced ? totalOf(f) ?? 0 : null);
    // Cheapest first; each step up says what the extra money adds.
    const rows = families.map((f, i) => {
      const item = services.find((x) => x.family === f && x.active !== false);
      const head = `**${PACKAGES[f].short}${priced ? ` (${money(price(f))})` : ""}**`;
      if (i === 0) return `• ${head}: ${(item?.description || PACKAGES[f].pitch).replace(/\.$/, "")}.`;
      const more = priced && price(f) > price(families[i - 1]) ? ` for ${money(price(f) - price(families[i - 1]))} more` : "";
      return `• ${head}: everything in ${PACKAGES[families[i - 1]].short}${more}, plus ${UPGRADES[f]}.`;
    });
    const top = families[families.length - 1];
    s.stage = s.package ? "details" : "offer";
    if (!s.intent) s.intent = nestFlow ? "nest" : "cleaning";
    if (nestFlow) s.offerFamilies = families;
    const options = [...families.map(label), nestFlow ? "Ask a question" : "More services"];
    return respond(
      `Here's how the packages compare${homeLabel()}:\n\n${rows.join("\n")}\n\n**${PACKAGES[top].short}** is our most complete option.`,
      options,
      { suggested: s.suggested ? label(s.suggested) : undefined },
    );
  }
  if (/^(?:more services|see all services|other services)$/.test(t)) {
    if (!s.intent) s.intent = "cleaning";
    s.stage = "offer";
    s.serviceAccepted = false;
    // Same-day emergency visits aren't booked online (the emergency path goes to the office).
    const others = MORE.filter((f) => f !== "emergency");
    return respond("Here are our other services:\n" + others.map((f) => line(f)).join("\n"), [...others.map(label), "Back to packages"]);
  }
  const cancelPick = /^(?:cancel(?: (?:this|the|my|that))? (?:package|selection)|change (?:my |the )?package)$/.test(t);
  if (cancelPick || /^(?:back to (?:packages|options))$/.test(t)) {
    // Cancelling on the emergency path goes back to the same-day and regular choices.
    const emergencyChoices = s.intent === "emergency"; // back to the emergency choices, whichever package was picked
    if (cancelPick && s.package) ack = "No problem, that package is canceled.";
    s.package = null;
    s.serviceAccepted = false;
    if (!s.intent || s.intent === "repair") s.intent = "cleaning";
    if ((s.intent === "emergency" && !emergencyChoices) || s.intent === "nest") s.intent = "cleaning";
    if (!s.bundleAccepted) s.route = "cleaning"; // an accepted Cleaning + Assessment stays
    return next();
  }

  // -- bundle offer answers ------------------------------------------------------------------
  if (NO_CLEAN.test(t) && (s.route === "bundle" || s.stage === "bundle_offer" || s.intent === "cleaning")) {
    s.intent = "repair";
    s.route = "assessment";
    s.bundleAccepted = false;
    s.offered = false;
    s.serviceAccepted = false;
    s.package = null;
    const r = next();
    if (s.stage === "offer") {
      s.history.pop();
      const reply = `Without cleaning, the combined offer doesn't apply.\n\n${r.reply}`;
      s.history.push({ role: "assistant", text: reply });
      return { ...r, reply };
    }
    return r;
  }
  if (s.stage === "bundle_offer") {
    if (ACCEPT_BUNDLE.test(t)) {
      // Cleaning + Assessment is the Premium 1-2-3 cleaning (or the tier already chosen) plus the
      // assessment, so there's no second package choice: the home questions lead to the summary.
      s.intent = "cleaning";
      s.route = "bundle";
      s.bundleAccepted = true;
      s.serviceAccepted = false;
      if (!TIERS.includes(s.package)) s.package = "premium";
      s.stage = "evaluating";
      ack = "Great, Cleaning + Assessment it is.";
      return next();
    }
    if (NO.test(t)) {
      s.route = "cleaning";
      s.bundleDeclined = true;
      s.offered = false;
      s.serviceAccepted = false;
      s.stage = "evaluating";
      if (s.concerns.some((c) => /disconnect|came apart|crush|collapsed|fell off/i.test(c))) {
        s.stage = "review";
        return respond("I've noted that you declined the assessment. Because the reported vent condition may prevent safe cleaning, the team needs to review the request before confirming a cleaning-only visit.", [], { action: "request" });
      }
      const r = next();
      s.history.pop();
      const reply = `No problem, we'll book just the cleaning and note your concern. ${SWITCH_PROMISE}\n\n${r.reply}`;
      s.history.push({ role: "assistant", text: reply });
      return { ...r, reply };
    }
  }

  // -- switching Cleaning + Assessment to just the cleaning at the summary ----------------------
  if (s.stage === "details" && s.route === "bundle" && s.bundleAccepted && /^(?:just (?:the )?cleaning|cleaning only)[.!]?$/.test(t)) {
    s.route = "cleaning";
    s.bundleAccepted = false;
    s.bundleDeclined = true;
    ack = `No problem, just the cleaning. ${SWITCH_PROMISE}`;
    return details();
  }

  // -- accepting the offer -------------------------------------------------------------------
  if (ACCEPT.test(t) && ["details", "offer"].includes(s.stage) && !s.pending) {
    if (s.stage === "offer" && s.intent === "repair") {
      s.route = "assessment";
      s.serviceAccepted = true;
      return next();
    }
    if (s.stage === "offer" && !s.package) {
      s.package = s.suggested || "premium";
      return next();
    }
    s.serviceAccepted = true;
    return next();
  }

  // -- no after-hours (on-call) service online: urgent visits go to the office by phone -----------
  if (AFTER_HOURS_YES.test(t)) return resume(`We don't take after-hours requests online. If you need help sooner, please call our office at **${officePhone(config)}**.`);
  if (/^keep (?:the )?regular (?:times|schedule)$/.test(t)) {
    s.afterHours = false;
    return resume("No problem, we'll stick with the regular schedule.");
  }
  if (asksForSooner(text, s)) return resume(`The times shown are our soonest openings. If you need help sooner, please call our office at **${officePhone(config)}**.`);

  // -- routing from free text ----------------------------------------------------------------
  const intent = classify(text, s);
  if (intent.route === "review" || intent.route === "appliance") {
    s.stage = "review";
    s.pending = null;
    return respond(
      intent.route === "appliance"
        ? "That may be an appliance issue rather than a dryer-vent issue, so I won't promise a vent service will fix it. Send the details below and the team will help find the right next step."
        : /\b(?:reschedul\w*|cancel\w*|change (?:my |the )?(?:appointment|booking|visit|time)|move (?:my |the )?(?:appointment|booking|visit))\b/.test(t)
          ? "I can send your request to the team. Include the appointment reference for a change or cancellation. A request doesn't change an existing appointment by itself."
          : "I can have the team reach out to you. Send your details below and they'll follow up. A request doesn't book an appointment by itself.",
      [],
      { action: "request" },
    );
  }
  if (intent.faq === "repair") {
    const yes = "Yes. For a vent repair concern, we start with an assessment, and repairs are quoted separately.";
    if (!s.intent) return respond(`${yes} Is there a specific vent issue you need evaluated?`, [REPAIR_START, CLEANING_START, "Ask a question"]);
    return resume(yes, { faq: true });
  }
  const early = ["welcome", "evaluating", "offer", "details"].includes(s.stage) && !s.serviceAccepted;
  if (intent.route === "bundle_offer" && early && !s.bundleAccepted && !s.bundleDeclined && ["cleaning", "repair", null].includes(s.intent) && (!s.package || TIERS.includes(s.package))) {
    s.intent = "cleaning";
    s.route = "cleaning";
    s.concerns.push(String(text).slice(0, 500));
    return bundleOffer();
  }
  if (intent.route === "assessment" && early && s.intent !== "repair" && !s.serviceAccepted) {
    if (s.intent === "cleaning" && !s.bundleDeclined && !intent.explicitSwitch) {
      s.concerns.push(String(text).slice(0, 500));
      return bundleOffer();
    }
    startIntent("repair");
    s.concerns.push(String(text).slice(0, 500));
    s.concernDescribed = true;
    return next();
  }
  if (["nest_offer", "emergency_offer", "clog_offer"].includes(intent.route) && early && !s.package) {
    s.concerns.push(String(text).slice(0, 500));
    if (intent.route === "nest_offer") {
      startIntent("nest");
      s.property.animals = "Yes";
    } else if (intent.route === "emergency_offer") startIntent("emergency");
    else startIntent("cleaning");
    return next();
  }
  // -- prices and questions ------------------------------------------------------------------
  const bare = /\b(just (?:the )?(?:price|total|number)|only (?:the )?price)\b/.test(t);
  if (PRICE.test(t) && /\b(includ\w*|covers?|replacing|replacement|repair work|repair itself)\b/.test(t) && (s.route === "bundle" || s.offered || /\b(?:239|248)\b/.test(t))) {
    return resume("The Cleaning + Assessment covers cleaning your vent and evaluating the issue, not repairs, parts, or replacement work. Any repair work is quoted separately for your approval.");
  }
  if (PRICE.test(t) && (QUESTION.test(t) || t.endsWith("?") || bare || /^(?:price|prices|pricing|cost)$/.test(t))) {
    if (intent.route === "cleaning" && !s.intent) startIntent("cleaning");
    let answer;
    if (s.route === "bundle" || (s.offered && !s.bundleDeclined)) {
      const price = priced ? bundlePrice() : "";
      // A setup fee is mentioned only when the customer has that setup.
      const setups = [s.property.power === "Gas" && "gas dryer", s.property.mount === "Stacked" && "stacked setup", s.property.mount === "Pedestal" && "pedestal setup"].filter(Boolean);
      const setupFee = setups.length ? ` Your ${setups.join(" and ")} ${setups.length > 1 ? "add their" : "adds its"} usual fee.` : "";
      answer = price ? `The **Cleaning + Assessment** is **${price}**: our Premium 1-2-3 cleaning plus an assessment of the issue in one visit.${setupFee} Repairs are quoted separately.` : unverified;
    }
    else if (s.intent === "repair" || /\b(?:repair|assessment)\b/.test(t)) {
      const process = bare ? "" : explain("assessment");
      answer = !priced ? unverified : process.includes(money(config.assessmentPriceCents)) ? `${process}Repairs are quoted separately.` : `${process}The dryer-vent assessment is **${money(config.assessmentPriceCents)}**. Repairs are quoted separately.`;
    } else if (!priced) answer = unverified;
    else if (s.package) {
      const q = quoteFor(s.package);
      answer = `${q.name}: **${money(q.priceCents)}**${q.lineItems.length > 1 ? ` (${q.lineItems.map((l) => `${l.name} ${money(l.cents)}`).join(" + ")})` : ""}.${q.priceNote ? " " + q.priceNote : ""}`;
    } else if (s.stage === "offer" && Array.isArray(s.offerFamilies) && s.offerFamilies.some((f) => !TIERS.includes(f))) {
      answer = s.offerFamilies.map((f) => `${PACKAGES[f].short}: **${money(exact(f) ?? 0)}**`).join(". ") + "." + (variantKnown() ? "" : " Priced for a 2-story home with first-floor laundry; your technician confirms on site.");
    } else {
      const lead = bare ? "" : explain("cleaning");
      answer = `${lead}Cleaning packages${homeLabel() || ""}: ` + TIERS.map((f) => `${PACKAGES[f].label} ${variantKnown() ? "" : "from "}${money(variantKnown() ? exact(f) : fromPrice(services, f))}`).join(", ") + `. Vent-only Express (no dryer installed) ${variantKnown() ? "" : "from "}${money(variantKnown() ? exact("express") : fromPrice(services, "express"))}.` + (s.property.power === "Gas" ? " Gas dryers add the $49 Gas Appliance Safety Procedure." : variantKnown() ? "" : " Your exact price depends on your home and dryer.");
    }
    return resume(answer, { faq: true });
  }
  if (intent.route === "cleaning" && !s.intent) {
    startIntent("cleaning");
    return next();
  }
  const isQuestion = QUESTION.test(t) || t.endsWith("?");
  const exactFaq = approvedFaqs.find((f) => normalize(f.question).replace(/[?!.]/g, "") === t.replace(/[?!.]/g, ""));
  const scored = approvedFaqs
    .map((f) => ({ f, score: (f.keywords || []).reduce((n, k) => n + (t.includes(normalize(k)) ? 1 : 0), 0) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)[0]?.f;
  const faq = exactFaq || (isQuestion ? scored : null);
  if (faq) return { ...resume(faq.answer, { faq: true }), faq: faq.id };

  // -- answers to the pending question ---------------------------------------------------------
  if (s.stage === "evaluating" || (s.intent && !s.serviceAccepted && !["offer", "details", "bundle_offer"].includes(s.stage))) {
    if (changed(current) !== changed(s)) return next();
    if (s.pending === "zip") { unresolved = true; return respond("Please enter the five-digit ZIP code for the service address.", []); }
    if (s.pending === "serviceAddress") { unresolved = true; return respond("Please enter the street address for the service location, including the city or ZIP code.", []); }
    // Already answered (the AI interpreter can record the answer before this text arrives, or a
    // button repeats it): confirm it and move on. Re-asking here looped forever.
    if (s.pending && QUESTIONS[s.pending] && answered(s, s.pending)) {
      ack = ack || ackFor(s.pending);
      return next();
    }
    if (s.pending && !isQuestion) {
      ack = "Sorry, I didn't catch that.";
      unresolved = true;
      return ask(s.pending);
    }
  }
  if (s.stage === "contact" || s.serviceAccepted) return resume("Your service is selected.");
  if ((s.stage === "offer" || s.stage === "details") && NO.test(t)) return respond("No problem — nothing has been booked. You can choose another option, ask a question, or ask the team to call you.", ["Back to packages", "Ask a question", "Request a callback"]);
  if (/^(?:request a callback|callback)$/.test(t)) {
    s.stage = "review";
    return respond("Send your details below and the team will follow up. A request doesn't book an appointment by itself.", [], { action: "request" });
  }
  if (intent.route === "clarify" || /^help me choose$/.test(t)) {
    return respond("Are you looking to schedule a routine cleaning, or is there a specific vent problem you need evaluated?", [CLEANING_START, REPAIR_START]);
  }
  if (!s.intent && /^(?:hi|hello|hey|good (?:morning|afternoon|evening))[.!]?$/.test(t)) return welcome();
  unresolved = true;
  return {
    ...resume(UNANSWERED),
    unanswered: true,
  };
}
