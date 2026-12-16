import { useEffect, useMemo, useState } from "react";
import Head from "next/head";
import Link from "next/link";
import { useRouter } from "next/router";
import supabase from "../../lib/supabaseClient";
import { computeWasteRisk } from "../../lib/computeWasteRisk"; // tour sample data only
import { loadCurrentInventory } from "../../lib/currentInventory";
import { computeWasteResolution } from "../../lib/computeWasteResolution";
import { saveWasteConfirmationResponse } from "../../lib/saveWasteConfirmationResponse";
import { addPendingWasteDisposal, buildWasteAssessmentCard, selectWasteCardConfirmations } from "../../lib/wasteAssessmentCard";
import { projectedWasteForSavedTicket } from "../../lib/ai/recommendationWaste";
import { useWeekInReview } from "../../lib/useWeekInReview";
import PassDashboard from "../../components/dashboard/PassDashboard";
import WasteConfirmationModal from "../../components/dashboard/WasteConfirmationModal";
import ProjectionHolidayPrompt from "../../components/dashboard/ProjectionHolidayPrompt";
import TourOverlay from "../../components/TourOverlay";
import { useTour } from "../../lib/useTour";
import { fetchSampleData, SAMPLE_AI_RECOMMENDATIONS } from "../../lib/seedSampleData";
import UniversalSearch from "../../components/UniversalSearch";
import useSWR from "swr";
import { useGuardedAccount } from "../../lib/useAccount";
import { loadRestaurantTimezone, restaurantLocalDate } from "../../lib/restaurantTime";
import { dashboardClock, dashboardMonth, trailingDashboardWeek } from "../../lib/dashboardCalendar";
import { eligibleAnalyticsSales } from "../../lib/analyticsReporting";
import { useRedesign } from "../../lib/redesign";
import RdDashboard from "../../components/redesign/RdDashboard";
import RdShortfallPopup from "../../components/redesign/RdShortfallPopup";
import { toRdTickets, toRunningOut, toRecentUpdates } from "../../lib/rdDashboardAdapters";
import { useClientNotifications } from "../../components/client/NotificationBell";
import { shiftProjectionDate } from "../../lib/projections/businessTime";

const EMPTY_DASH = { ingredients: [], menuItems: [], wasteRisk: [], stats: null };
import { dashboardDishFinancials, dashboardMarginStats, loadDashboardMenuItems } from "../../lib/dashboardFinancials";

/**
 * pages/client/dashboard.js — "Tonight's Pass" dashboard, v5 shell.
 *
 * This file is the data container only: same auth guard and same five queries
 * as the current dashboard.js / dashboard3.js, then a set of adapters that map
 * rows onto the presentational component's props. All markup lives in
 * components/dashboard/PassDashboard.js.
 */

const TICKET_META = [
  { label: "PUSH TONIGHT", color: "var(--accent-deep)", urgency: "HIGH" },
  { label: "RECOMMEND", color: "var(--green)", urgency: "MEDIUM" },
  { label: "MENTION", color: "var(--amber)", urgency: "LOW" },
];

const MONTHS = ["January","February","March","April","May","June","July","August","September","October","November","December"];
const money = (n) => "$" + Math.round(n || 0).toLocaleString();

// Dashboard recipe costs and margin statistics use dashboardFinancials.js.

/* Recommendation row -> ticket. Point `recs` at whatever the current page
   already produces (the AI recommendation call / selectedRec source). */
/* The real /api/ai-recommendations response only ever returns
   {title, description, talking_point, type, margin, confidence, urgency} —
   no recipe/ingredient data. Ported from dashboard3.js's PassTicket: match
   each rec's title against the real menu item (exact, then substring
   fallback) to build the recipe view and cover-margin figure. */
function toTickets(recs, wasteRisk, menuItems, trust = false, wasteAssessment) {
  const incomplete = new Set((wasteRisk || [])
    .filter(row => row.inventoryIncomplete).map(row => row.ingredientId));
  const riskRows = (wasteRisk || [])
    .filter(
      (w) =>
        !w.inventoryIncomplete &&
        Number.isFinite(w.daysLeft) &&
        w.daysLeft <= 7 &&
        Number(w.remainingQty) > 0
    )
    .sort((a, b) => b.daysLeft - a.daysLeft);

  const riskByName = new Map(
    riskRows.map((w) => [
      String(w.name || "").toLowerCase().trim(),
      w,
    ])
  );

  return (recs || []).slice(0, 3).map((r, i) => {
    const relaxed = !!r.relaxationStep;
    const projectedBatches = relaxed ? [] : projectedWasteForSavedTicket(wasteAssessment, r.wasteInput);
    const projectedByIngredient = new Map();
    for (const batch of projectedBatches || []) {
      if (!incomplete.has(batch.ingredientId) && !projectedByIngredient.has(batch.ingredientId)) {
        projectedByIngredient.set(batch.ingredientId, batch);
      }
    }

    // Ignore anything the AI appended in parentheses, e.g. "(South of the Border)".
    const key = (r.title || "").replace(/\s*\([^)]*\)\s*$/, "").toLowerCase().trim();
    const item = key
      ? (menuItems || []).find((m) => (m.name || "").toLowerCase().trim() === key) ||
        (menuItems || []).find((m) => (m.name || "").toLowerCase().includes(key))
      : null;

    const recipe = (item?.menu_item_components || []).map((c) => ({
      name: c.name,
      ings: (c.component_ingredients || [])
        .map((ci) => {
          const name = (ci.ingredients?.name || "").trim();
          const w = projectedBatches === null
            ? riskByName.get(name.toLowerCase())
            : projectedByIngredient.get(ci.ingredients?.id);
          return {
            name,
            qty: [ci.quantity, ci.unit].filter(Boolean).join(" "),
            risk: !!w,
            w,
          };
        })
        .filter((g) => g.name),
    }));

    const risky = recipe
      .flatMap((c) => c.ings)
      .filter((g) => g.risk)
      .sort((a, b) => (a.w?.daysLeft ?? 7) - (b.w?.daysLeft ?? 7));
    const riskCount = projectedBatches === null
      ? risky.length
      : new Set(risky.map(g => g.w.ingredientId)).size;
    let why = r.description || "";
    let riskNote = "";
    if (risky.length) {
      const top = risky[0];
      const dl = top.w.daysLeft;
      const ingredientCount = riskCount + (riskCount === 1 ? " ingredient" : " ingredients");
      if (projectedBatches === null) {
        const left = dl <= 0 ? "has to be used today" : dl === 1 ? "has 1 day left" : `has ${dl} days left`;
        const onHand = qtyLabelOf(top.w);
        why = `${top.name} ${left}` + (onHand ? `, with ${onHand} on hand` : "") + "." + (top.qty ? ` This dish uses ${top.qty}.` : "");
        const others = [...new Set(risky.slice(1).map((g) => g.name))].filter((n) => n !== top.name);
        if (others.length) why += ` Also clears ${others.join(" and ")}.`;
        riskNote = "▲ " + ingredientCount + " at risk tonight — selling this clears " + (riskCount === 1 ? "it" : "them");
      } else {
        const left = dl === 0 ? "use by today" : dl === 1 ? "1 day left" : `${dl} days left`;
        const excess = qtyLabelOf({ remainingQty: top.w.quantity, unit: top.w.unit });
        why = `${top.name} has ${excess} of estimated excess (${left}).` + (top.qty ? ` This dish uses ${top.qty}.` : "");
        riskNote = "▲ " + ingredientCount + " with estimated excess" +
          (wasteAssessment.stale ? " · Previous business date" : "");
      }
    }

    const financials = item && !relaxed ? dashboardDishFinancials(item, { sample: trust }) : null;
    const coverMargin = financials?.contribution ?? null;
    const aiMargin = r.margin != null && !isNaN(parseFloat(r.margin)) ? parseFloat(r.margin) : null;
    const marginVal = financials?.marginPct ?? (trust ? aiMargin : null);
    const estimated = financials?.estimated === true;

    return {
      ...TICKET_META[i],
      num: "#" + String(r.id || i + 1).slice(-3).padStart(3, "0") + "-0" + (i + 1),
      title: r.title,
      pitch: r.talkingPoint || r.description || "",
      reason: r.description || "",
      why,
      margin: marginVal != null ? (estimated ? "EST. MARGIN " : "MARGIN ") + Math.round(marginVal) + "%" : "",
      cover: coverMargin != null ? (estimated ? "EST. " : "") + "$" + coverMargin.toFixed(2) + "/COVER" : "",
      recipe,
      riskNote,
    };
  });
}

// Matches SAMPLE_RESTAURANT_ID in lib/seedSampleData.js exactly — used to
// point Week in Review at the sample restaurant's real history during a
// tour, instead of the signed-in user's own (likely brand-new, empty) one.
const SAMPLE_RESTAURANT_ID = "00000000-0000-0000-0000-000000000001";
// Explicit tour fixture setting. Client RLS cannot read the sample restaurant row.
const SAMPLE_TIMEZONE = "America/New_York";

/* Same detection useTour uses internally — kept independent rather than
   reading it off the hook, so this file's data-loading isn't coupled to the
   overlay's own state/timing. */
function isTourQueryActive() {
  if (typeof window === "undefined") return false;
  const params = new URLSearchParams(window.location.search);
  if (params.get("tour") !== "true") return false;
  try {
    return localStorage.getItem("optimenu_tour_done") !== "1";
  } catch {
    return true;
  }
}

/* fetchSampleData()'s invoices nest invoice_items forward
   (invoice.invoice_items[]); computeWasteRisk expects invoiceItems with
   invoices nested backward (item.invoices.date) — flatten one into the
   other rather than changing computeWasteRisk's contract for one caller. */
function flattenSampleInvoiceItems(sampleInvoices) {
  const out = [];
  for (const inv of sampleInvoices || []) {
    for (const item of inv.invoice_items || []) {
      out.push({ ...item, invoice_id: inv.id, invoices: { id: inv.id, date: inv.date, delivery_date: inv.delivery_date, restaurant_id: inv.restaurant_id } });
    }
  }
  return out;
}

/* Large amounts read better in bigger units: 5,700 oz is 356 lb. */
function qtyLabelOf(w) {
  if (w.remainingQty == null) return "";
  let n = Number(w.remainingQty), u = w.unit || "";
  if (u === "oz" && n >= 32) { n = n / 16; u = "lb"; }
  else if (u === "fl oz" && n >= 128) { n = n / 128; u = "gal"; }
  return (Math.round(n * 10) / 10).toLocaleString("en-US") + (u ? " " + u : "");
}

function toWaste(wasteRisk) {
  // Only stock approaching its estimated shelf-life date belongs here.
  // Keep overdue stock visible and sort the most urgent deliveries first.
  return (wasteRisk || [])
    .filter((w) => (
      w.daysLeft != null &&
      Number.isFinite(Number(w.daysLeft)) &&
      Number(w.daysLeft) <= 7 &&
      Number(w.remainingQty) > 0
    ))
    .sort((a, b) => Number(a.daysLeft) - Number(b.daysLeft))
    .map((w) => {
      const dl = Number(w.daysLeft);
      const qty = qtyLabelOf(w);
      return {
        id: w.countLineId
          ? `count:${w.countLineId}`
          : w.invoiceItemId
            ? `invoice:${w.invoiceItemId}`
            : JSON.stringify([w.name, w.invoiceId, w.deliveryDate]),
        name: w.name,
        qty: qty ? qty + " remaining" : "",
        left: w.inventoryIncomplete ? "Estimate incomplete" : dl <= 0 ? "Use today" : dl === 1 ? "1 day left" : dl + " days left",
        tone: w.inventoryIncomplete ? "neutral" : dl <= 1 ? "today" : dl <= 2 ? "soon" : "ok",
        pct: w.shelfLife ? Math.max(0, Math.min(100, Math.round(((w.shelfLife - dl) / w.shelfLife) * 100))) : 50,
      };
    });
}

export default function DashboardPage() {
  const router = useRouter();
  const tour = useTour("dashboard");
  const [searchOpen, setSearchOpen] = useState(false);
  const [confirmationsDismissed, setConfirmationsDismissed] = useState(false);
  const [cardConfirmation, setCardConfirmation] = useState(null);
  const [confirmationSnooze, setConfirmationSnooze] = useState({
    key: null,
    until: 0,
  });
  const [showTourPrompt, setShowTourPrompt] = useState(false);

  // Account (login, profile, restaurant) from the shared cache, with the
  // same account checks as enforceAccountGuard.
  const { account, loading: accountLoading, error: accountError } = useGuardedAccount({ instant: true });
  const restaurantId = account?.profile?.restaurant_id || null;
  const rd = account?.restaurant || null;
  const userName = account?.profile?.full_name || "";
  const restaurantName = rd?.name || "Your Restaurant";
  const restaurantCreatedAt = rd?.created_at || null;
  const targetFoodCost = rd?.target_food_cost != null ? Number(rd.target_food_cost) : null;

  const confirmationSnoozeKey = account?.user?.id && restaurantId
    ? `om_waste_snooze:${account.user.id}:${restaurantId}`
    : null;

  useEffect(() => {
    if (!confirmationSnoozeKey || !restaurantId) return;

    let cancelled = false;
    let reading = false;

    const readSnooze = async () => {
      if (reading || document.visibilityState === "hidden") return;
      reading = true;

      try {
        const { data, error } = await supabase.rpc(
          "client_waste_prompt_snooze",
          {
            p_restaurant_id: restaurantId,
            p_snooze: false,
          }
        );

        if (error) throw error;

        const saved = Date.parse(data);
        if (!Number.isFinite(saved)) {
          throw new Error("Invalid waste prompt snooze.");
        }

        if (cancelled) return;

        const until = saved > Date.now() ? saved : 0;

        setConfirmationSnooze((current) => ({
          key: confirmationSnoozeKey,
          until: current.key === confirmationSnoozeKey
            ? Math.max(current.until, until)
            : until,
        }));
      } catch (err) {
        console.error("[dashboard] Could not check waste prompt snooze:", err);
      } finally {
        reading = false;
      }
    };

    readSnooze();

    const timer = window.setInterval(readSnooze, 30 * 1000);
    window.addEventListener("focus", readSnooze);
    window.addEventListener("online", readSnooze);
    document.addEventListener("visibilitychange", readSnooze);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", readSnooze);
      window.removeEventListener("online", readSnooze);
      document.removeEventListener("visibilitychange", readSnooze);
    };
  }, [confirmationSnoozeKey, restaurantId]);

  useEffect(() => {
    if (
      !confirmationSnoozeKey ||
      confirmationSnooze.key !== confirmationSnoozeKey ||
      !confirmationSnooze.until
    ) return;

    const timer = setTimeout(() => {
      setConfirmationSnooze((current) =>
        current.key === confirmationSnoozeKey
          ? { key: confirmationSnoozeKey, until: 0 }
          : current
      );
    }, Math.max(0, confirmationSnooze.until - Date.now()));

    return () => clearTimeout(timer);
  }, [confirmationSnoozeKey, confirmationSnooze.key, confirmationSnooze.until]);

  async function snoozeWasteConfirmations() {
    if (!confirmationSnoozeKey || !restaurantId) {
      throw new Error("Your account is still loading. Please try again.");
    }

    const { data, error } = await supabase.rpc(
      "client_waste_prompt_snooze",
      {
        p_restaurant_id: restaurantId,
        p_snooze: true,
      }
    );

    if (error) throw error;

    const until = Date.parse(data);
    if (!Number.isFinite(until)) {
      throw new Error("Could not confirm the snooze. Please try again.");
    }

    setConfirmationSnooze({
      key: confirmationSnoozeKey,
      until,
    });
  }

  useEffect(() => {
    if (!router.isReady) return;
    if (router.query.justOnboarded === "true") {
      setShowTourPrompt(true);
      router.replace("/client/dashboard", undefined, { shallow: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [router.isReady]);

  // Computed fresh each render (not stored state) — re-evaluates whenever
  // this component re-renders, which happens reliably when the tour ends
  // (useTour's done() calls setTourOn(false) in this same component tree).
  // Included in effect dependency arrays below so those effects correctly
  // re-fetch real data once the tour finishes, rather than sample data
  // silently lingering for the rest of the session.
  const tourActive = isTourQueryActive();

  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const refreshClock = () => setNow(new Date());
    const timer = window.setInterval(refreshClock, 30 * 1000);
    window.addEventListener("focus", refreshClock);
    document.addEventListener("visibilitychange", refreshClock);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshClock);
      document.removeEventListener("visibilitychange", refreshClock);
    };
  }, []);
  const { data: timeZone, error: clockError, mutate: reloadClock } = useSWR(
    restaurantId ? ["dashboard-clock", restaurantId, tourActive] : null,
    () => tourActive ? SAMPLE_TIMEZONE : loadRestaurantTimezone(supabase, restaurantId)
  );
  const clock = useMemo(() => timeZone && !clockError ? dashboardClock(timeZone, now) : null,
    [timeZone, clockError, now]);
  const today = clock?.today || null;
  const signupDay = !tourActive && today && Number.isFinite(Date.parse(restaurantCreatedAt))
    ? restaurantLocalDate(timeZone, new Date(restaurantCreatedAt))
    : null;

  /* ── data ── kept in the shared cache: a return visit shows the last copy
     at once while a fresh one loads in the background. ── */
  const { data: dashData, error: dashError, mutate: reloadDash } = useSWR(
    restaurantId && today ? ["dashboard", restaurantId, tourActive, today] : null,
    async () => {
      if (tourActive) {
        const sample = await fetchSampleData();
        if (sample) {
          const sampleInvoiceItems = flattenSampleInvoiceItems(sample.invoices);
          const sampleSales = eligibleAnalyticsSales(sample.posSales || [], today);
          // computeWasteRisk reads calendar fields in the browser's zone.
          const wasteRisk = computeWasteRisk(sampleInvoiceItems, sample.invoices || [], sampleSales, sample.menuItems || [], new Date(`${today}T12:00:00`));
          const financialStats = dashboardMarginStats(sample.menuItems || [], { sample: true });
          return {
            ingredients: sample.ingredients || [],
            menuItems: sample.menuItems || [],
            wasteRisk,
            stats: {
              ...financialStats,
              expiring: wasteRisk.filter((w) => w.daysLeft <= 3).length,
            },
          };
        }
        throw new Error("Could not load tour data. Please try again.");
      }

      // Waste risk comes from current_inventory, the same rows Tonight's Dish
      // reads, rebuilt overnight and whenever an invoice is saved or linked.
      const [menuItems, wasteRisk] = await Promise.all([
        loadDashboardMenuItems(supabase, restaurantId),
        loadCurrentInventory(supabase, restaurantId),
      ]);
      const financialStats = dashboardMarginStats(menuItems, { restaurantId });

      return {
        ingredients: [],
        menuItems: menuItems || [],
        wasteRisk,
        stats: {
          ...financialStats,
          expiring: wasteRisk.length,
        },
      };
    }
  );
  const data = dashData || EMPTY_DASH;
  const noRestaurant = !!account && !restaurantId;
  const loading = accountLoading || (!!restaurantId && !today && !clockError) || (!!restaurantId && !!today && !dashData && !dashError);
  const error =
    accountError ||
    (clockError ? "Could not load the restaurant clock: " + clockError.message : "") ||
    (noRestaurant ? "Could not determine restaurant access" : "") ||
    (dashError ? "Failed to fetch dashboard data: " + dashError.message : "");

  // A null choice follows the restaurant's current month across midnight.
  // Browsed history stays selected; switching restaurant or tour resets it.
  const [monthChoice, setMonthChoice] = useState(null);
  const calendarScope = `${restaurantId}:${tourActive}:${timeZone || ""}`;
  const viewDate = useMemo(() => dashboardMonth(
    today, monthChoice?.scope === calendarScope ? monthChoice.month : null
  ), [today, monthChoice, calendarScope]);
  const isCurrentMonth = viewDate?.isCurrentMonth ?? true;
  const goToPrevMonth = () => {
    if (!viewDate) return;
    const { year, month } = viewDate;
    setMonthChoice({ scope: calendarScope, month: month === 0
      ? { year: year - 1, month: 11 } : { year, month: month - 1 } });
  };
  const goToNextMonth = () => {
    if (!viewDate || isCurrentMonth) return;
    const { year, month } = viewDate;
    const next = month === 11 ? { year: year + 1, month: 0 } : { year, month: month + 1 };
    setMonthChoice(dashboardMonth(today, next).isCurrentMonth
      ? null : { scope: calendarScope, month: next });
  };

  const { weekData, weekExtraSold, weekWasteSaved, hitRate, error: weekError, reloadWeek } =
    useWeekInReview(
      tourActive ? SAMPLE_RESTAURANT_ID : restaurantId,
      data.wasteRisk,
      data.menuItems,
      viewDate?.from,
      viewDate?.to,
      today
    );

  const last7WeekData = useMemo(() => trailingDashboardWeek(weekData || [], today)
    .map((d) => (signupDay && d.date <= signupDay ? { ...d, extraSold: null } : d)),
  [weekData, today, signupDay]);

  /* ── tonight's recommendations ── kept between visits; rechecked at most
     every 5 minutes ── */
  const mapRec = (r) => ({
    title: r.title,
    description: r.description,
    talkingPoint: r.talking_point || null,
    type: r.type || null,
    margin: r.margin || null,
    confidence: r.confidence || null,
    urgency: r.urgency || null,
    wasteInput: r.waste_input || null,
    relaxationStep: r.relaxation_step || null,
  });
  const { data: recData, error: recError, mutate: reloadRecs } = useSWR(
    restaurantId ? ["recs", restaurantId, tourActive] : null,
    async () => {
      // The tour uses hardcoded sample recs so it never waits on (or pays
      // for) a real Claude call.
      if (tourActive) return SAMPLE_AI_RECOMMENDATIONS.map(mapRec);
      const { data: { session } } = await supabase.auth.getSession();
      const res = await fetch("/api/ai-recommendations", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.access_token}` },
        body: JSON.stringify({ restaurantId }),
      });
      if (!res.ok) throw new Error(`API ${res.status}`);
      const json = await res.json();
      if (json.error) throw new Error(json.error); // the route reports failures inside a 200 response
      return (json.recommendations || []).map(mapRec);
    },
    { dedupingInterval: 300000 }
  );
  const recommendations = recData || [];
  const recsStatus = recError ? "error" : recData ? "ready" : "loading";

  /* ── waste resolution (OptiScore input) ── */
  const { data: wasteResolution, mutate: reloadResolution } = useSWR(
    restaurantId ? ["waste-resolution", restaurantId] : null,
    async () => {
      try {
        return await computeWasteResolution(supabase, restaurantId, 30);
      } catch (err) {
        console.error("Failed to compute waste resolution:", err);
        return { resolvedViaRecommendation: 0, wasted: 0, resolutionRate: null };
      }
    }
  );

  /* ── pending "did you throw this away?" prompts ── not during a tour: the
     sample restaurant has none, and a popup would interrupt the walkthrough ── */
  const { data: confirmationRows, mutate: reloadConfirmations } = useSWR(
    restaurantId && !tourActive ? ["waste-confirmations", restaurantId] : null,
    async () => {
      const { data: rows, error: confirmError } = await supabase
        .from("waste_confirmations")
        .select("id,invoice_item_id,ingredient_name,presumed_qty,presumed_value,last_seen_date,invoice_items(unit,ingredients(unit))")
        .eq("restaurant_id", restaurantId)
        .eq("status", "pending")
        .order("presumed_value", { ascending: false });
      if (confirmError) throw confirmError;
      return (rows || []).map((r) => ({
        id: r.id,
        invoiceItemId: r.invoice_item_id,
        ingredientName: r.ingredient_name,
        presumedQty: r.presumed_qty,
        presumedValue: r.presumed_value,
        lastSeenDate: r.last_seen_date,
        // presumed_qty is in the linked ingredient's unit when there is one
        unit: r.invoice_items?.ingredients?.unit || r.invoice_items?.unit || "",
      }));
    }
  );

  const { data: wasteAssessment, error: wasteAssessmentError, mutate: reloadWasteAssessment } = useSWR(
    restaurantId && !tourActive ? ["waste-assessment", restaurantId] : null,
    async () => {
      const { data: { session }, error: sessionError } = await supabase.auth.getSession();
      if (sessionError || !session?.access_token) throw new Error("Waste assessment session unavailable.");
      const response = await fetch("/api/projections/waste-assessment", {
        headers: { Authorization: `Bearer ${session.access_token}` },
        cache: "no-store",
      });
      if (!response.ok) throw new Error("Could not load the waste assessment.");
      const view = await response.json();
      if (view.mode !== "legacy" && (view.mode !== "assessment" || view.restaurant_id !== restaurantId)) {
        throw new Error("Waste assessment does not match the restaurant.");
      }
      return view;
    },
    { refreshInterval: view => view?.mode === "assessment" ? 15 * 60_000 : 0, revalidateOnFocus: true }
  );
  const projectedWaste = useMemo(() => tourActive ? null
    : buildWasteAssessmentCard(wasteAssessment, data.wasteRisk, confirmationRows || []),
  [tourActive, wasteAssessment, data.wasteRisk, confirmationRows]);

  const confirmationSnoozeReady =
    !!confirmationSnoozeKey &&
    confirmationSnooze.key === confirmationSnoozeKey;

  const pendingConfirmations =
    confirmationsDismissed ||
    !confirmationSnoozeReady ||
    confirmationSnooze.until > Date.now()
      ? []
      : confirmationRows || [];

  const { selected: selectedCardConfirmation, shown: shownConfirmations } = selectWasteCardConfirmations(
    projectedWaste, confirmationRows || [], pendingConfirmations,
    cardConfirmation?.restaurantId === restaurantId ? cardConfirmation.id : null
  );

  async function handleWasteConfirmationRespond(id, status) {
    // Save the answer first. The database trigger records the
    // confirmation timestamp and estimated adjustment.
    await saveWasteConfirmationResponse(supabase, restaurantId, id, status);
    if (cardConfirmation?.restaurantId === restaurantId && cardConfirmation.id === id) {
      setCardConfirmation(null);
    }

    if (projectedWaste && status === "confirmed_wasted") {
      const confirmation = confirmationRows?.find(row => row.id === id);
      if (confirmation) {
        await reloadWasteAssessment(view => addPendingWasteDisposal(view, confirmation), { revalidate: false });
      }
      void reloadWasteAssessment().catch(() => {});
    }

    // The response is committed even if the subsequent rebuild fails.
    // Refresh the confirmation list immediately so it is not shown again.
    await reloadConfirmations();

    const { data: sessionData, error: sessionError } =
      await supabase.auth.getSession();

    const token = sessionData?.session?.access_token;

    if (sessionError || !token) {
      console.error(
        "[waste-confirmation] Response saved; inventory refresh requires a valid session."
      );
      return;
    }

    try {
      const response = await fetch(
        "/api/inventory/rebuild-after-confirmation",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            confirmation_id: id,
          }),
        }
      );

      if (!response.ok) {
        const result = await response.json().catch(() => ({}));

        throw new Error(
          result.error || "Inventory refresh failed."
        );
      }

      // Inventory has been committed. Refresh the dashboard's
      // cached inventory data and waste-resolution calculation.
      await Promise.all([
        reloadDash(),
        reloadResolution(),
      ]);
    } catch (refreshError) {
      // Do not tell the manager their answer failed:
      // the confirmation itself has already been saved.
      console.error(
        "[waste-confirmation] Inventory refresh failed:",
        refreshError
      );
    }
  }

  // Calendar cells + "top performer" are scoped to the browsed month
  // (viewDate), not always "now" — so navigating months actually changes
  // what's shown instead of just changing a label. Days outside the
  // browsed month are filtered out even though `weekData` may also contain
  // the trailing-7-day union (which can spill into an adjacent month).
  const week = useMemo(() => {
    if (!viewDate) return { month: "", stats: [], top: { name: "—" }, days: {} };
    const days = {};
    let top = null;
    (weekData || []).forEach((d) => {
      const dDate = new Date(d.date + "T00:00:00.000Z");
      if (dDate.getUTCFullYear() !== viewDate.year || dDate.getUTCMonth() !== viewDate.month) return;
      const day = dDate.getUTCDate();
      days[day] = d.extraSold; // null = no sales for that night yet, shown as a dash
      (d.dishes || []).forEach((dish) => {
        if (dish.diff !== null && dish.diff !== undefined && (!top || dish.diff > top.delta)) {
          top = { name: dish.name || "—", date: d.dayLabel || "", delta: dish.diff };
        }
      });
    });
    if (signupDay) {
      const dim = viewDate.daysInMonth;
      for (let dd = 1; dd <= dim; dd++) {
        const iso = `${viewDate.year}-${String(viewDate.month + 1).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
        if (iso <= signupDay) days[dd] = null;
      }
    }
    return {
      month: MONTHS[viewDate.month] + " " + viewDate.year,
      viewYear: viewDate.year,
      viewMonth: viewDate.month,
      stats: [
        { label: "Extra sold", sub: "7 NIGHTS", value: weekExtraSold == null ? "—" : (weekExtraSold >= 0 ? "+" : "") + weekExtraSold, tone: (weekExtraSold || 0) >= 0 ? "green" : "muted" },
        { label: "Waste saved", sub: "EST. 7 NIGHTS", value: weekWasteSaved == null ? "—" : money(weekWasteSaved), tone: "green" },
        { label: "Hit rate", sub: "ABOVE AVG", value: hitRate == null ? "—" : Math.round(hitRate * (hitRate <= 1 ? 100 : 1)) + "%", tone: "accent" },
      ],
      top: top ? { name: top.name, date: top.date, delta: (top.delta > 0 ? "+" : "") + (Math.round(top.delta * 10) / 10) } : { name: "—", date: "", delta: "0" },
      days,
      firstWeekdayIndex: viewDate.firstWeekdayIndex,
      daysInMonth: viewDate.daysInMonth,
      todayDay: viewDate.todayDay,
    };
  }, [weekData, weekExtraSold, weekWasteSaved, hitRate, viewDate, isCurrentMonth, signupDay]); // eslint-disable-line react-hooks/exhaustive-deps

  const s = data.stats;
  // Avg margin: normal at or above the restaurant's target, amber up to 5
  // points below it, red beyond that. Low-margin dishes: normal at 0, amber
  // at 1-4, red at 5 or more. Expiring soon and YTD spend are no longer shown
  // here: expiring items are in Waste risk, spend is on Invoices.
  const marginTarget = targetFoodCost != null ? Math.max(1, 100 - targetFoodCost) : 70;
  const stats = s
    ? [
        {
          label: s.estimatedCount ? "Est. avg margin" : "Avg margin",
          value: s.pricedCount ? s.avgMargin.toFixed(1) + "%" : "—",
          note: s.pricedCount ? `target ${Math.round(marginTarget)}% · ${s.pricedCount}/${s.totalCount} priced${s.estimatedCount ? ` · ${s.estimatedCount} est.` : ""}` : "awaiting pricing",
          tone: !s.pricedCount || s.avgMargin >= marginTarget ? "ok" : s.avgMargin >= marginTarget - 5 ? "warn" : "bad",
        },
        {
          label: "Low-margin",
          value: s.pricedCount ? String(s.lowMargin) : "—",
          note: `priced dishes under 50%${s.unpricedCount ? ` · ${s.unpricedCount} unpriced` : ""}`,
          tone: !s.pricedCount ? "ok" : s.lowMargin >= 5 ? "bad" : s.lowMargin >= 1 ? "warn" : "ok",
        },
      ]
    : [];

  // OptiScore — three outcome-based buckets, no weight on platform data
  // completeness (see chat). Bucket 3 (waste mitigation) ramps in from 0
  // weight during a restaurant's first 30 days to its full 25pt weight by
  // day 43 (+2 percentage points/day), since it needs real accumulated
  // waste_risk_snapshots/waste_confirmations history to mean anything.
  // Margin and adoption compress smoothly to fill the remaining weight,
  // keeping their 3:2 ratio the whole time — no sudden jump when the ramp
  // finishes.
  // Waste scoring requires measured evidence. When unavailable,
  // the overall score is normalized across Margin and Adoption.
  // An unavailable waste category is not awarded automatic points.
  const optiScoreDetail = useMemo(() => {
    if (!s) return { value: 0, label: "Needs work" };
    // No fully priced dishes yet — a margin score would be meaningless.
    if (!s.pricedCount) return { value: null, label: "Awaiting pricing" };

    // Margin target: restaurant's own target_food_cost when set, else 70%
    // margin (30% food cost) — matches the app-wide default elsewhere.
    const marginTarget = targetFoodCost != null ? Math.max(1, 100 - targetFoodCost) : 70;

    const createdAt = restaurantCreatedAt ? new Date(restaurantCreatedAt) : null;
    const daysSinceSignup = createdAt
      ? Math.floor((now - createdAt) / (1000 * 60 * 60 * 24))
      : 0;

    const wasteWeight = Math.min(25, Math.max(0, 2 * (daysSinceSignup - 30)));
    const remainingWeight = 100 - wasteWeight;
    const marginWeight = remainingWeight * 0.6;
    const adoptWeight = remainingWeight * 0.4;

    // Margin bucket — level : distribution kept at the old formula's 7:3 ratio.
    const marginLevelWeight = marginWeight * 0.7;
    const marginDistWeight = marginWeight * 0.3;
    const marginLevelScore = Math.min(1, s.avgMargin / marginTarget) * marginLevelWeight;
    // Distribution factor: 0.5 baseline, +/- up to 0.5 based on the mix of
    // high-margin (>=50%) vs. low-margin (<25%) items.
    const distFactor = Math.max(0, Math.min(1,
      0.5 + 0.5 * (s.pctAbove50 || 0) - 0.5 * (s.pctBelow25 || 0)
    ));
    const marginDistScore = distFactor * marginDistWeight;

    // Adoption bucket — hit rate primary (75%), extra-sold volume a capped
    // bonus (25%, maxing out at 10 extra covers/week — a guess pending real
    // calibration data).
    const volumeFactor = Math.min(1, Math.max(0, (weekExtraSold || 0) / 10));
    const adoptionScore = adoptWeight * (0.75 * ((hitRate || 0) / 100) + 0.25 * volumeFactor);

    // Missing waste evidence is not evidence of perfect performance.
    // Until measured waste data exists, score only the categories
    // for which we have usable evidence.
    const wasteRate = wasteResolution?.resolutionRate;

    const hasWasteEvidence =
      typeof wasteRate === "number" &&
      Number.isFinite(wasteRate) &&
      wasteRate >= 0 &&
      wasteRate <= 1;

    const wasteScore = hasWasteEvidence
      ? wasteWeight * wasteRate
      : 0;

    const availableWeight = hasWasteEvidence
      ? 100
      : marginWeight + adoptWeight;

    const earnedPoints =
      marginLevelScore +
      marginDistScore +
      adoptionScore +
      wasteScore;

    const value = Math.max(
      0,
      Math.min(
        100,
        Math.round(
          (earnedPoints / availableWeight) * 100
        )
      )
    );

    return {
      value,
      label: value >= 85 ? "Strong" : value >= 65 ? "Good" : "Needs work",
      buckets: [
        {
          name: "Margin",
          score: marginLevelScore + marginDistScore,
          max: marginWeight,
        },
        {
          name: "Adoption",
          score: adoptionScore,
          max: adoptWeight,
        },
        {
          name: "Waste",
          score: wasteScore,
          max: hasWasteEvidence ? wasteWeight : 0,
        },
      ],
    };
  }, [s, hitRate, weekExtraSold, wasteResolution, restaurantCreatedAt, targetFoodCost, now]);

  /* ── the redesigned dashboard. The tour still walks the old screens
     until it is rebuilt for the new ones. ── */
  const redesign = useRedesign();
  const showRedesign = redesign === true && !tourActive && !tour.active;
  const { items: updateItems, loading: updatesLoading, error: updatesError } = useClientNotifications(showRedesign ? 30 : 0);
  const { data: extras, error: extrasError, mutate: reloadExtras } = useSWR(
    showRedesign && restaurantId && today ? ["dashboard-extras", restaurantId, today] : null,
    async () => {
      const { data: { session } } = await supabase.auth.getSession();
      const from = shiftProjectionDate(today, -139);
      const res = await fetch(`/api/client/dashboard-extras?today=${today}&from=${from}`, {
        headers: { Authorization: `Bearer ${session?.access_token}` },
      });
      if (!res.ok) throw new Error(`extras ${res.status}`);
      return { ...(await res.json()), from };
    },
    { dedupingInterval: 300000, revalidateOnFocus: false }
  );

  const liveCalendar = redesign === false && !tourActive && !tour.active;
  const calendarEnd = viewDate && (viewDate.isCurrentMonth ? today : shiftProjectionDate(viewDate.to, 1));
  const { data: calendarValue, error: calendarError, mutate: reloadCalendar } = useSWR(
    liveCalendar && restaurantId && calendarEnd
      ? ["legacy-calendar-value", restaurantId, viewDate.from, calendarEnd] : null,
    async () => {
      const { data: { session } } = await supabase.auth.getSession();
      const query = new URLSearchParams({ section: "calendar", from: viewDate.from, today: calendarEnd });
      const response = await fetch(`/api/client/dashboard-extras?${query}`, {
        headers: { Authorization: `Bearer ${session?.access_token}` },
      });
      if (!response.ok) throw new Error("Could not load nightly earnings");
      return response.json();
    }
  );

  const extrasPending = !!(showRedesign && restaurantId && today && !extras && !extrasError);

  const firstName = (userName || "").split(" ")[0] || "there";
  const initials = (userName || "")
    .split(" ").filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join("") || "•";

  return (
    <>
      <Head>
        <title>Dashboard · OptiMenu</title>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          href="https://fonts.googleapis.com/css2?family=Manrope:wght@400;500;600;700;800&family=IBM+Plex+Mono:wght@400;500&display=swap"
          rel="stylesheet"
        />
      </Head>

      {redesign === null ? null : showRedesign ? (
        <>
          <RdDashboard
            key={`${restaurantId}:${account?.user?.id}`}
            account={account}
            loading={loading}
            error={error}
            onRetry={() => { reloadClock(); reloadDash(); reloadRecs(); reloadExtras(); }}
            dateLabel={clock?.dateLabel || ""}
            greeting={clock?.greeting || "Welcome"}
            today={today}
            tz={timeZone}
            tickets={toRdTickets({ recs: recommendations, wasteRisk: data.wasteRisk, menuItems: data.menuItems, wasteAssessment, forecast: extras?.forecast || {}, today })}
            ticketsStatus={recsStatus}
            onRetryTickets={() => reloadRecs()}
            optiScore={{ value: optiScoreDetail.value, label: optiScoreDetail.label, buckets: optiScoreDetail.buckets || [] }}
            taps={extrasPending ? undefined : extras?.taps ?? null}
            updates={{ ...toRecentUpdates(updateItems), loading: updatesLoading, error: updatesError }}
            runningOut={toRunningOut({ projectedWaste, wasteRisk: data.wasteRisk })}
            value={extras?.value ? { ...extras.value, from: extras.from } : extrasPending ? { loading: true } : null}
            onSearch={() => setSearchOpen(true)}
          />
          {shownConfirmations.length === 0 && (
            <RdShortfallPopup shortfalls={extras?.shortfalls || []} greetingName={`${clock?.greeting || "Hello"}, ${firstName}`} today={today} onAnswered={() => reloadExtras()} />
          )}
        </>
      ) : (
      <PassDashboard
        loading={loading}
        error={error || (weekError ? "Failed to fetch calendar data: " + weekError.message : "") || null}
        onRetry={() => { reloadClock(); reloadDash(); reloadWeek(); reloadRecs(); reloadResolution(); }}
        activeNav="dashboard"
        NavLink={({ href, children, style, className }) => (
          <Link href={href} style={style} className={className}>{children}</Link>
        )}
        restaurantName={restaurantName}
        user={{ firstName, initials }}
        dateLabel={clock?.dateLabel || ""}
        timeLabel={clock?.timeLabel || ""}
        greeting={clock?.greeting || "Welcome"}
        optiScore={{ value: optiScoreDetail.value, max: 100, label: optiScoreDetail.label, buckets: optiScoreDetail.buckets || [] }}
        stats={stats}
        tickets={toTickets(recommendations, data.wasteRisk, data.menuItems, tourActive, wasteAssessment)}
        ticketsStatus={recsStatus}
        onRetryTickets={() => reloadRecs()}
        waste={toWaste(data.wasteRisk)}
        projectedWaste={projectedWaste}
        wasteAssessmentRefreshFailed={!!wasteAssessmentError}
        onRetryWasteAssessment={() => { void reloadWasteAssessment().catch(() => {}); }}
        onOpenWasteConfirmation={id => setCardConfirmation({ restaurantId, id })}
        week={week}
        calendarValue={calendarValue}
        calendarError={calendarError}
        onRetryCalendar={() => reloadCalendar()}
        liveCalendar={liveCalendar}
        weekData={last7WeekData}
        monthWeekData={weekData}
        weekExtraSold={weekExtraSold}
        weekWasteSaved={weekWasteSaved}
        hitRate={hitRate}
        onPrevMonth={goToPrevMonth}
        onNextMonth={goToNextMonth}
        canGoNextMonth={!isCurrentMonth}
        tourActive={tourActive}
        onSearch={() => setSearchOpen(true)}
        onSignOut={async () => {
          await supabase.auth.signOut();
          router.push("/client/login");
        }}
      />
      )}

      {shownConfirmations.length > 0 && (
        <WasteConfirmationModal
          key={selectedCardConfirmation?.id || "automatic"}
          items={shownConfirmations}
          onRespond={handleWasteConfirmationRespond}
          onClose={() => selectedCardConfirmation ? setCardConfirmation(null) : setConfirmationsDismissed(true)}
          onAskLater={async () => {
            await snoozeWasteConfirmations();
            if (selectedCardConfirmation) setCardConfirmation(null);
          }}
        />
      )}

      <ProjectionHolidayPrompt restaurantId={restaurantId} today={today}
        enabled={!tourActive && !tour.active && !showTourPrompt && shownConfirmations.length === 0} />

      {tour.active && <TourOverlay tour={tour} />}

      {showTourPrompt && (
        <div style={{ position: "fixed", inset: 0, zIndex: 700, background: "rgba(17,24,25,0.45)", display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
          <div style={{ width: "100%", maxWidth: 420, background: "#fff", border: "1px solid #d8dfe0", borderRadius: 14, boxShadow: "0 24px 60px rgba(17,24,25,0.25)", padding: 28, fontFamily: "'Manrope',sans-serif", textAlign: "center" }}>
            <div style={{ fontSize: 17, fontWeight: 800, color: "#111819", marginBottom: 10 }}>Want a quick tour?</div>
            <div style={{ fontSize: 13.5, color: "#4b585b", lineHeight: 1.6, marginBottom: 24 }}>
              Two minutes to see how a fully set-up OptiMenu account works, using sample data — nothing here touches your real numbers.
            </div>
            <div style={{ display: "flex", gap: 10 }}>
              <button type="button" onClick={() => { localStorage.setItem("optimenu_tour_done", "1"); setShowTourPrompt(false); }} style={{ flex: 1, padding: "12px 16px", borderRadius: 10, border: "1px solid #d8dfe0", background: "none", color: "#111819", fontSize: 13.5, fontWeight: 700, cursor: "pointer" }}>No thanks</button>
              <button
                type="button"
                onClick={() => {
                  // Same reset as Restart tour on the profile page: the "tour done"
                  // flag is saved per browser, so anyone who has seen the tour on
                  // this device before would otherwise get nothing. Also clears a
                  // half-finished tour position from an earlier run.
                  try {
                    localStorage.removeItem("optimenu_tour_done");
                    sessionStorage.removeItem("optimenu_tour_step");
                    sessionStorage.removeItem("optimenu_tour_step_index");
                  } catch {}
                  setShowTourPrompt(false);
                  router.push("/client/dashboard?tour=true");
                }}
                style={{ flex: 1, padding: "12px 16px", borderRadius: 10, border: "none", background: "#02a4ba", color: "#fff", fontSize: 13.5, fontWeight: 700, cursor: "pointer" }}
              >
                Yes, show me
              </button>
            </div>
          </div>
        </div>
      )}

      <UniversalSearch open={searchOpen} onClose={() => setSearchOpen(false)} />
    </>
  );
}