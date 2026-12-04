// FAQ knowledge base, from the Dryer Vent Squad booking dashboard.
//
// status "approved" answers are used by BOB and the AI chat. status "draft" answers are
// kept exactly as written in the dashboard file but are NOT used until someone approves
// them in Settings → FAQs, because they promise things the rulebook says need an owner's
// sign-off first (discounts, warranties, guarantees, certifications, response times).
// Approved answers were rewritten only where they conflicted with the current service
// list (ChatDaddy-Services_For_Jobber.csv) or stated airflow figures as fact.

const f = (id, category, subcategory, question, answer, keywords, status = "approved", note = "") => ({
  id, category, subcategory, question, answer, keywords, status, ...(note ? { reviewNote: note } : {}),
});

export const INITIAL_FAQS = [
  f("faq-1", "Pricing", "Cost", "How much does it cost to get my dryer vent cleaned?",
    "Premium 1-2-3 See-It-Clean is $179 for a 1-story home, $219 for a 2-story with first-floor laundry, and $199 with second-floor laundry. Ultimate See-It-Clean is $299, $339, and $319. A Dryer Vent Safety Inspection is $119, $139, and $129, and the fee applies toward approved repairs. Vent-only Express cleaning, for when no dryer is installed, starts at $149.",
    ["cost", "price", "pricing", "how much", "rate", "quote", "estimate", "fee"]),
  f("faq-2", "Service", "Process", "What is the cleaning process?",
    "Premium 1-2-3 See-It-Clean starts with a live camera inspection, cleans the lint screen and dryer cavity, runs a rotary brush along the full path from the appliance to the exterior termination with a sealed HEPA-filter vacuum (no blow-back into your home), and finishes with a post-clean camera check so you can see the result. Ultimate See-It-Clean adds exterior termination cleanout, an airflow check at the outlet after cleaning, a DryerFlex transition upgrade, before-and-after photos, a 3-year parts and labor warranty, and a 4-pack of wool dryer balls.",
    ["process", "how do you clean", "steps", "procedure", "method", "what is included", "inspection"]),
  f("faq-3", "Service", "Access", "Do you need to get on the roof?",
    "If your vent exits through the roof, let us know when you book, or choose “Not sure.” Ultimate See-It-Clean includes exterior termination cleanout, and your technician confirms what your vent needs on site. Please don't climb onto the roof to check.",
    ["roof", "ladder", "access roof", "rooftop", "termination", "roof vent"]),
  f("faq-4", "Service", "Time", "How long does it take to clean my dryer vent?",
    "Premium 1-2-3 takes about 60–90 minutes and Ultimate See-It-Clean about 120–135 minutes, depending on your home. Express vent-only visits take about 45–60 minutes. Gas, pedestal, and stacked setups add a little time, and a heavily restricted vent can take longer.",
    ["how long", "duration", "minutes", "hours long", "take to clean"]),
  f("faq-5", "Installation", "Location", "Where does my dryer vent exit the house?",
    "Dryer vents usually exit through an outside wall with a louvered or flapper cap, or up through the attic to a vent on the roof. Your technician locates the exact exit point during the visit.",
    ["where does it exit", "exit location", "outside vent", "exterior wall", "roof cap"]),
  f("faq-6", "Scheduling", "Availability", "Can you get here today?",
    "We don't book same-day or emergency visits online. For an emergency, please call our office at (623) 294-1826 and the team will help you as quickly as possible. The booking assistant shows our soonest regular openings.",
    ["today", "same day", "asap", "availability", "how soon", "fast"]),
  f("faq-7", "Service", "Access", "Where do you clean the vent from?",
    "We clean bidirectionally! We access both from behind your dryer inside the laundry room and from the exterior termination point (wall or roof) to ensure every bend, elbow, and damper flap is completely cleared of restriction.",
    ["where do you clean from", "inside or outside", "entry point"], "draft",
    "Describes a method and roof access for every visit; confirm it matches how your techs work."),
  f("faq-8", "Service", "Scope", "Do you clean the inside of the dryer too?",
    "Yes. Premium 1-2-3 and Ultimate See-It-Clean include cleaning the lint screen and the dryer cavity, along with the full vent from the appliance to the termination. Express (no dryer installed) and Post-Service visits don't include the lint screen or cavity.",
    ["inside dryer", "lint trap cavity", "drum", "lint screen", "chute", "lint trap"]),
  f("faq-9", "Service", "Scope", "Do you clean the transition hose?",
    "We inspect the transition hose behind the dryer during every visit. Ultimate See-It-Clean includes a DryerFlex transition upgrade with professional installation. Thin foil and vinyl hoses crush easily and aren't recommended.",
    ["transition hose", "flexible hose", "pipe behind dryer", "silver hose", "foil hose"]),
  f("faq-10", "Service", "Access", "Do you move the dryer?",
    "Yes. Your technician pulls the dryer out to reach the vent, including stacked and pedestal setups. Please don't move or disconnect the dryer yourself.",
    ["move dryer", "pull out dryer", "heavy appliances", "pedestal", "stacked"]),
  f("faq-11", "Scheduling", "Hours", "Do you have evening or weekend appointments?",
    "The booking assistant shows real openings on weekdays and Saturdays. We're closed on Sundays.",
    ["evening", "weekend", "saturday", "sunday", "after hours", "hours", "open"]),
  f("faq-12", "Service", "Other Services", "Do you clean air ducts too?",
    "We specialize in dryer vents. For HVAC air ducts or other ventilation, send us a request and the team will let you know what we can help with.",
    ["air ducts", "hvac", "ac vents", "air conditioner", "ductwork"]),
  f("faq-13", "Service", "Gas Line", "Do you work with gas dryers?",
    "Yes. Gas dryers get our Gas Appliance Safety Procedure ($49), a safe disconnect and reconnect of the dryer. If you ever smell gas, leave the home and call 911 and your gas utility from outside.",
    ["gas line", "gas dryer", "gas shutoff", "natural gas", "propane"]),
  f("faq-14", "Pricing", "Materials", "Why does your DryerFlex hose cost more than Amazon?",
    "DryerFlex is a commercial-grade, UL 2158A certified pure aluminum multi-ply transition hose. Cheap Amazon foil or semi-rigid pipes tear easily, kink behind the machine, and can ignite in seconds. DryerFlex has zero flame spread, holds its 4-inch diameter without crushing, and comes with a professional airtight clamp installation.",
    ["dryerflex", "amazon", "cheap hose", "flexible duct"], "draft",
    "Makes product certification and fire-performance claims; confirm with the product spec sheet."),
  f("faq-15", "Maintenance", "Basics", "What is a dryer vent and what is its purpose?",
    "A dryer vent is the duct that carries hot, moist air and lint from your dryer to the outdoors. For gas dryers it also carries combustion exhaust out of the home.",
    ["dryer vent purpose", "what is a dryer vent", "exhaust", "how it works"]),
  f("faq-16", "Safety", "Code Compliance", "Is it safe to vent my dryer exhaust into the room or garage?",
    "No. Building codes (IRC M1502) require dryer exhaust to go outside. Venting into a room, attic, or garage puts moisture and lint into your home, which can lead to mold and fire risk, and gas dryers can add carbon monoxide.",
    ["vent into room", "vent into garage", "indoor dryer vent", "indoor venting"]),
  f("faq-17", "Safety", "Fire Hazard", "What are the risks of not cleaning a dryer vent?",
    "The U.S. Fire Administration estimates about 2,900 home clothes-dryer fires a year, and failure to clean is the leading cause. A restricted vent also makes the dryer run longer and work harder.",
    ["risks", "fire hazard", "danger", "not cleaning", "dryer fires"]),
  f("faq-18", "Performance", "Dry Time", "Why is my dryer taking multiple cycles to dry clothes?",
    "Loads that take two or more cycles are a common sign of restricted airflow, but they can have other causes too.",
    ["taking so long to dry", "multiple cycles", "clothes still damp", "2 cycles", "3 cycles", "dry time"]),
  f("faq-19", "Performance", "Overheating", "Why is the outside of my dryer getting hot to the touch?",
    "A dryer that gets hot to the touch can mean hot air isn't leaving through the vent. Stop using the dryer if you can do so safely, and have it checked before running it again.",
    ["dryer hot to touch", "top of dryer hot", "too hot"]),
  f("faq-20", "Safety", "Fire Hazard", "Why is there a burning smell when my dryer is running?",
    "Stop the dryer if you can do so safely and leave it off. A burning smell needs a professional evaluation before the dryer is used again. If you see smoke or fire, leave the home and call 911.",
    ["burning smell", "smell like burning", "burnt"]),
  f("faq-21", "Performance", "Moisture", "Why is there water dripping from my dryer vent line?",
    "A load of laundry releases a gallon or more of water as vapor. When airflow is slow, that warm vapor can cool inside the duct and condense into water that collects in low spots or drips from joints.",
    ["water in vent", "condensation", "puddle near dryer", "dripping vent", "wet lint"]),
  f("faq-22", "Special Situations", "Animals", "I hear chirping or scratching in my vent. Can you help?",
    "Yes. Nest Removal Plus Cleaning ($389) removes the nest and cleans the full vent, with before-and-after photos and airflow verification. Full System Restoration ($599) adds sanitation fogging, a DryerFlex hose upgrade, and a full system reset.",
    ["birds", "chirping", "scratching", "nest", "bird nest", "pest", "animal in vent"]),
  f("faq-23", "Service", "Camera Inspection", "Do you show me a camera inspection or photos?",
    "Yes. Every See-It-Clean visit includes a live camera inspection before cleaning and a camera check after, so you can see inside the vent. Ultimate See-It-Clean also includes before-and-after photo documentation for your records, and the Dryer Vent Safety Inspection comes with a marked-up photo report.",
    ["camera inspection", "video inspection", "before and after", "photos", "proof", "see inside"]),
  f("faq-24", "Maintenance", "Frequency", "How often should I have my dryer vent cleaned?",
    "Most manufacturers and fire-safety groups recommend having the dryer vent cleaned at least once a year. Busy households, pets, and long or roof-vented runs may need it more often.",
    ["how often", "frequency", "annual", "every year", "when to clean"]),
  // Rules manual: $20 off for seniors (65+) and military/first responders, mentioned only when the customer asks.
  f("faq-25", "Discounts", "Senior & Military Discount", "Do you offer any discounts?",
    "Yes. Seniors (65+) and military or first responders get $20 off. Let the team know when you book and they'll apply it.",
    ["discount", "discounts", "senior discount", "military discount", "first responder", "special offer", "coupon", "deal"]),
  f("faq-26", "Documentation", "Inspection Proof", "Do you provide proof of cleaning for home inspections or insurance?",
    "Yes! We provide official digital certificates of inspection and cleaning with camera photos. With Ultimate See-It-Clean, they also include an airflow check at the outlet after cleaning. This documentation satisfies buyer home inspection repair requests, landlords, and insurance requirements.",
    ["home inspection", "realtor", "insurance proof", "receipt", "certificate", "documentation"], "draft",
    "Promises certificates; confirm what customers actually receive."),
  f("faq-27", "Special Situations", "Commercial", "Do you service commercial properties and multi-family complexes?",
    "Yes, we provide full commercial dryer exhaust maintenance and repairs for apartment complexes, HOAs, salons, veterinary clinics, laundromats, and property management portfolios throughout the Phoenix West Valley.",
    ["commercial", "apartments", "condos", "laundromat", "property management", "multi-family"], "draft",
    "Commercial work goes to team review under the rulebook; approve the wording first."),
  f("faq-28", "Trust", "Warranty", "What is your workmanship warranty and guarantee?",
    "We stand behind our craft with a 100% Airflow Restoration Guarantee on all cleanings, and a 3-Year Workmanship Warranty on all vent line repairs, reroutes, and DryerFlex transition upgrades. If you experience airflow issues within 30 days of service, we return free of charge.",
    ["warranty", "guarantee", "satisfaction guarantee", "peace of mind"], "draft",
    "Warranty and guarantee terms need owner approval before customers are promised them."),
  f("faq-repair", "Service", "Repairs", "Do you repair dryer vents?",
    "Yes. For a repair concern, we start with an assessment to evaluate the issue and recommend options. Repair work is quoted separately.",
    ["do you repair", "do repairs", "rerouting", "repair vents"]),
  f("faq-bundle", "Pricing", "Cleaning + assessment", "Can I get a cleaning and an assessment together?",
    "Yes. Our Cleaning + Assessment is $239 for a 1-story home ($259 for a 2-story home with upstairs laundry, $279 with first-floor laundry): the Premium 1-2-3 cleaning plus an assessment of the issue in one visit. If you book just a cleaning and our technician finds a problem: if the damage keeps us from cleaning, your visit becomes an assessment ($119) instead; if we can still clean, you can add an assessment for an upgrade, reroute, or minor damage for just $60. Repairs, parts, and replacement work are quoted separately for your approval.",
    ["includes repairs", "include repairs", "239", "248", "cleaning and assessment", "cleaning + assessment", "assessment with cleaning", "discount assessment", "half off", "50% off", "something broken", "add an assessment", "can't clean"]),
  f("faq-commitment", "Booking", "No obligation", "Do I have to book to get a price?",
    "No. You can get your exact price first. Nothing is booked until you pick a time and approve the final summary, which shows the full price.",
    ["have to book", "need to book", "commit", "commitment", "obligation", "obligated", "just looking", "just a price", "price first", "not ready to book"]),
  f("faq-prepare", "Booking", "Preparation", "How should I prepare for the visit?",
    "Please make the laundry area accessible and secure pets before the visit. Don't move or disconnect the dryer yourself, and let the team know about any access restrictions.",
    ["prepare", "preparation", "before you arrive", "get ready"]),
];

// Answers revised on Oct 30 2026 (website packages and prices). A saved answer that still has the
// earlier default wording gets the new wording; an answer the office edited is left alone.
const REVISED = {
 // Nov 6 2026: emergencies go to the office by phone; no same-day booking online.
 "faq-6": {
  "question": "Can you get here today?",
  "answer": "Same-day help is available through Emergency Same-Day Clog Relief when the schedule allows, and every same-day visit is approved by our team before it's confirmed. Choose Emergency Clog in the booking assistant to see the soonest openings."
 },
 // Nov 3 2026: airflow isn't always measured before and after, so the answer no longer promises it.
 "faq-18": {
  "question": "Why is my dryer taking multiple cycles to dry clothes?",
  "answer": "Loads that take two or more cycles are a common sign of restricted airflow, but they can have other causes too. Every See-It-Clean visit checks airflow before and after cleaning so you can see what changed."
 },
 "faq-1": [{
  "question": "How much does it cost to get my dryer vent cleaned?",
  "answer": "Our See-It-Clean packages start at $189 for Essential, $249 for Performance (adds before-and-after photos and a DryerFlex transition hose upgrade), and $349 for Total System. Vent-only Express cleaning, for when no dryer is installed, starts at $149. Your exact price depends on whether your home is 1-story or 2-story and which floor the laundry is on. Gas dryers add the $49 Gas Appliance Safety Procedure."
 }, {
  // Nov 2 2026: setup fees (gas, pedestal, stacked) are explained when the customer has that setup.
  "question": "How much does it cost to get my dryer vent cleaned?",
  "answer": "Premium 1-2-3 See-It-Clean is $179 for a 1-story home, $219 for a 2-story with first-floor laundry, and $199 with second-floor laundry. Ultimate Protection is $299, $339, and $319. A Dryer Vent Safety Inspection is $119, $139, and $129, and the fee applies toward approved repairs. Vent-only Express cleaning, for when no dryer is installed, starts at $149. Gas dryers add the $49 Gas Appliance Safety Procedure, a fixed pedestal adds $20, and a stacked washer and dryer adds $45."
 }],
 "faq-10": {
  "question": "Do you move the dryer?",
  "answer": "Yes. Your technician pulls the dryer out to reach the vent, including stacked and pedestal setups. Please don't move or disconnect the dryer yourself. Gas dryers include the $49 Gas Appliance Safety Procedure for the safe disconnect and reconnect."
 },
 "faq-2": {
  "question": "What is the cleaning process?",
  "answer": "Every See-It-Clean visit is a full vent cleaning with a live camera inspection during service, and airflow is checked before and after so you can see the difference. Essential also cleans the lint screen, lint cavity, dryer drum, and the area around the dryer. Performance adds before-and-after photos and a DryerFlex transition hose upgrade. Total System adds termination cleanout and correction of significant airflow restriction."
 },
 "faq-3": {
  "question": "Do you need to get on the roof?",
  "answer": "If your vent exits through the roof, let us know when you book, or choose “Not sure.” Total System includes termination cleanout and roof access when needed, and your technician confirms what your vent needs on site. Please don't climb onto the roof to check."
 },
 "faq-4": {
  "question": "How long does it take to clean my dryer vent?",
  "answer": "Essential takes about 60–90 minutes, Performance about 90–105 minutes, and Total System about 120–135 minutes, depending on your home. Express vent-only visits take about 45–60 minutes. Gas dryers add about 15 minutes for the safety procedure."
 },
 "faq-8": {
  "question": "Do you clean the inside of the dryer too?",
  "answer": "Yes. Essential, Performance, and Total System include cleaning the lint screen, the lint cavity, the dryer drum, and the area around the dryer, along with the full vent. Express (no dryer installed) and Post-Service visits don't include the lint screen, cavity, or drum."
 },
 "faq-9": {
  "question": "Do you clean the transition hose?",
  "answer": "We inspect the transition hose behind the dryer during every visit. Performance and Total System include an upgrade to a DryerFlex transition hose. Thin foil and vinyl hoses crush easily and aren't recommended."
 },
 "faq-23": {
  "question": "Do you show me a camera inspection or photos?",
  "answer": "Yes. Every See-It-Clean visit includes a live camera inspection during service, so you can see inside the vent. Performance and Total System also include before-and-after photos for your records."
 },
 "faq-bundle": [{
  "question": "Does the $248 include repairs?",
  "answer": "The $248 covers cleaning and assessment; the assessment is 50% off with cleaning. Repairs, parts, and replacement work are quoted separately for your approval."
 }, {
  // Nov 2 2026: the half-off assessment became Cleaning + Assessment ($239 for a 1-story home).
  "question": "Is the assessment cheaper with a cleaning?",
  "answer": "Yes. Added to a cleaning, the assessment is 50% off. It covers evaluating the issue and recommending repair options; repairs, parts, and replacement work are quoted separately for your approval."
 }, {
  "question": "Can I get a cleaning and an assessment together?",
  "answer": "Yes. Our Cleaning + Assessment is $239 for a 1-story home ($259 for a 2-story home with upstairs laundry, $279 with first-floor laundry): the Premium 1-2-3 cleaning plus an assessment of the issue in one visit. Gas dryers and stacked or pedestal setups add their usual fee. If you book just a cleaning and our technician finds a problem: if the damage keeps us from cleaning, your visit becomes an assessment ($119) instead; if we can still clean, you can add an assessment for an upgrade, reroute, or minor damage for just $60. Repairs, parts, and replacement work are quoted separately for your approval."
 }]
};
// Dec 4 2026: Ultimate Protection was renamed Ultimate See-It-Clean. These are the answers as they
// read just before the rename, so saved answers nobody edited pick up the new name.
const BEFORE_ULTIMATE_RENAME = {
 "faq-1": {
  "question": "How much does it cost to get my dryer vent cleaned?",
  "answer": "Premium 1-2-3 See-It-Clean is $179 for a 1-story home, $219 for a 2-story with first-floor laundry, and $199 with second-floor laundry. Ultimate Protection is $299, $339, and $319. A Dryer Vent Safety Inspection is $119, $139, and $129, and the fee applies toward approved repairs. Vent-only Express cleaning, for when no dryer is installed, starts at $149."
 },
 "faq-2": {
  "question": "What is the cleaning process?",
  "answer": "Premium 1-2-3 See-It-Clean starts with a live camera inspection, cleans the lint screen and dryer cavity, runs a rotary brush along the full path from the appliance to the exterior termination with a sealed HEPA-filter vacuum (no blow-back into your home), and finishes with a post-clean camera check so you can see the result. Ultimate Protection adds exterior termination cleanout, a DryerFlex transition upgrade, before-and-after photos, a 3-year parts and labor warranty, and a 4-pack of wool dryer balls."
 },
 "faq-3": {
  "question": "Do you need to get on the roof?",
  "answer": "If your vent exits through the roof, let us know when you book, or choose “Not sure.” Ultimate Protection includes exterior termination cleanout, and your technician confirms what your vent needs on site. Please don't climb onto the roof to check."
 },
 "faq-4": {
  "question": "How long does it take to clean my dryer vent?",
  "answer": "Premium 1-2-3 takes about 60–90 minutes and Ultimate Protection about 120–135 minutes, depending on your home. Express vent-only visits take about 45–60 minutes. Gas, pedestal, and stacked setups add a little time, and a heavily restricted vent can take longer."
 },
 "faq-8": {
  "question": "Do you clean the inside of the dryer too?",
  "answer": "Yes. Premium 1-2-3 and Ultimate Protection include cleaning the lint screen and the dryer cavity, along with the full vent from the appliance to the termination. Express (no dryer installed) and Post-Service visits don't include the lint screen or cavity."
 },
 "faq-9": {
  "question": "Do you clean the transition hose?",
  "answer": "We inspect the transition hose behind the dryer during every visit. Ultimate Protection includes a DryerFlex transition upgrade with professional installation. Thin foil and vinyl hoses crush easily and aren't recommended."
 },
 "faq-23": {
  "question": "Do you show me a camera inspection or photos?",
  "answer": "Yes. Every See-It-Clean visit includes a live camera inspection before cleaning and a camera check after, so you can see inside the vent. Ultimate Protection also includes before-and-after photo documentation for your records, and the Dryer Vent Safety Inspection comes with a marked-up photo report."
 }
};
// Dec 4 2026: the airflow check became part of Ultimate See-It-Clean only. These are the answers as
// they read just before, so saved answers nobody edited follow the change.
const BEFORE_ULTIMATE_AIRFLOW = {
 "faq-5": {
  "question": "Where does my dryer vent exit the house?",
  "answer": "Dryer vents usually exit through an outside wall with a louvered or flapper cap, or up through the attic to a vent on the roof. Your technician locates the exact exit point during the visit and checks that air is flowing out."
 },
 "faq-26": {
  "question": "Do you provide proof of cleaning for home inspections or insurance?",
  "answer": "Yes! We provide official digital certificates of inspection and cleaning complete with airflow CFM measurements before/after and camera photos. This documentation satisfies buyer home inspection repair requests, landlords, and insurance requirements."
 },
 "faq-2": {
  "question": "What is the cleaning process?",
  "answer": "Premium 1-2-3 See-It-Clean starts with a live camera inspection, cleans the lint screen and dryer cavity, runs a rotary brush along the full path from the appliance to the exterior termination with a sealed HEPA-filter vacuum (no blow-back into your home), and finishes with a post-clean camera check so you can see the result. Ultimate See-It-Clean adds exterior termination cleanout, a DryerFlex transition upgrade, before-and-after photos, a 3-year parts and labor warranty, and a 4-pack of wool dryer balls."
 }
};
export function refreshFaqs(saved) {
  if (!Array.isArray(saved)) return saved;
  const latest = new Map(INITIAL_FAQS.map((x) => [x.id, x]));
  return saved.map((x) => {
    // An entry can list several earlier default wordings; any of them is refreshed.
    const old = [].concat(REVISED[x?.id] || [], BEFORE_ULTIMATE_RENAME[x?.id] || [], BEFORE_ULTIMATE_AIRFLOW[x?.id] || []).find((o) => o.answer === x?.answer);
    if (!old) return x;
    const now = latest.get(x.id);
    return { ...x, question: x.question === old.question ? now.question : x.question, answer: now.answer, keywords: now.keywords };
  });
}
