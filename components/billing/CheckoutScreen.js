import { useEffect, useState } from "react";
import { CardElement, useStripe, useElements } from "@stripe/react-stripe-js";

/**
 * CheckoutScreen — handles BOTH first-time subscription checkout and
 * card-update, distinguished by `mode` (set by the page container based on
 * whether the restaurant already has a stripe_subscription_id — never
 * decided here). Must be rendered inside a Stripe <Elements> provider
 * (pages/client/checkout.js does this) — useStripe()/useElements() only
 * work on a descendant of that provider.
 *
 * Props:
 *   mode            "subscribe" | "update"
 *   plan            {name, price}
 *   clientSecret    the PaymentIntent (subscribe) or SetupIntent (update)
 *                   client_secret from /api/stripe/create-intent
 *   subscriptionId  only used in "subscribe" mode — passed straight through
 *                   to onConfirmed, not re-derived from Stripe's response
 *   onConfirmed     ({mode, subscriptionId?, setupIntentId?}) => Promise<{last4}>
 *                   — the page's job: call /api/stripe/finalize and return
 *                   its result
 *   cancelHref      where the top "Back" link goes BEFORE payment completes.
 *                   Deliberately separate from what happens after success —
 *                   these used to share one prop (backHref), which meant
 *                   clicking Back before ever paying could land on
 *                   checkout-success as if payment had gone through.
 *   onSuccess       "subscribe" mode only — called immediately after a
 *                   successful confirm+onConfirmed, no inline success screen
 *                   shown at all; the page navigates straight to
 *                   checkout-success. "update" mode still shows the inline
 *                   confirmation (via successHref below) since there's no
 *                   urgency to leave the page right after updating a card.
 *   successHref     "update" mode only — the inline success screen's
 *                   "Return to billing" link target.
 *   NavLink
 */

const CARD_FIELD_TIMEOUT_MS = 12_000;

function friendlyCardError(stripeError) {
  switch (stripeError.code) {
    case "card_declined":
      return "That card was declined — please try another.";
    case "expired_card":
      return "That card has expired — please try another.";
    case "incorrect_cvc":
    case "invalid_cvc":
      return "That card's security code doesn't look right.";
    case "incorrect_number":
    case "invalid_number":
      return "That card number doesn't look right.";
    case "processing_error":
      return "Something went wrong processing that card — please try again.";
    default:
      // Not a recognized card-specific issue — Stripe's own message is
      // usually still clear here (e.g. an incomplete field), so pass it
      // through rather than hiding useful detail behind a generic line.
      return stripeError.message || "Something went wrong. Try again.";
  }
}

export default function CheckoutScreen({
  mode = "update",
  plan = { name: "Founding member plan", price: "$59" },
  clientSecret,
  subscriptionId,
  onConfirmed,
  onSuccess,
  cancelHref = "/client/billing",
  successHref = "/client/billing",
  NavLink = DefaultLink,
}) {
  const stripe = useStripe();
  const elements = useElements();

  const [email, setEmail] = useState("");
  const [cardName, setCardName] = useState("");
  const [country, setCountry] = useState("US");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState(null); // { last4 }
  const [cardField, setCardField] = useState({ attempt: 0, status: "loading" });
  const { attempt, status: cardStatus } = cardField;

  useEffect(() => {
    if (cardStatus !== "loading") return;

    // A blocked iframe may never send a Stripe load error.
    const timeout = setTimeout(() => {
      setCardField(current => {
        if (current.attempt !== attempt || current.status !== "loading") return current;
        return { attempt, status: "failed" };
      });
    }, CARD_FIELD_TIMEOUT_MS);

    return () => clearTimeout(timeout);
  }, [attempt, cardStatus]);

  function reportCardStatus(status) {
    setCardField(current => current.attempt === attempt ? { attempt, status } : current);
  }

  function retryCardField() {
    setError("");
    setCardField(current => ({ attempt: current.attempt + 1, status: "loading" }));
  }

  const isSubscribe = mode === "subscribe";

  const inputCls = { width: "100%", background: "var(--shell)", border: "1px solid var(--line)", borderRadius: 8, padding: "10px 12px", fontSize: 14, color: "var(--text)", fontFamily: "'Manrope',sans-serif", outline: "none" };
  const labelCls = { fontSize: 11.5, fontWeight: 600, color: "var(--muted)", marginBottom: 5, display: "block" };
  const cardElementOptions = {
    style: {
      base: { fontSize: "14px", fontFamily: "'Manrope', sans-serif", color: "#111819", "::placeholder": { color: "#78868a" } },
      invalid: { color: "#c4473e" },
    },
  };

  const submitDisabled = submitting || !stripe || !elements || !clientSecret || cardStatus !== "ready";

  const submit = async () => {
    if (submitDisabled) return;

    const cardElement = elements.getElement(CardElement);
    if (!cardElement) {
      reportCardStatus("failed");
      return;
    }

    if (!email.trim()) { setError("Enter an email address."); return; }
    if (!cardName.trim()) { setError("Enter the name on the card."); return; }
    setError("");
    setSubmitting(true);
    try {
      const billingDetails = { name: cardName, email, address: { country } };

      if (isSubscribe) {
        const { error: stripeError, paymentIntent } = await stripe.confirmCardPayment(clientSecret, {
          payment_method: { card: cardElement, billing_details: billingDetails },
        });
        if (stripeError) throw new Error(friendlyCardError(stripeError));
        if (paymentIntent.status !== "succeeded") throw new Error("Payment was not completed.");
        await onConfirmed?.({ mode, subscriptionId });
        // No inline success screen for subscribe mode — go straight to the
        // real checkout-success page instead of a redundant intermediate
        // "you're in" state the person then has to click through.
        onSuccess?.();
        return;
      } else {
        const { error: stripeError, setupIntent } = await stripe.confirmCardSetup(clientSecret, {
          payment_method: { card: cardElement, billing_details: billingDetails },
        });
        if (stripeError) throw new Error(friendlyCardError(stripeError));
        if (setupIntent.status !== "succeeded") throw new Error("Card setup was not completed.");
        const res = await onConfirmed?.({ mode, setupIntentId: setupIntent.id });
        if (res?.paymentCleared && onSuccess) {
          // This card update just cleared a real past_due lockout — skip
          // the generic "card updated" screen and go straight back in,
          // same as the subscribe flow already does on success.
          onSuccess();
          return;
        }
        setResult(res || {});
      }
    } catch (err) {
      setError(err?.message || "Something went wrong. Try again.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="om-checkout"
      style={{
        "--ground": "#e6e4e0", "--shell": "#ffffff", "--panel": "#eef0ef", "--line": "#d8dfe0", "--line-soft": "#eef1f2",
        "--text": "#111819", "--muted": "#4b585b", "--faint": "#78868a",
        "--accent": "#02a4ba", "--accent-deep": "#03808f", "--accent-tint": "#e8f7f9",
        "--red": "#c4473e", "--red-tint": "#faeae8", "--shadow-lg": "0 22px 60px rgba(17,24,25,0.12)",
        width: "100%", minHeight: "100vh", display: "flex", flexWrap: "wrap",
        background: "var(--panel)", color: "var(--text)", fontFamily: "'Manrope',system-ui,sans-serif",
      }}
    >
      <div style={{ flex: "1 1 340px", background: "var(--shell)", padding: "48px 44px", borderRight: "1px solid var(--line)" }}>
        <NavLink href={cancelHref} style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600, color: "var(--faint)", marginBottom: 36 }}>
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 18 9 12 15 6" /></svg>
          {isSubscribe ? "Back" : "Back to billing"}
        </NavLink>
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 28 }}>
          <img src="/landing/logo.png" alt="optiMenu Solutions" style={{ height: 20, width: "auto" }} />
        </div>
        <div style={{ fontFamily: "'IBM Plex Mono',monospace", fontSize: 10.5, letterSpacing: "0.1em", textTransform: "uppercase", color: "var(--faint)", marginBottom: 6 }}>
          {isSubscribe ? "Start your subscription" : "Update payment method"}
        </div>
        <div style={{ fontSize: 20, fontWeight: 800, letterSpacing: "-0.03em", marginBottom: 20 }}>{plan.name}</div>
        <div style={{ display: "flex", alignItems: "baseline", gap: 6, marginBottom: 6 }}>
          <div style={{ fontSize: 32, fontWeight: 800, letterSpacing: "-0.03em" }}>{plan.price}</div>
          <div style={{ fontSize: 14, color: "var(--faint)" }}>/month</div>
        </div>
        <div style={{ fontSize: 12.5, color: "var(--faint)", lineHeight: 1.6, marginBottom: 28 }}>
          {isSubscribe
            ? "Locked-in founding rate for as long as you stay subscribed."
            : "Locked-in founding rate. Your subscription continues uninterrupted — this only updates the card on file."}
        </div>
        <div style={{ height: 1, background: "var(--line-soft)", marginBottom: 20 }} />
        <div style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 12.5, color: "var(--muted)" }}>
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="var(--accent-deep)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><rect x="3" y="11" width="18" height="10" rx="2" /><path d="M7 11V7a5 5 0 0110 0v4" /></svg>
          Payments are processed securely off-site. optiMenu never stores your card details.
        </div>
      </div>

      <div style={{ flex: "1.4 1 480px", display: "flex", alignItems: "center", justifyContent: "center", padding: "48px 24px" }}>
        <div style={{ width: "100%", maxWidth: 420 }}>
          {!result ? (
            <div style={{ background: "var(--shell)", border: "1px solid var(--line)", borderRadius: 12, boxShadow: "var(--shadow-lg)", padding: "28px 26px" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 22 }}>
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="var(--accent-deep)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><rect x="3" y="11" width="18" height="10" rx="2" /><path d="M7 11V7a5 5 0 0110 0v4" /></svg>
                <span style={{ fontSize: 13, fontWeight: 700, letterSpacing: "0.01em" }}>{isSubscribe ? "Secure checkout" : "Secure card update"}</span>
              </div>

              <div style={{ marginBottom: 20 }}>
                <span style={labelCls}>Email</span>
                <input style={inputCls} value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@restaurant.com" />
              </div>

              <div style={{ marginBottom: 20 }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 5 }}>
                  <span style={{ ...labelCls, marginBottom: 0 }}>Card details</span>
                  <div style={{ display: "flex", gap: 4 }}>
                    {["VISA", "MC", "AMEX"].map((b) => (
                      <div key={b} style={{ width: 24, height: 16, borderRadius: 2, background: "var(--panel)", border: "1px solid var(--line)", fontFamily: "'IBM Plex Mono',monospace", fontSize: 6.5, fontWeight: 700, color: "var(--faint)", display: "flex", alignItems: "center", justifyContent: "center" }}>{b}</div>
                    ))}
                  </div>
                </div>
                <div style={{ border: "1px solid var(--line)", borderRadius: 8, padding: "10px 12px", background: "var(--shell)" }}>
                  <CardElement
                    key={attempt}
                    options={cardElementOptions}
                    onReady={() => reportCardStatus("ready")}
                    onLoadError={() => reportCardStatus("failed")}
                  />
                </div>
                {cardStatus === "loading" && (
                  <p role="status" style={{ fontSize: 12.5, color: "var(--muted)", marginTop: 8 }}>
                    Loading secure card entry…
                  </p>
                )}
                {cardStatus === "failed" && (
                  <div style={{ marginTop: 8, fontSize: 12.5, color: "var(--red)" }}>
                    <p role="alert">
                      The secure card field couldn’t load. Refresh the page or try a private window.
                    </p>
                    {stripe && elements && (
                      <button type="button" className="om-btn" onClick={retryCardField}>
                        Retry card field
                      </button>
                    )}
                  </div>
                )}
              </div>

              <div style={{ marginBottom: 20 }}>
                <span style={labelCls}>Name on card</span>
                <input style={inputCls} value={cardName} onChange={(e) => setCardName(e.target.value)} placeholder="Marco Rossi" />
              </div>

              <div style={{ marginBottom: 24 }}>
                <span style={labelCls}>Country</span>
                <select style={{ ...inputCls, cursor: "pointer" }} value={country} onChange={(e) => setCountry(e.target.value)}>
                  <option value="US">United States</option>
                  <option value="CA">Canada</option>
                  <option value="GB">United Kingdom</option>
                  <option value="IT">Italy</option>
                </select>
              </div>

              {error && (
                <div style={{ marginBottom: 16, padding: "10px 13px", borderRadius: 8, fontSize: 12.5, fontWeight: 500, background: "var(--red-tint)", border: "1px solid var(--red)", color: "var(--red)" }}>{error}</div>
              )}

              <button
                type="button"
                onClick={submit}
                disabled={submitDisabled}
                style={{ width: "100%", background: "var(--accent)", color: "#fff", border: "none", borderRadius: 8, padding: 13, fontSize: 14.5, fontWeight: 700, cursor: submitDisabled ? "default" : "pointer", opacity: submitDisabled ? 0.6 : 1 }}
              >
                {submitting ? (isSubscribe ? "Subscribing…" : "Updating…") : isSubscribe ? `Subscribe — ${plan.price}/mo` : "Update card"}
              </button>

              <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 6, marginTop: 16 }}>
                <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="var(--faint)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><rect x="3" y="11" width="18" height="10" rx="2" /><path d="M7 11V7a5 5 0 0110 0v4" /></svg>
                <span style={{ fontSize: 10.5, color: "var(--faint)" }}>PCI-compliant · 256-bit TLS encryption</span>
              </div>
            </div>
          ) : (
            <div style={{ textAlign: "center", padding: "20px 0" }}>
              <div style={{ width: 52, height: 52, borderRadius: "50%", background: "var(--accent-tint)", color: "var(--accent-deep)", display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 18px" }}>
                <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg>
              </div>
              <div style={{ fontSize: 18, fontWeight: 800, marginBottom: 6 }}>Card updated</div>
              <div style={{ fontSize: 13.5, color: "var(--muted)", lineHeight: 1.6, marginBottom: 26 }}>
                {result.last4
                  ? `Your card ending in ${result.last4} will be used for future charges.`
                  : "Your subscription is active."}
              </div>
              <NavLink href={successHref} style={{ display: "inline-flex", background: "var(--accent)", color: "#fff", borderRadius: 8, padding: "11px 22px", fontSize: 14, fontWeight: 700 }}>
                Return to billing
              </NavLink>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function DefaultLink({ href, children, style }) {
  return <a href={href} style={style}>{children}</a>;
}