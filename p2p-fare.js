/* ---------------------------------------------------------------------------
 * Point-to-point fares: neither end is an airport.
 *
 * computeFare() in stripe-server.js prices a leg by looking a suburb up in a
 * zone table, which works because one end is always a hub. Between two
 * ordinary addresses there is no table to look in: 421 localities make about
 * 88,000 ordered pairs, so the price has to be computed instead of stored.
 *
 * It is computed from road distance and then SNAPPED TO A BAND, which is the
 * whole point. A metered price drifts with traffic and the chosen route, so
 * the same trip quoted twice gives two numbers; a banded price does not. The
 * customer is told one figure and that figure holds - the same promise
 * fares.json already makes for airport work ("Surge: None. The same fare
 * applies at any hour, including nights, weekends and public holidays").
 * There is deliberately no time-of-day loading anywhere in this file.
 *
 * The ladders below are not invented. They are the medians of the published
 * airport fares at each distance, so a point-to-point price sits on the same
 * curve the business already charges. Brisbane runs $10-20 dearer than the
 * Gold Coast at matched distance in the existing tables, so it keeps its own
 * ladder rather than being averaged into one.
 *
 * This module holds no suburb data of its own. The zone tables are passed in
 * from stripe-server.js, so there is exactly one copy of them on the server
 * and nothing to keep in sync. Distance comes from the caller, which is the
 * only part needing a paid API - that call stays server-side.
 * ------------------------------------------------------------------------ */

/* Sedan price by road distance, [maxKm, price]. The first row whose maxKm the
   trip is within wins. Past the last row there is no fixed fare. */
const LADDERS = {
  /* Gold Coast. The short end rests on very little evidence: OOL sits down at
     Coolangatta, so the published table holds only a handful of Gold Coast
     legs under 15 km, while most night-out work is 3-10 km through the middle
     of the Coast. Worth revisiting once real bookings exist. */
  gc:  [[8, 80], [15, 85], [20, 95], [30, 110], [40, 125], [50, 145], [65, 165], [85, 225]],
  /* Brisbane, including Logan, Ipswich, Redlands and the bay. */
  bne: [[15, 85], [20, 105], [30, 125], [40, 140], [50, 155], [65, 185], [85, 225]],
};

/* Past this there is no banded price and dispatch quotes the job by hand. The
   ladders stop here too; the constant exists so the caller can say why. */
const MAX_KM = 85;

/* What each class costs over the Sedan. The published tables price a class as
   a near-constant number of dollars rather than a percentage: the SUV is +$10
   to +$15 whether the trip is 1 km or 110 km, while its multiplier swings from
   1.06x to 1.87x. Flat dollars is therefore the honest model.
   Indexed to match VEHICLES, so this order must not be rearranged. */
const CLASS_ADDER = [
  0,    // Sedan
  15,   // SUV
  25,   // People Mover
  35,   // Luxury Sedan
  55,   // Luxury Minivan (+$45 until 13 Dec 2026)
  135,  // Mercedes Sprinter 10-Seater
  195,  // Mercedes Sprinter 14-Seater
  null, // Mercedes Sprinter 18-Seater: no banded price (QUOTE_ONLY)
  /* First Class Sedan (11 Dec 2026). Not the Sprinter 10's +135: on the
     shortest hop that is $215 against $115 for the Luxury Sedan. +100 lands
     on its airport fares through the middle of the ladder (40 km $225,
     65 km $265, the same as the zone tables). */
  100,
];

/* Slow or remote ground, where distance alone underprices the job. These are
   zones the rate tables already define rather than a new list to maintain:
   Gold Coast zone H is the hinterland (Tamborine, Springbrook, Natural Bridge
   and the like) and the Brisbane zones are the far west past Ipswich and the
   Bribie corridor. One flat loading, because what costs money is the slow
   road, not the extra kilometre. */
const OUTER_LOADING = 25;
const GC_OUTER_ZONES = new Set(["H"]);
const BM_OUTER_ZONES = new Set(["BW4", "BW5", "BN3", "BN4"]);

/* Day-trip destinations (2 Nov 2026): a regional zone that people visit from
   a hotel rather than fly into - Australia Zoo at Beerwah. Approved by Aman:
   Brisbane city to the zoo costs the same as Brisbane Airport to it, the whole
   Gold Coast costs the same as Gold Coast Airport to it, and the Sunshine
   Coast hotels are on the Gold Coast ladder by distance. Northside suburbs
   closer than BRISBANE_LADDER_KM stay on the Brisbane ladder, which is
   cheaper there; past BRISBANE_FLAT_KM (the far south and west) it is quoted
   by hand, because one flat fare would undercharge them. The fares
   themselves are the zone's LD_BNE_RATES / LD_OOL_RATES row, so they cannot
   drift from the airport fares the suburb page publishes. */
const DAY_TRIP_ZONES = new Set(["AZ"]);
const SUNSHINE_COAST_ZONES = new Set(["SC1", "SC2", "SC3", "SC4"]);
const BRISBANE_LADDER_KM = 65;
const BRISBANE_FLAT_KM = 95;

module.exports = function makeP2PFare(tables) {
  const {
    VEHICLES, VEHICLE_ALIASES, QUOTE_ONLY,
    SUBURBS, BM_SUBURB, LD_SUBURB, HUB_NAMES,
    LD_BNE_RATES = {}, LD_OOL_RATES = {},
  } = tables;

  const hubs = new Set(HUB_NAMES);

  /* Which ladder a trip is on. A trip that straddles the two cities takes
     Brisbane's, the dearer of the two at every band to 65 km - erring towards
     the higher price is the safe direction when a job spans both. */
  function regionOf(a, b) {
    /* Sunshine Coast, Toowoomba and Byron are long-haul runs on their own
       hand-set rates. They do not belong on a metropolitan ladder. */
    if (LD_SUBURB[a] || LD_SUBURB[b]) return null;
    if (BM_SUBURB[a] || BM_SUBURB[b]) return "bne";
    if (SUBURBS[a] && SUBURBS[b]) return "gc";
    return null; // at least one end is somewhere we hold no zone for
  }

  function outerLoading(a, b) {
    for (const s of [a, b]) {
      if (SUBURBS[s] && GC_OUTER_ZONES.has(SUBURBS[s][0])) return OUTER_LOADING;
      if (BM_SUBURB[s] && BM_OUTER_ZONES.has(BM_SUBURB[s])) return OUTER_LOADING;
    }
    return 0;
  }

  /* One end in a day-trip zone and the other somewhere we price from. */
  function dayTrip(a, b) {
    const za = LD_SUBURB[a], zb = LD_SUBURB[b];
    if (DAY_TRIP_ZONES.has(za) && !DAY_TRIP_ZONES.has(zb)) return { zone: za, other: b };
    if (DAY_TRIP_ZONES.has(zb) && !DAY_TRIP_ZONES.has(za)) return { zone: zb, other: a };
    return null;
  }

  function dayTripQuote({ zone, other }, km, vi, adder) {
    const d = Number(km);
    if (!Number.isFinite(d) || d <= 0) return { fare: null, reason: "no_distance" };
    const dist = Math.round(d * 10) / 10;
    const flat = (rates, why) => (rates && rates[vi] != null)
      ? { fare: rates[vi], reason: null, region: why, km: dist }
      : { fare: null, reason: "outside_banded_area" };
    if (SUBURBS[other]) return flat(LD_OOL_RATES[zone], "day_trip_gc");
    if (BM_SUBURB[other]) {
      if (dist > BRISBANE_FLAT_KM) return { fare: null, reason: "over_max_km" };
      if (dist > BRISBANE_LADDER_KM) return flat(LD_BNE_RATES[zone], "day_trip_bne");
      const row = LADDERS.bne.find(([max]) => dist <= max);
      return { fare: row[1] + adder, reason: null, region: "bne", band: row[0], base: row[1], adder, loading: 0, km: dist };
    }
    if (SUNSHINE_COAST_ZONES.has(LD_SUBURB[other])) {
      if (dist > MAX_KM) return { fare: null, reason: "over_max_km" };
      const row = LADDERS.gc.find(([max]) => dist <= max);
      return { fare: row[1] + adder, reason: null, region: "gc", band: row[0], base: row[1], adder, loading: 0, km: dist };
    }
    return { fare: null, reason: "outside_banded_area" };
  }

  /* Returns { fare, reason, ... }. fare is a whole number of AUD, or null when
     there is no fixed price and the job has to be quoted by hand. reason is
     always set when fare is null, so the caller can say something useful
     rather than fail blankly. */
  function quote({ pickupSuburb, dropoffSuburb, km, vehicle, sameSuburb }) {
    const name = (VEHICLE_ALIASES && VEHICLE_ALIASES[vehicle]) || vehicle;
    if (QUOTE_ONLY.has(name)) return { fare: null, reason: "vehicle_quoted_by_hand" };
    const vi = VEHICLES.indexOf(name);
    if (vi === -1) return { fare: null, reason: "unknown_vehicle" };
    const adder = CLASS_ADDER[vi];
    if (adder == null) return { fare: null, reason: "vehicle_has_no_band_price" };

    const a = String(pickupSuburb == null ? "" : pickupSuburb).trim();
    const b = String(dropoffSuburb == null ? "" : dropoffSuburb).trim();
    if (!a || !b) return { fare: null, reason: "missing_endpoint" };
    /* The same suburb at both ends is the same place - unless the caller has
       established that the two street addresses differ (26 Nov 2026, Aman:
       "do 1"). Then it is an ordinary short trip, a hotel to a restaurant,
       and prices on its measured distance like any other: the lowest band. */
    if (a === b && !sameSuburb) return { fare: null, reason: "same_place" };

    /* An airport or the cruise terminal at either end makes this an airport
       transfer, and it must price from the published table, never from here.
       Without this a hinterland run to a street beside the terminal would come
       out cheaper than the same run to the terminal itself, and the published
       suburb pages would show customers the difference. The caller is expected
       to resolve a coordinate within a few km of a terminal to that hub name,
       since this check can only see the name it is given. */
    if (hubs.has(a) || hubs.has(b)) return { fare: null, reason: "airport_leg_use_computeFare" };

    const trip = dayTrip(a, b);
    if (trip) return dayTripQuote(trip, km, vi, adder);

    const region = regionOf(a, b);
    if (!region) return { fare: null, reason: "outside_banded_area" };

    const d = Number(km);
    if (!Number.isFinite(d) || d <= 0) return { fare: null, reason: "no_distance" };
    /* One decimal place, matching how fares.json records distance, so which
       band a trip lands in never turns on floating point noise. */
    const dist = Math.round(d * 10) / 10;
    if (dist > MAX_KM) return { fare: null, reason: "over_max_km" };

    const row = LADDERS[region].find(([max]) => dist <= max);
    if (!row) return { fare: null, reason: "over_max_km" };

    const loading = outerLoading(a, b);
    return {
      fare: row[1] + adder + loading,
      reason: null,
      region, band: row[0], base: row[1], adder, loading, km: dist,
    };
  }

  /* The same answer shaped like computeFare, for callers wanting just a number. */
  const fare = (args) => quote(args).fare;

  return { quote, fare, LADDERS, CLASS_ADDER, MAX_KM, OUTER_LOADING };
};

module.exports.LADDERS = LADDERS;
module.exports.CLASS_ADDER = CLASS_ADDER;
module.exports.MAX_KM = MAX_KM;
module.exports.OUTER_LOADING = OUTER_LOADING;
