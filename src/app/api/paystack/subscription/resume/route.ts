import "server-only";

import { FieldValue } from "firebase-admin/firestore";
import { AuthError, errorResponse, verifyRequest } from "@/lib/ai/route-auth";
import { getAdminDb } from "@/lib/firebase/admin";

export const runtime = "nodejs";
export const maxDuration = 30;

const PAYSTACK_API = "https://api.paystack.co";
const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY;

type LocalSubscription = {
  businessId?: string;
  subscriptionCode?: string;
  customerCode?: string | null;
  paystackPlanCode?: string | null;
  emailToken?: string | null;
  status?: string | null;
  nextPaymentDate?: string | null;
  cancelRequestedAt?: number;
};

type PaystackSubscription = {
  subscription_code?: string;
  email_token?: string;
  status?: string;
  next_payment_date?: string | null;
  customer?: { customer_code?: string } | null;
  plan?: { plan_code?: string } | null;
};

const ENDED = new Set(["cancelled", "completed", "complete", "disabled"]);

function validDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

async function fetchProvider(code: string): Promise<PaystackSubscription> {
  const result = await fetch(PAYSTACK_API + "/subscription/" + encodeURIComponent(code), {
    method: "GET",
    headers: { Authorization: "Bearer " + PAYSTACK_SECRET },
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  const body = await result.json().catch(() => null) as {
    status?: boolean;
    data?: PaystackSubscription;
  } | null;

  if (!result.ok || !body?.status || !body.data) {
    throw new AuthError(502, "Could not verify this subscription with Paystack. Billing has not been changed.");
  }
  if (body.data.subscription_code !== code) {
    throw new AuthError(409, "Paystack returned a different subscription. Billing has not been changed.");
  }
  return body.data;
}

/**
 * Restarts automatic renewal only for a Paystack subscription that is
 * currently non-renewing and still in its paid period.
 * A fully ended subscription must use the normal authenticated checkout.
 */
export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => ({})) as { businessId?: unknown };
    if (typeof body.businessId !== "string" ||
        !/^[A-Za-z0-9_-]{8,128}$/.test(body.businessId)) {
      throw new AuthError(400, "A valid business ID is required.");
    }
    const { uid } = await verifyRequest(req, body.businessId);
    if (!PAYSTACK_SECRET) {
      throw new AuthError(503, "Paystack is not configured. Contact support to resume recurring billing.");
    }

    const db = getAdminDb();
    const bizRef = db.doc("businesses/" + body.businessId);
    const subRef = db.doc("subscriptions/" + body.businessId);
    const [bizSnap, subSnap] = await Promise.all([bizRef.get(), subRef.get()]);
    const business = bizSnap.data();
    const subscription = subSnap.data() as LocalSubscription | undefined;

    if (!bizSnap.exists || business?.ownerId !== uid) {
      throw new AuthError(403, "Only the business owner can manage subscription payments.");
    }
    if (!subscription?.subscriptionCode || subscription.businessId !== body.businessId) {
      throw new AuthError(409, "No existing Paystack subscription is linked to this business.");
    }
    if (business.plan !== "pro" && business.plan !== "premium") {
      throw new AuthError(409, "Your previous paid subscription has ended. Start a new Pro checkout instead.");
    }

    // Do not trust client-provided subscription identifiers or tokens.
    const code = subscription.subscriptionCode;
    const provider = await fetchProvider(code);
    if (subscription.customerCode && provider.customer?.customer_code &&
        subscription.customerCode !== provider.customer.customer_code) {
      throw new AuthError(409, "The Paystack customer does not match the saved subscription.");
    }
    if (subscription.paystackPlanCode && provider.plan?.plan_code &&
        subscription.paystackPlanCode !== provider.plan.plan_code) {
      throw new AuthError(409, "The Paystack plan does not match the saved subscription.");
    }

    const status = provider.status?.trim().toLowerCase() ?? "";
    if (ENDED.has(status)) {
      throw new AuthError(409, "That subscription has ended. To continue billing, start a new Pro checkout.");
    }
    if (status === "active" || status === "attention") {
      // Idempotent: if Paystack already renews, synchronize stale local state.
      await db.runTransaction(async (tx) => {
        const fresh = await tx.get(subRef);
        if (fresh.data()?.subscriptionCode !== code) {
          throw new AuthError(409, "A newer subscription is linked to this business.");
        }
        tx.update(subRef, {
          status,
          cancelRequestedAt: FieldValue.delete(),
          cancelRequestedBy: FieldValue.delete(),
          resumedAt: Date.now(),
          resumedBy: uid,
          nextPaymentDate: validDate(provider.next_payment_date),
          updatedAt: Date.now(),
        });
      });
      return Response.json({
        hasSubscription: true,
        status,
        nextPaymentDate: validDate(provider.next_payment_date),
        cancelled: false,
        cancelRequestedAt: null,
        canCancel: true,
        canResume: false,
        canStartNew: false,
        providerConfigured: true,
        providerVerified: true,
        message: "Automatic billing is already enabled for this subscription.",
      }, { headers: { "Cache-Control": "no-store" } });
    }
    if (status !== "non-renewing") {
      throw new AuthError(409, "This subscription cannot currently be resumed. Refresh its status or contact support.");
    }

    const periodEnd = validDate(provider.next_payment_date);
    if (!periodEnd || Date.parse(periodEnd) <= Date.now()) {
      throw new AuthError(409,
        "The recorded subscription period has ended or has no confirmed future date. Start a new Pro checkout instead.");
    }
    const token = provider.email_token || subscription.emailToken;
    if (!token) {
      throw new AuthError(409, "Paystack did not provide an enable token. Contact support to resume renewal.");
    }

    const enableResponse = await fetch(PAYSTACK_API + "/subscription/enable", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + PAYSTACK_SECRET,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ code, token }),
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    const enabled = await enableResponse.json().catch(() => null) as {
      status?: boolean;
      message?: string;
    } | null;
    if (!enableResponse.ok || !enabled?.status) {
      throw new AuthError(502, "Paystack did not confirm renewal. Billing was not marked active in the app.");
    }

    const now = Date.now();
    // After a successful Paystack enable response, mark the original
    // subscription as renewing. This does not create a new subscription.
    await db.runTransaction(async (tx) => {
      const fresh = await tx.get(subRef);
      if (!fresh.exists || fresh.data()?.subscriptionCode !== code) {
        throw new AuthError(409, "Paystack enabled renewal, but a newer subscription is linked locally. Contact support.");
      }
      tx.update(subRef, {
        status: "active",
        cancelRequestedAt: FieldValue.delete(),
        cancelRequestedBy: FieldValue.delete(),
        resumedAt: now,
        resumedBy: uid,
        nextPaymentDate: periodEnd,
        updatedAt: now,
      });
    });

    return Response.json({
      hasSubscription: true,
      status: "active",
      nextPaymentDate: periodEnd,
      cancelled: false,
      cancelRequestedAt: null,
      canCancel: true,
      canResume: false,
      canStartNew: false,
      providerConfigured: true,
      providerVerified: true,
      message: "Automatic renewal is enabled again. Your existing Pro subscription will continue on Paystack's billing schedule.",
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      return Response.json({
        error: "Paystack did not respond. The renewal status is uncertain; refresh billing status before trying again.",
      }, { status: 504 });
    }
    return errorResponse(error);
  }
}
