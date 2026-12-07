import "server-only";

import { getAdminDb } from "@/lib/firebase/admin";
import { AuthError, errorResponse, verifyRequest } from "@/lib/ai/route-auth";

export const runtime = "nodejs";
export const maxDuration = 30;

const PAYSTACK_API = "https://api.paystack.co";
const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY;

type SubscriptionRecord = {
  businessId?: string;
  subscriptionCode?: string;
  customerCode?: string | null;
  paystackPlanCode?: string | null;
  emailToken?: string | null;
  status?: string | null;
  nextPaymentDate?: string | null;
  cancelRequestedAt?: number;
};

type ProviderSubscription = {
  subscription_code?: string;
  email_token?: string;
  status?: string;
  next_payment_date?: string | null;
  customer?: { customer_code?: string } | null;
  plan?: { plan_code?: string } | null;
};

const ENDED = new Set(["cancelled", "completed", "complete", "disabled"]);
const NO_RENEW = new Set(["non-renewing", ...ENDED]);

function safeDate(value: unknown): string | null {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString();
}

async function parseInput(req: Request): Promise<string> {
  const json = await req.json().catch(() => ({})) as { businessId?: unknown };
  if (typeof json.businessId !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(json.businessId)) {
    throw new AuthError(400, "A valid business ID is required.");
  }
  return json.businessId;
}

function sanitizedView(sub: SubscriptionRecord | undefined) {
  const status = sub?.status ?? null;
  const cancelled = !!sub?.cancelRequestedAt || (status !== null && NO_RENEW.has(status));
  return {
    hasSubscription: !!sub?.subscriptionCode,
    status,
    nextPaymentDate: safeDate(sub?.nextPaymentDate),
    cancelled,
    cancelRequestedAt: typeof sub?.cancelRequestedAt === "number" ? sub.cancelRequestedAt : null,
    canCancel: !!sub?.subscriptionCode && !cancelled && Boolean(PAYSTACK_SECRET),
    providerConfigured: Boolean(PAYSTACK_SECRET),
  };
}

export async function GET(req: Request) {
  try {
    const businessId = new URL(req.url).searchParams.get("businessId");
    if (!businessId || !/^[A-Za-z0-9_-]{8,128}$/.test(businessId)) {
      throw new AuthError(400, "A valid business ID is required.");
    }
    // Only the business owner is permitted to manage payment agreements.
    await verifyRequest(req, businessId);
    const snap = await getAdminDb().doc("subscriptions/" + businessId).get();
    const saved = snap.exists ? snap.data() as SubscriptionRecord : undefined;

    // A webhook can be delayed or missed. The local nextPaymentDate is a
    // historical snapshot, NOT proof of a future charge.
    let verified = false;
    let resolved = saved;
    if (PAYSTACK_SECRET && saved?.subscriptionCode) {
      try {
        const response = await fetch(
          PAYSTACK_API + "/subscription/" + encodeURIComponent(saved.subscriptionCode),
          {
            headers: { Authorization: "Bearer " + PAYSTACK_SECRET },
            cache: "no-store",
            signal: AbortSignal.timeout(10000),
          }
        );
        const result = await response.json().catch(() => null) as {
          status?: boolean;
          data?: ProviderSubscription;
        } | null;
        const provider = result?.data;
        if (response.ok && result?.status && provider &&
            provider.subscription_code === saved.subscriptionCode &&
            (!saved.customerCode || !provider.customer?.customer_code ||
              saved.customerCode === provider.customer.customer_code)) {
          resolved = {
            ...saved,
            status: provider.status?.toLowerCase() ?? saved.status,
            // An absent next_payment_date should not silently reinstate an old
            // billing date and present it as an upcoming charge.
            nextPaymentDate: provider.next_payment_date ?? null,
          };
          verified = true;
        }
      } catch {
        // Preserve the stored snapshot but mark it as unverified in the UI.
      }
    }

    const view = sanitizedView(resolved);
    const liveStatus = resolved?.status?.toLowerCase() ?? "";
    const liveNextDate = safeDate(resolved?.nextPaymentDate);
    const hasFuturePeriod = liveNextDate !== null &&
      Date.parse(liveNextDate) > Date.now();
    const nonRenewing = liveStatus === "non-renewing";
    const isEnded = ENDED.has(liveStatus);

    return Response.json({
      ...view,
      // Trust current Paystack status over old cancellation flags, but never
      // claim renewal is verified when the provider request was unavailable.
      cancelled: verified ? (nonRenewing || isEnded) : view.cancelled,
      canCancel: verified
        ? Boolean(saved?.subscriptionCode && ["active", "attention"].includes(liveStatus))
        : false,
      canResume: verified && nonRenewing && hasFuturePeriod,
      canStartNew: verified && (isEnded || (nonRenewing && !hasFuturePeriod)),
      providerVerified: verified,
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(req: Request) {
  try {
    const businessId = await parseInput(req);
    const { uid } = await verifyRequest(req, businessId);
    if (!PAYSTACK_SECRET) {
      throw new AuthError(503, "Paystack is not configured. Please contact support to stop recurring payments.");
    }

    const db = getAdminDb();
    const businessRef = db.doc("businesses/" + businessId);
    const subscriptionRef = db.doc("subscriptions/" + businessId);
    const [businessSnap, subscriptionSnap] = await Promise.all([
      businessRef.get(),
      subscriptionRef.get(),
    ]);

    const business = businessSnap.data();
    const subscription = subscriptionSnap.data() as SubscriptionRecord | undefined;
    if (!businessSnap.exists || business?.ownerId !== uid) {
      throw new AuthError(403, "Only the business owner can cancel billing.");
    }
    if (!subscription?.subscriptionCode || subscription.businessId !== businessId) {
      throw new AuthError(409, "No Paystack subscription is linked to this business. Please contact support to verify billing.");
    }
    if (business.plan !== "pro" && business.plan !== "premium") {
      throw new AuthError(409, "This business has no active paid plan to cancel. Trials do not renew automatically.");
    }

    if (subscription.cancelRequestedAt || (subscription.status && NO_RENEW.has(subscription.status))) {
      return Response.json({
        ...sanitizedView(subscription),
        message: "Renewal is already disabled for this subscription.",
      }, { headers: { "Cache-Control": "no-store" } });
    }

    // Fetch from Paystack instead of trusting a client-supplied code/token.
    const code = subscription.subscriptionCode;
    const providerResponse = await fetch(PAYSTACK_API + "/subscription/" + encodeURIComponent(code), {
      method: "GET",
      headers: { Authorization: "Bearer " + PAYSTACK_SECRET },
      cache: "no-store",
      signal: AbortSignal.timeout(10000),
    });
    const providerResult = await providerResponse.json().catch(() => null) as {
      status?: boolean;
      data?: ProviderSubscription;
    } | null;

    if (!providerResponse.ok || !providerResult?.status || !providerResult.data) {
      throw new AuthError(502, "Could not confirm this subscription with Paystack. No changes were made; try again.");
    }
    const provider = providerResult.data;
    if (provider.subscription_code !== code) {
      throw new AuthError(409, "Paystack returned a different subscription. No changes were made.");
    }
    if (subscription.customerCode && provider.customer?.customer_code &&
        subscription.customerCode !== provider.customer.customer_code) {
      throw new AuthError(409, "The Paystack customer does not match the saved subscription.");
    }
    if (subscription.paystackPlanCode && provider.plan?.plan_code &&
        subscription.paystackPlanCode !== provider.plan.plan_code) {
      throw new AuthError(409, "The Paystack plan does not match the saved subscription.");
    }

    const providerStatus = provider.status?.toLowerCase() ?? "";
    if (!NO_RENEW.has(providerStatus)) {
      const emailToken = provider.email_token || subscription.emailToken;
      if (!emailToken) {
        throw new AuthError(409, "This Paystack subscription has no cancellation token. Please contact support to disable renewal.");
      }
      const stopResponse = await fetch(PAYSTACK_API + "/subscription/disable", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + PAYSTACK_SECRET,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ code, token: emailToken }),
        cache: "no-store",
        signal: AbortSignal.timeout(10000),
      });
      const stopResult = await stopResponse.json().catch(() => null) as {
        status?: boolean;
      } | null;
      if (!stopResponse.ok || !stopResult?.status) {
        throw new AuthError(502, "Paystack did not confirm cancellation. No local billing changes were made.");
      }
    }

    const now = Date.now();
    const endDate = safeDate(provider.next_payment_date) ?? safeDate(subscription.nextPaymentDate);
    const finalStatus = ENDED.has(providerStatus) ? providerStatus : "non-renewing";

    // Persist only after Paystack confirms the change. Never remove Pro here;
    // the subscription.disable webhook handles the end of the paid period.
    await db.runTransaction(async (tx) => {
      // Firestore requires all transaction reads before any writes.
      const [current, freshBusiness] = await Promise.all([
        tx.get(subscriptionRef),
        tx.get(businessRef),
      ]);
      if (!current.exists || current.data()?.subscriptionCode !== code) {
        throw new AuthError(409, "A newer subscription was detected. Please refresh billing.");
      }
      const currentStatus = current.data()?.status as string | undefined;
      if (currentStatus && ENDED.has(currentStatus)) return;
      tx.update(subscriptionRef, {
        status: finalStatus,
        cancelRequestedAt: now,
        cancelRequestedBy: uid,
        nextPaymentDate: endDate,
        updatedAt: now,
      });

      // If Paystack says this is already fully disabled, do not keep Pro indefinitely
      // just because a webhook was missed.
      if (ENDED.has(finalStatus) && freshBusiness.exists &&
          (freshBusiness.data()?.plan === "pro" || freshBusiness.data()?.plan === "premium")) {
        tx.update(businessRef, {
          plan: "free",
          planUpdatedAt: now,
          planSource: "paystack:subscription-" + finalStatus,
        });
      }
    });

    return Response.json({
      hasSubscription: true,
      status: finalStatus,
      nextPaymentDate: endDate,
      cancelled: true,
      cancelRequestedAt: now,
      canCancel: false,
      canResume: finalStatus === "non-renewing" &&
        endDate !== null && Date.parse(endDate) > Date.now(),
      canStartNew: ENDED.has(finalStatus) ||
        (endDate !== null && Date.parse(endDate) <= Date.now()),
      providerConfigured: true,
      providerVerified: true,
      message: ENDED.has(finalStatus)
        ? "Subscription cancelled. Your account is now on the Free plan."
        : "Automatic renewal has been turned off. You will not be charged again for this subscription.",
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      return Response.json({ error: "Paystack did not respond. Please try again." }, { status: 504 });
    }
    return errorResponse(error);
  }
}
