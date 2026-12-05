/* ---------------------------------------------------------------------------
 * The point-to-point quote endpoint, and a self-test for the Google key.
 *
 * Joins the two halves: route-distance.js finds the road distance, p2p-fare.js
 * turns it into a banded fixed price. Neither knows about HTTP; this file is
 * the only part that does.
 *
 * Mounted in a try/catch from stripe-server.js, like blog-feed.js, so if it
 * throws on boot one line is logged and the site carries on taking bookings.
 * It adds no middleware of its own - stripe-server.js already parses JSON
 * globally - and it touches nothing on the payment path.
 *
 * Trust model, worth being explicit about: the browser sends the two places it
 * resolved through Google Places, each with coordinates and the priced suburb
 * that suburbFromComponents() matched. The server does not take a price from
 * the browser - it recomputes the distance from those coordinates and prices
 * it here. A customer could still nominate a different suburb than they mean,
 * but that is the same trust the airport booking form already places in the
 * suburb a customer picks, and dispatch sees the real address either way.
 *
 * What this file does NOT do yet: /create-checkout still has to recompute the
 * fare before charging, exactly as it does with computeFare today. A quote
 * from here is a quote, not a price anyone can pay.
 * ------------------------------------------------------------------------ */
module.exports = function installP2P(ctx) {
  const {
    app, requireAdmin,
    VEHICLES, VEHICLE_ALIASES, QUOTE_ONLY,
    SUBURBS, BM_SUBURB, LD_SUBURB, LD_BNE_RATES, LD_OOL_RATES, HUB_NAMES,
  } = ctx;

  const fares = require("./p2p-fare")({
    VEHICLES, VEHICLE_ALIASES, QUOTE_ONLY,
    SUBURBS, BM_SUBURB, LD_SUBURB, LD_BNE_RATES, LD_OOL_RATES, HUB_NAMES,
  });
  /* Injectable so the tests can drive every answer Google can give without a
     key and without the network. */
  const roads = ctx.roads || require("./route-distance")({});

  /* Where the banded fares have no answer (5 Dec 2026, Aman: "point to point
     pricing should be working from any suburb in south east queensland and
     northern NSW and should calculate on KM price we have decided").
     The bands only cover two listed suburbs up to 85 km apart, so a trip from
     a suburb that is not on the list (Upper Mount Gravatt to Burleigh Heads),
     one that touches the Sunshine Coast, Toowoomba or Byron, or one longer
     than 85 km used to be turned away to a hand quote. Those now price from
     the road-distance table in km-fare.js - the one airport transfers to
     unlisted addresses already use - to its 300 km limit.
     What does NOT change: two listed suburbs within the bands keep the banded
     fare, an airport or the cruise terminal at either end is still an airport
     transfer, and the 18-seater is still quoted by hand between suburbs. */
  const { kmFare, MAX_KM: KM_MAX } = require("./km-fare");
  const BY_DISTANCE = new Set(["outside_banded_area", "over_max_km"]);
  const isListed = (s) => !!((SUBURBS && SUBURBS[s]) || (BM_SUBURB && BM_SUBURB[s]) || (LD_SUBURB && LD_SUBURB[s]));
  /* Where we drive: south-east Queensland and northern NSW, roughly Hervey Bay
     down to Yamba and west to Dalby. MUST match GP_AREA in index.html, which
     keeps the address suggestions to the same box. */
  const AREA = { south: -30.0, west: 150.5, north: -25.0, east: 153.75 };
  const num = (v) => (v === "" || v == null || typeof v === "boolean" || !Number.isFinite(+v) ? null : +v);
  /* Everything about a distance-priced trip that can be refused for nothing.
     A place that is not on our list must come with the coordinates of the
     address Google resolved - a bare name we do not know could be anywhere -
     and any coordinates given must be inside the area we drive. */
  function distanceProblem(from, to) {
    for (const p of [from, to]) {
      const lat = num(p.lat), lng = num(p.lng);
      if (lat == null || lng == null) { if (!isListed(p.suburb)) return "need_address"; continue; }
      if (lat < AREA.south || lat > AREA.north || lng < AREA.west || lng > AREA.east) return "outside_service_area";
    }
    return null;
  }
  /* The banded fare where there is one, otherwise the distance table. */
  function fareOf(from, to, km, vehicle, same) {
    const q = fares.quote({ pickupSuburb: from.suburb, dropoffSuburb: to.suburb, km, vehicle, sameSuburb: same });
    if (q.fare != null || !BY_DISTANCE.has(q.reason)) return q;
    const d = Number(km);
    if (!Number.isFinite(d) || d <= 0) return { fare: null, reason: "no_distance" };
    if (d > KM_MAX) return { fare: null, reason: "over_max_km" };
    const f = kmFare(d, VEHICLES.indexOf((VEHICLE_ALIASES && VEHICLE_ALIASES[vehicle]) || vehicle));
    return f == null ? { fare: null, reason: "over_max_km" } : { fare: f, reason: null, byDistance: true, km: d };
  }

  /* Why a quote could not be given, in words a customer should see. Anything
     not listed here falls back to the generic line: these strings end up in
     front of people, so a reason we did not anticipate must not leak out. */
  const SPOKEN = {
    over_max_km: "That trip is longer than we price online — send it to us and we will quote it, usually within the hour.",
    outside_banded_area: "One of those addresses is outside the area we price online. Send us the details and we will quote it by hand.",
    outside_service_area: "One of those addresses is outside south-east Queensland and northern New South Wales, where we price online. Send us the details and we will quote it by hand.",
    need_address: "Please choose the address from the suggestions so we can measure the trip.",
    airport_leg_use_computeFare: "That is an airport transfer — please use the airport booking form, which has a fixed published fare.",
    vehicle_quoted_by_hand: "The 18-seater is priced for each job. Send us the details and we will come back with a fixed quote.",
    same_place: "The pick-up and drop-off look like the same place.",
  };
  const FALLBACK = "We could not price that one automatically. Send us the details and we will quote it, usually within the hour.";

  /* Distance failures are ours, not the customer's, and they all mean the same
     thing from the outside: ask us. They are separated in the log, not here. */
  const NO_DISTANCE = "We could not work out the distance just now. Send us the details and we will quote it, usually within the hour.";

  /* An endpoint as the page sends it: the priced suburb, the street address,
     and coordinates when the pick came through Google. A suburb chosen from
     the form's own list has no coordinates, so the address string is what the
     distance lookup falls back to. */
  const place = (p) => ({
    lat: p && p.lat, lng: p && p.lng,
    suburb: String((p && (p.suburb || p.locality)) || "").trim(),
    address: String((p && p.address) || "").trim().slice(0, 200),
  });

  /* Two ends in the same suburb (26 Nov 2026). A hotel to a restaurant in
     one suburb is the commonest night-out trip, and it used to be turned away
     as "the same place" because both ends carry the same suburb name. It is a
     real trip when the two ends are really apart: two sets of coordinates
     more than a few tens of metres from each other, or - with no coordinates
     - two different street addresses, neither of them just the suburb. */
  const flatAddr = (v) => String(v == null ? "" : v).trim().replace(/\s+/g, " ").toLowerCase();
  const coord = (v) => (v === "" || v == null || !Number.isFinite(+v) ? null : +v);
  function apart(from, to) {
    const a = [coord(from.lat), coord(from.lng)], b = [coord(to.lat), coord(to.lng)];
    if (a[0] != null && a[1] != null && b[0] != null && b[1] != null) {
      return Math.abs(a[0] - b[0]) > 0.0003 || Math.abs(a[1] - b[1]) > 0.0003;
    }
    const bare = (p) => !p.address || flatAddr(p.address) === flatAddr(p.suburb) || flatAddr(p.address) === flatAddr(p.suburb + ", QLD, Australia");
    return !bare(from) && !bare(to) && flatAddr(from.address) !== flatAddr(to.address);
  }

  /* The vehicles the fare engine can price, in VEHICLES order. The quote-only
     18-seater stays in the list as null so the page's grid lines up. */
  const priceable = VEHICLES.filter((v) => !QUOTE_ONLY.has(v));

  /* Distance for a pair, as the page or a booking describes it. A suburb
     picked from the form's list arrives as "<suburb>, QLD, Australia"; the
     Byron suburbs are in New South Wales, and now that they can be priced
     between suburbs Google is told so rather than left to guess. */
  const NSW_ZONES = new Set(["BYR"]);
  const named = (p) => {
    const plain = !p.address || flatAddr(p.address) === flatAddr(p.suburb + ", QLD, Australia");
    if (plain && LD_SUBURB && NSW_ZONES.has(LD_SUBURB[p.suburb])) return p.suburb + " NSW, Australia";
    return p.address || p.suburb + ", QLD, Australia";
  };
  const roadFor = (from, to) => roads.distance(
    from.lat != null && from.lng != null ? { lat: from.lat, lng: from.lng } : { address: named(from) },
    to.lat != null && to.lng != null ? { lat: to.lat, lng: to.lng } : { address: named(to) });

  app.post("/p2p-quote", async (req, res) => {
    try {
      const b = req.body || {};
      const from = place(b.pickup), to = place(b.dropoff);
      const vehicle = String(b.vehicle || "").trim();

      if (!from.suburb || !to.suburb) {
        return res.status(400).json({ error: "Please choose both addresses from the suggestions so we can price the trip." });
      }

      /* Price the trip before spending a Routes call on it. Everything that
         can be refused from the names alone - an airport at either end, the
         18-seater, an unknown vehicle, a region we do not band - is refused
         here for nothing. The distance is only worth buying once the trip is
         one we could actually price. With no vehicle named, the Sedan stands
         in: every refusal that is about the route, not the vehicle, shows on it. */
      /* same suburb, but two addresses that are really apart: an ordinary trip */
      const same = from.suburb === to.suburb && apart(from, to);
      const dry = fares.quote({ pickupSuburb: from.suburb, dropoffSuburb: to.suburb, km: 1, vehicle: vehicle || "Sedan", sameSuburb: same });
      if (dry.fare == null && dry.reason !== "no_distance") {
        /* no banded fare for these two places: the distance table, if the
           trip is one we can measure and is inside the area we drive */
        const why = BY_DISTANCE.has(dry.reason) ? distanceProblem(from, to) : dry.reason;
        if (why) return res.status(422).json({ error: SPOKEN[why] || FALLBACK, reason: why });
      }

      const road = await roadFor(from, to);
      /* two addresses the road measure puts on top of each other are the same place after all */
      if (same && (road.km === 0 || (road.km == null && road.reason === "no_route"))) {
        return res.status(422).json({ error: SPOKEN.same_place, reason: "same_place" });
      }
      if (road.km == null) {
        console.error("p2p quote: no distance (" + road.reason + ") for " +
          from.suburb + " -> " + to.suburb);
        return res.status(503).json({ error: NO_DISTANCE, reason: road.reason });
      }

      const priced = (v) => fareOf(from, to, road.km, v, same);
      const BANDED = "Per vehicle, one way, GST and road tolls included. The same fare at any hour.";
      const DISTANCE = "Per vehicle, one way, GST and road tolls included. Priced on the road distance - the same fare at any hour.";

      /* No vehicle: the whole ladder at once, for the page's vehicle grid. */
      if (!vehicle) {
        const each = VEHICLES.map((v) => (QUOTE_ONLY.has(v) ? null : priced(v)));
        const all = each.map((q) => (q ? q.fare : null));
        if (all.every((f) => f == null)) {
          const why = priced(priceable[0]).reason;
          return res.status(422).json({ error: SPOKEN[why] || FALLBACK, reason: why, km: road.km });
        }
        const byDistance = each.some((q) => q && q.byDistance);
        return res.json(Object.assign({
          km: road.km, minutes: road.minutes, pickup: from.suburb, dropoff: to.suburb,
          fares: all,
          vehicles: VEHICLES.slice(),
          basis: byDistance ? DISTANCE : BANDED,
        }, byDistance ? { pricedOn: "distance" } : {}));
      }

      const q = priced(vehicle);
      if (q.fare == null) {
        return res.status(422).json({ error: SPOKEN[q.reason] || FALLBACK, reason: q.reason, km: road.km });
      }

      res.json(Object.assign({
        fare: q.fare,
        km: road.km,
        minutes: road.minutes,
        vehicle,
        pickup: from.suburb,
        dropoff: to.suburb,
        /* The same 10% the airport form gives, applied by the caller that
           builds the booking - published here so the page can show it. */
        returnTotal: Math.round(q.fare * 2 * 0.9),
        basis: q.byDistance ? DISTANCE : BANDED,
      }, q.byDistance ? { pricedOn: "distance" } : {}));
    } catch (err) {
      console.error("p2p quote:", err);
      res.status(500).json({ error: FALLBACK });
    }
  });

  /* The fare for a booking as /create-checkout and /request-booking see it,
     measured again rather than taken from the page: the distance is cached,
     so this costs nothing, and it means a tampered quotedTotal is caught by the
     same quoteCheck that guards airport bookings. null means "not priceable
     here" - exactly what computeFare returns for a trip it cannot price. */
  async function fareFor(b) {
    const p = b && b.p2p;
    if (!p || typeof p !== "object") return null;
    const from = place(p.pickup), to = place(p.dropoff);
    if (!from.suburb || !to.suburb) return null;
    const same = from.suburb === to.suburb && apart(from, to);
    const dry = fares.quote({ pickupSuburb: from.suburb, dropoffSuburb: to.suburb, km: 1, vehicle: b.vehicle, sameSuburb: same });
    if (dry.fare == null && dry.reason !== "no_distance" && (!BY_DISTANCE.has(dry.reason) || distanceProblem(from, to))) return null;
    const road = await roadFor(from, to);
    if (road.km == null) {
      console.error("p2p fare: no distance (" + road.reason + ") for " + from.suburb + " -> " + to.suburb);
      return null;
    }
    const q = fareOf(from, to, road.km, b.vehicle, same);
    /* Left on the booking, as km-routes.js does, so the office email says
       this one was priced by distance and over how many kilometres. */
    if (q.fare != null && q.byDistance) b.kmRoad = Math.round(road.km);
    return q.fare;
  }

  /* ---- self-test ---------------------------------------------------------
     Admin only. Runs one real lookup end to end so the Google key, its IP
     restriction, the Routes API and billing can all be confirmed in a single
     request - rather than discovering which of the four is wrong by watching
     the booking form misbehave. Uses a fixed, short, well-known pair. */
  if (typeof requireAdmin === "function") {
    app.get("/admin/p2p-selftest", requireAdmin, async (req, res) => {
      const from = { lat: -28.0330, lng: 153.4300, suburb: "Broadbeach" };
      const to   = { lat: -27.9990, lng: 153.4290, suburb: "Surfers Paradise" };
      const started = Date.now();
      const road = await roads.distance(from, to);
      const ms = Date.now() - started;
      const q = road.km == null ? null
        : fares.quote({ pickupSuburb: from.suburb, dropoffSuburb: to.suburb, km: road.km, vehicle: "Sedan" });
      res.json({
        keyConfigured: roads.enabled,
        trip: "Broadbeach -> Surfers Paradise, Sedan",
        km: road.km,
        minutes: road.minutes,
        cached: road.cached === true,
        reason: road.reason || null,
        fare: q ? q.fare : null,
        tookMs: ms,
        /* What to do about the most common answers, so the result is
           actionable without going back to the documentation. */
        hint: road.km != null ? "Working."
          : road.reason === "no_key" ? "GOOGLE_ROUTES_KEY is not set on this service."
          : road.reason === "http_403" ? "The key is refused: it is probably restricted to HTTP referrers rather than this service's outbound IPs, or the Routes API is not enabled on the project."
          : road.reason === "http_400" ? "Google rejected the request itself - the key may be fine; check the server log."
          : road.reason === "timeout" ? "Google did not answer in time. Try again; if it persists the service may have no outbound route."
          : "See the server log for the full error.",
      });
    });
  }

  console.log("p2p: quote endpoint ready" +
    (roads.enabled ? "" : " (distance OFF — set GOOGLE_ROUTES_KEY)"));
  return { on: true, distanceEnabled: roads.enabled, fareFor };
};
