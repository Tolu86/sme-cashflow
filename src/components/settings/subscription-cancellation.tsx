"use client";

import { useCallback, useEffect, useState } from "react";
import { CalendarClock, CreditCard, ShieldCheck, TriangleAlert } from "lucide-react";
import { useAuth } from "@/components/providers/auth-provider";
import { Button } from "@/components/ui/button";

interface SubscriptionStatus {
  hasSubscription: boolean;
  status: string | null;
  nextPaymentDate: string | null;
  cancelled: boolean;
  cancelRequestedAt: number | null;
  canCancel: boolean;
  canResume?: boolean;
  canStartNew?: boolean;
  providerConfigured: boolean;
  providerVerified?: boolean;
  message?: string;
}

function billingDate(value: string | null): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return new Intl.DateTimeFormat("en-NG", {
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(date);
}

export function SubscriptionCancellation({
  businessId,
  isPaid,
  isOwner,
  onStartNew,
}: {
  businessId: string;
  isPaid: boolean;
  isOwner: boolean;
  onStartNew: () => void;
}) {
  const { user } = useAuth();
  const [subscription, setSubscription] = useState<SubscriptionStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [confirmingResume, setConfirmingResume] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadSubscription = useCallback(async (signal?: AbortSignal) => {
    if (!user || !businessId || !isOwner) return;
    setLoading(true);
    setError(null);
    try {
      const token = await user.getIdToken();
      const response = await fetch(
        "/api/paystack/subscription?businessId=" + encodeURIComponent(businessId),
        {
          headers: { Authorization: "Bearer " + token },
          cache: "no-store",
          signal,
        }
      );
      const data = await response.json() as SubscriptionStatus & { error?: string };
      if (!response.ok) throw new Error(data.error || "Could not load billing information.");
      if (!signal?.aborted) setSubscription(data);
    } catch (err) {
      if (!signal?.aborted) {
        setError(err instanceof Error ? err.message : "Could not load billing information.");
      }
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [businessId, isOwner, user]);

  useEffect(() => {
    const controller = new AbortController();
    void loadSubscription(controller.signal);
    return () => controller.abort();
  }, [loadSubscription]);

  async function cancelRenewal() {
    if (!user || !businessId || submitting || !subscription?.canCancel) return;
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const token = await user.getIdToken();
      const response = await fetch("/api/paystack/subscription", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ businessId }),
      });
      const data = await response.json() as SubscriptionStatus & { error?: string };
      if (!response.ok) throw new Error(data.error || "Could not cancel the subscription.");
      setSubscription(data);
      setConfirming(false);
      setNotice(data.message || "Automatic renewal has been disabled.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not cancel the subscription.");
    } finally {
      setSubmitting(false);
    }
  }

  async function resumeRenewal() {
    if (!user || !businessId || resuming || !subscription?.canResume) return;
    setResuming(true);
    setError(null);
    setNotice(null);
    try {
      const token = await user.getIdToken();
      const response = await fetch("/api/paystack/subscription/resume", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ businessId }),
      });
      const data = await response.json() as SubscriptionStatus & { error?: string };
      if (!response.ok) throw new Error(data.error || "Could not resume billing.");
      setSubscription(data);
      setConfirmingResume(false);
      setNotice(data.message || "Automatic renewal is enabled again.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to resume billing.");
    } finally {
      setResuming(false);
    }
  }

  if (!isOwner) {
    return (
      <p className="text-sm text-slate-600">
        Only the business owner can manage recurring subscription payments.
      </p>
    );
  }

  const renewalDate = billingDate(subscription?.nextPaymentDate ?? null);
  const billingDateValue = subscription?.nextPaymentDate ? new Date(subscription.nextPaymentDate) : null;
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dateInPast = !!billingDateValue && Number.isFinite(billingDateValue.getTime()) && billingDateValue < todayStart;
  const cancelled = subscription?.cancelled === true;
  const ended = ["cancelled", "completed", "complete", "disabled"].includes(subscription?.status ?? "");
  const canCancel = isPaid && subscription?.canCancel === true;
  const canResume = isPaid && subscription?.canResume === true &&
    subscription.providerVerified === true;
  const canStartNew = subscription?.canStartNew === true &&
    subscription.providerVerified === true;
  const stateLabel = cancelled
    ? "Renewal cancelled"
    : subscription?.status === "active" || subscription?.status === "attention"
      ? "Auto-renewal on"
      : subscription?.status
        ? subscription.status.replace(/-/g, " ")
        : isPaid
          ? "Subscription details not yet available"
          : "No active paid subscription";

  return (
    <div className="space-y-4 rounded-2xl border border-slate-200 bg-[#f8faff] p-5 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <CreditCard size={19} className="text-emerald-700" aria-hidden="true" />
          <h3 className="text-base font-semibold text-slate-900">Manage your subscription</h3>
        </div>
        <span className={
          "rounded-full px-3 py-1 text-xs font-semibold " +
          (cancelled
            ? "bg-amber-100 text-amber-900"
            : canCancel
              ? "bg-emerald-100 text-emerald-800"
              : "bg-slate-100 text-slate-600")
        }>
          {loading ? "Checking billing..." : stateLabel}
        </span>
      </div>

      {subscription?.hasSubscription && (
        <div className="flex flex-col gap-1.5 text-sm text-slate-600">
          {renewalDate && (
            <p className="flex items-center gap-2">
              <CalendarClock size={16} aria-hidden="true" />
              {dateInPast
                ? (cancelled ? "Recorded end-of-period date (past):" : "Last recorded billing date (past):")
                : (cancelled ? "Scheduled end of paid period:" : "Next scheduled billing date:")}
              <strong className="font-semibold text-slate-900">{renewalDate}</strong>
            </p>
          )}
          {dateInPast && (
            <p role="status" className="rounded-lg bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-900">
              This date has already passed. It is not a confirmed upcoming charge.
              Check Paystack for the latest invoice and payment status.
            </p>
          )}
          {!loading && subscription.providerVerified === false && (
            <p role="status" className="rounded-lg bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-900">
              Could not verify the latest subscription information with Paystack.
              The details above may be an older record. Use Refresh billing status,
              or check your Paystack subscription dashboard.
            </p>
          )}
          {cancelled ? (
            <p>
              {ended
                ? "The subscription has ended, and future payments are stopped."
                : "Automatic payments have been stopped. Paid features remain available until your current paid period ends, after which your business returns to the Free plan."}
              {" "}Your financial records are not deleted.
            </p>
          ) : (
            <p>
              You can stop future automatic charges at any time. Cancelling does not
              issue a refund or immediately remove the current paid period.
            </p>
          )}
        </div>
      )}

      {!loading && isPaid && !subscription?.hasSubscription && (
        <p className="text-sm text-amber-800">
          Your Pro plan is active, but no recurring Paystack subscription is linked
          to this business yet. Cancellation is unavailable until billing details
          are synchronized. Contact support if you are being charged automatically.
        </p>
      )}

      {!loading && !isPaid && !subscription?.hasSubscription && (
        <p className="text-sm text-slate-600">
          You do not have a paid recurring subscription to cancel. A 14-day trial
          does not itself create automatic payments.
        </p>
      )}

      {!loading && subscription?.hasSubscription && !subscription.providerConfigured && (
        <p className="text-sm text-amber-800">
          Paystack cancellation is not configured. Contact support to stop recurring charges.
        </p>
      )}

      {error && (
        <p role="alert" className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">
          <TriangleAlert size={17} className="shrink-0" aria-hidden="true" />
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900">
          <ShieldCheck size={17} className="shrink-0" aria-hidden="true" />
          {notice}
        </p>
      )}

      {(canResume || canStartNew) && (
        <div className="space-y-3 rounded-xl border border-emerald-200 bg-white p-4">
          <div>
            <h4 className="text-sm font-semibold text-slate-900">Continue billing</h4>
            <p className="mt-1 text-sm leading-6 text-slate-600">
              {canResume
                ? "Restart automatic renewal of your existing Paystack Pro subscription. This keeps the same subscription, rather than creating a second one."
                : "Your previous subscription has already ended or its billing period has passed. Start a new Pro checkout to continue paid service."}
            </p>
          </div>
          {canResume && confirmingResume ? (
            <div className="space-y-3 rounded-lg border border-emerald-200 bg-emerald-50 p-4">
              <p className="text-sm font-semibold text-slate-900">Enable future automatic charges?</p>
              <p className="text-sm leading-6 text-slate-700">
                By continuing, you authorize Paystack to resume automatic Pro subscription charges
                according to its billing schedule. Your existing subscription will be re-enabled.
                {renewalDate && !dateInPast
                  ? " The next recorded billing date is " + renewalDate + "."
                  : " Check your next payment date after enabling billing."}
              </p>
              <div className="flex flex-wrap gap-2">
                <Button type="button" onClick={resumeRenewal} loading={resuming}>
                  Confirm & continue billing
                </Button>
                <Button type="button" variant="secondary" disabled={resuming}
                  onClick={() => setConfirmingResume(false)}>
                  Keep billing cancelled
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              {canResume && (
                <Button type="button" disabled={resuming || submitting}
                  onClick={() => { setConfirming(false); setConfirmingResume(true); setNotice(null); }}>
                  Continue billing
                </Button>
              )}
              {canStartNew && (
                <Button type="button" onClick={onStartNew} disabled={resuming || submitting}>
                  Start a new Pro subscription
                </Button>
              )}
            </div>
          )}
        </div>
      )}

      {confirming && canCancel ? (
        <div className="space-y-3 rounded-xl border border-amber-200 bg-amber-50 p-4">
          <h4 className="text-sm font-semibold text-amber-950">Stop automatic renewal?</h4>
          <p className="text-sm leading-6 text-amber-900">
            Paystack will stop charging you for future billing periods.
            {renewalDate ? " Your current paid period is scheduled to end on " + renewalDate + "." : " Your already-paid access continues until the current period ends."}
            {" "}This action does not delete transactions or other business data.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="danger" type="button" loading={submitting} onClick={cancelRenewal}>
              Confirm cancellation
            </Button>
            <Button variant="secondary" type="button" disabled={submitting} onClick={() => setConfirming(false)}>
              Keep subscription
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          {canCancel && (
            <Button variant="outline" type="button" onClick={() => { setConfirming(true); setNotice(null); }}>
              Cancel subscription
            </Button>
          )}
          <Button variant="secondary" size="sm" type="button" disabled={loading || submitting} onClick={() => void loadSubscription()}>
            {loading ? "Checking..." : "Refresh billing status"}
          </Button>
        </div>
      )}
    </div>
  );
}
