import test from "node:test";
import assert from "node:assert/strict";
import { initialSession, turn } from "../shared/conversation.mjs";
import { DEFAULT_CONFIG, INITIAL_FAQS, serviceQuote, bookingQuote, withConfigDefaults } from "../shared/domain.mjs";
import { refreshFaqs } from "../shared/faqs.mjs";
import { SERVICE_CATALOG } from "../shared/catalog.mjs";

const config = { ...DEFAULT_CONFIG, serviceZips: ["85326"], pricesAcknowledged: true, scheduleAcknowledged: true, bookingEnabled: true };
const say = (messages, cfg = config) => {
  let s = initialSession(), r;
  for (const m of messages) {
    r = turn(m, s, cfg, INITIAL_FAQS);
    s = r.session;
  }
  return r;
};
const address = "100 W Test St, Buckeye, AZ 85326";
const home = (stories, floor, power, symptom = "Dries in one normal cycle") =>
  ["Have Dryer", "No", stories, ...(stories === "2-Story" ? [floor] : []), power, "Standard", symptom, "No signs"];

test("the package offer shows Premium 1-2-3 and Ultimate See-It-Clean with prices for this home", () => {
  const r = say(["Dryer Vent Cleaning", ...home("1-Story", null, "Electric")]);
  assert.deepEqual(r.options, ["Select Premium 1-2-3 ⭐ ($179)", "Select Ultimate See-It-Clean ($299)", "Compare Packages", "More services"]);
  assert.match(r.reply, /live camera inspection/);
  assert.equal(r.suggested, "Select Premium 1-2-3 ⭐ ($179)");
  // The card opens on the airflow estimate, then BOB's pick, then the other package.
  assert.equal(r.card.airflow.level, "clear");
  assert.deepEqual(r.card.picks.map((p) => [p.family, p.price, p.recommended]), [["premium", "$179", true], ["ultimate", "$299", false]]);
});

test("picking a package asks for the address before details and acceptance", () => {
  const picked = say(["Dryer Vent Cleaning", ...home("1-Story", null, "Electric"), "Ultimate See-It-Clean · $299"]);
  assert.equal(picked.session.package, "ultimate");
  assert.equal(picked.session.serviceAccepted, false);
  assert.equal(picked.session.pending, "serviceAddress");
  const details = turn(address, picked.session, config, INITIAL_FAQS);
  assert.deepEqual(details.options.slice(0, 1), ["Accept"]);
  const accepted = turn("Accept", details.session, config, INITIAL_FAQS);
  assert.equal(accepted.action, "contact");
});

test("exact price comes from the home: 2-story, upstairs laundry, gas dryer", () => {
  const r = say(["Dryer Vent Cleaning", ...home("2-Story", "2nd Floor", "Gas"), "Premium 1-2-3 · $199", address]);
  assert.match(r.reply, /\*\*Premium 1-2-3 See-It-Clean \(2 Story, Upstairs\) — \$248\*\*/, "the title shows the final calculated price");
  assert.match(r.reply, /Premium 1-2-3 See-It-Clean \(2 Story, Upstairs\): \$199/);
  assert.match(r.reply, /Gas Appliance Safety Procedure: \$49\n\*\*Total: \$248\*\*/);
});

test("1-story electric home gets the base price with no gas fee", () => {
  const r = say(["Dryer Vent Cleaning", ...home("1-Story", null, "Electric"), "Premium 1-2-3 · $179", address]);
  assert.match(r.reply, /Premium 1-2-3 See-It-Clean — \$179/);
  assert.doesNotMatch(r.reply, /Gas Appliance/);
});

test("a package picked before the questions still asks them, then shows exact details", () => {
  const r = say(["Ultimate See-It-Clean", address, ...home("2-Story", "1st Floor", "Electric").filter((m) => m !== "Dries in one normal cycle")]);
  assert.equal(r.session.stage, "details");
  assert.match(r.reply, /Ultimate See-It-Clean \(2 Story\) — \$339/);
});

test("no dryer installed turns a See-It-Clean pick into Express", () => {
  const r = say(["Ultimate See-It-Clean", address, "No Dryer", "1-Story", "Side Wall Vent", "No signs"]);
  assert.match(r.reply, /Express Vent Cleaning/);
  assert.match(r.reply, /\$149/);
  assert.equal(r.session.package, "express");
});

test("birds or a nest offer Nest Removal and Full System Restoration", () => {
  const r = say(["There's a bird nest in my dryer vent", "Have Dryer Installed", "1-Story Home", "Electric Dryer"]);
  assert.deepEqual(r.options.slice(0, 2), ["Nest Removal + Cleaning · $389", "Full System Restoration · $599"]);
  assert.deepEqual(r.card.picks.map((p) => p.family), ["nest", "restoration"]);
  const picked = turn("Full System Restoration · $599", r.session, config, INITIAL_FAQS);
  assert.equal(picked.session.package, "restoration");
  assert.equal(picked.session.pending, "serviceAddress");
});

test("an urgent clog goes to the safety check, then the office by phone; a regular cleaning stays one tap away", () => {
  const r = say(["My dryer vent is completely clogged, I need help asap", "Yes, everyone is safe", "No, it's turned off now"]);
  assert.equal(r.action, "call_office");
  assert.deepEqual(r.options, ["Book a Cleaning"]);
  assert.match(r.reply, /Please call our office at \*\*\(623\) 294-1826\*\*/);
  assert.doesNotMatch(r.reply, /after-hours|on-call|same-day|\$199|\$349/i, "no same-day or on-call offer");
  const regular = turn("Schedule regular cleaning", r.session, config, INITIAL_FAQS);
  assert.equal(regular.session.intent, "cleaning");
  assert.equal(regular.session.pending, "recentService");
});

test("More services lists the Safety Inspection, Express, Post-Service, Nest and Restoration (no same-day emergency)", () => {
  const r = say(["Dryer Vent Cleaning", "More services"]);
  assert.deepEqual(r.options, ["Safety Inspection · $119+", "Express · $149+", "Post-Service · $159+", "Nest Removal + Cleaning · $389", "Full System Restoration · $599", "Back to packages"]);
});

test("unreviewed prices are not shown in the package menu", () => {
  const r = say(["Dryer Vent Cleaning", ...home("1-Story", null, "Electric")], { ...config, pricesAcknowledged: false });
  assert.doesNotMatch(r.reply, /\$(179|299)/);
  assert.match(r.reply, /verify/);
});

test("the $119 assessment stays fixed, and is $60 when added to a cleaning", () => {
  const gas = { power: "Gas", stories: "1-story", hasDryer: "Yes" };
  assert.equal(serviceQuote("assessment", config, { property: gas }).priceCents, 11900, "no gas fee on a standalone assessment");
  const both = serviceQuote("bundle", config, { package: "premium", property: gas });
  assert.equal(both.priceCents, 17900 + 4900 + 6000, "the cleaning keeps its gas fee; the assessment is $60");
  assert.equal(both.lineItems.find((l) => l.id === "assessment-with-cleaning").cents, 6000);
  for (const [property, total] of [[{ stories: "1-story" }, 23900], [{ stories: "2-story", laundryFloor: "2nd floor" }, 25900], [{ stories: "2-story", laundryFloor: "1st floor" }, 27900]]) {
    assert.equal(serviceQuote("bundle", config, { package: "premium", property }).priceCents, total, "Cleaning + Assessment by home size");
  }
  const q = bookingQuote("cleaning", config, { package: "restoration", property: gas, addOns: { fogging: true, toolRetrieval: true }, travelFeeCents: 2500 });
  assert.deepEqual(q.lineItems.map((l) => l.id), ["restoration", "addon-gas", "addon-tool", "travel-fee"], "fogging already included in Restoration");
  assert.equal(q.totalCents, 59900 + 4900 + 6900 + 2500);
  assert.equal(q.durationMins, 150 + 15 + 30);
});

test("Ultimate Protection is now Ultimate See-It-Clean, and the old name still picks it", () => {
  assert.ok(SERVICE_CATALOG.filter((x) => x.family === "ultimate").every((x) => x.name.startsWith("Ultimate See-It-Clean")));
  for (const typed of ["Ultimate Protection", "Select Ultimate Protection ($299)", "Ultimate See-It-Clean"]) {
    const r = say(["Dryer Vent Cleaning", ...home("1-Story", null, "Electric"), typed]);
    assert.equal(r.session.package, "ultimate", typed);
  }
});

test("saved Services rows with the old Ultimate name take the new one; office-typed names stand", () => {
  const saved = SERVICE_CATALOG.map((x) => x.family !== "ultimate" ? x
    : x.id === "ultimate-2up" ? { ...x, name: "Ultimate (our own wording)" }
      : { ...x, name: x.name.replace("Ultimate See-It-Clean", "Ultimate Protection"), priceCents: x.priceCents + 1000 });
  const byId = Object.fromEntries(withConfigDefaults({ services: saved }).services.map((x) => [x.id, x]));
  assert.equal(byId["ultimate-1"].name, "Ultimate See-It-Clean");
  assert.equal(byId["ultimate-2"].name, "Ultimate See-It-Clean (2 Story)");
  assert.equal(byId["ultimate-1"].priceCents, 30900, "the office's price is kept");
  assert.equal(byId["ultimate-2up"].name, "Ultimate (our own wording)");
});

test("saved FAQ answers from before the Ultimate rename get the new name; edited ones stand", () => {
  // faq-26 has named Ultimate only since the airflow check moved to it (tested below).
  const now = INITIAL_FAQS.filter((f) => f.answer.includes("Ultimate See-It-Clean") && f.id !== "faq-26");
  assert.ok(now.length >= 7);
  // Before the rename the answers didn't list the airflow check yet.
  const saved = now.map((f) => ({ ...f, answer: f.answer.replaceAll("Ultimate See-It-Clean", "Ultimate Protection").replace("an airflow check at the outlet after cleaning, ", "") }));
  refreshFaqs(saved).forEach((f, i) => assert.equal(f.answer, now[i].answer, f.id));
  const edited = { ...saved[0], answer: `${saved[0].answer} Call us.` };
  assert.equal(refreshFaqs([edited])[0].answer, edited.answer);
});

test("Ultimate See-It-Clean lists the airflow check; saved wording from before it updates, edited wording stands", () => {
  const before = (text) => text.replace(/(?:an )?airflow check at the outlet after cleaning, /, "");
  const ultimate = SERVICE_CATALOG.filter((x) => x.family === "ultimate");
  assert.equal(ultimate.length, 3);
  for (const x of ultimate) assert.match(x.description, /termination cleanout for maximum airflow, airflow check at the outlet after cleaning, DryerFlex/);
  for (const x of SERVICE_CATALOG.filter((x) => x.family === "premium")) assert.doesNotMatch(x.description, /airflow/i);

  const saved = { ...DEFAULT_CONFIG, services: SERVICE_CATALOG.map((x) => (x.family === "ultimate" ? { ...x, description: before(x.description) } : x)) };
  const services = withConfigDefaults(saved).services;
  for (const x of ultimate) assert.equal(services.find((y) => y.id === x.id).description, x.description, x.id);
  const edited = { ...saved, services: saved.services.map((x) => (x.id === "ultimate-1" ? { ...x, description: "Office wording." } : x)) };
  assert.equal(withConfigDefaults(edited).services.find((x) => x.id === "ultimate-1").description, "Office wording.");

  const pitch = DEFAULT_CONFIG.upsells.ultimatePitch;
  assert.match(pitch, /^exterior termination cleanout, an airflow check at the outlet after cleaning, a DryerFlex/);
  assert.equal(withConfigDefaults({ ...DEFAULT_CONFIG, upsells: { ...DEFAULT_CONFIG.upsells, ultimatePitch: before(pitch) } }).upsells.ultimatePitch, pitch);
  assert.equal(withConfigDefaults({ ...DEFAULT_CONFIG, upsells: { ultimatePitch: "Office pitch." } }).upsells.ultimatePitch, "Office pitch.");

  const faq = INITIAL_FAQS.find((f) => f.id === "faq-2");
  assert.match(faq.answer, /Ultimate See-It-Clean adds exterior termination cleanout, an airflow check at the outlet after cleaning,/);
  assert.equal(refreshFaqs([{ ...faq, answer: before(faq.answer) }])[0].answer, faq.answer);
});

test("FAQ answers don't promise an airflow check outside Ultimate See-It-Clean; saved older wording updates", () => {
  const current = (id) => INITIAL_FAQS.find((f) => f.id === id);
  assert.doesNotMatch(current("faq-5").answer, /air is flowing|airflow/i);
  assert.doesNotMatch(current("faq-26").answer, /CFM|before\/after/);
  assert.match(current("faq-26").answer, /With Ultimate See-It-Clean, they also include an airflow check at the outlet after cleaning\./);
  const before = {
    "faq-5": "Dryer vents usually exit through an outside wall with a louvered or flapper cap, or up through the attic to a vent on the roof. Your technician locates the exact exit point during the visit and checks that air is flowing out.",
    "faq-26": "Yes! We provide official digital certificates of inspection and cleaning complete with airflow CFM measurements before/after and camera photos. This documentation satisfies buyer home inspection repair requests, landlords, and insurance requirements.",
  };
  for (const [id, answer] of Object.entries(before)) {
    const saved = { ...current(id), answer, status: "approved" };
    const [refreshed] = refreshFaqs([saved]);
    assert.equal(refreshed.answer, current(id).answer, id);
    assert.equal(refreshed.status, "approved", id);
    const edited = { ...saved, answer: `${answer} Call us.` };
    assert.equal(refreshFaqs([edited])[0].answer, edited.answer, id);
  }
});
