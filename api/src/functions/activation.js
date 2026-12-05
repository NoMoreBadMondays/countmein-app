
import { app } from "@azure/functions";
import { TableClient } from "@azure/data-tables";
import {
  randomBytes,
  createHash
} from "node:crypto";

function jsonResponse(status, body) {
  return {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "application/json",
      "Referrer-Policy": "no-referrer"
    },
    jsonBody: body
  };
}

function hashValue(value) {
  return createHash("sha256")
    .update(value)
    .digest("hex");
}

function generateActivationCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = randomBytes(20);

  const characters = Array.from(
    bytes,
    byte => alphabet[byte & 31]
  ).join("");

  return "CMI-" + characters.match(/.{4}/g).join("-");
}

async function stripeGet(path, secretKey) {
  const response = await fetch(
    "https://api.stripe.com/v1/" + path,
    {
      method: "GET",
      headers: {
        Authorization: "Bearer " + secretKey,
        "Stripe-Version": "2024-06-20"
      },
      signal: AbortSignal.timeout(15000)
    }
  );

  if (response.status === 404) {
    return null;
  }

  if (!response.ok) {
    throw new Error("Stripe verification failed");
  }

  return response.json();
}

app.http("activation", {
  methods: ["POST"],
  authLevel: "anonymous",
  route: "activation",

  handler: async (request, context) => {
    try {
      const secretKey = process.env.STRIPE_SECRET_KEY;
      const expectedPrice = process.env.STRIPE_PRICE_ID;
      const expectedLink = process.env.STRIPE_PAYMENT_LINK_ID;
      const connectionString =
        process.env.COUNTMEIN_STORAGE_CONNECTION;

      if (
        !secretKey ||
        !expectedPrice ||
        !expectedLink ||
        !connectionString
      ) {
        return jsonResponse(503, {
          error: "Activation is temporarily unavailable."
        });
      }

      // Keep activation restricted to Stripe test mode.
      if (!secretKey.startsWith("sk_test_")) {
        return jsonResponse(503, {
          error: "Live activation is not enabled."
        });
      }

      let body;

      try {
        body = await request.json();
      } catch {
        return jsonResponse(400, {
          error: "Invalid activation request."
        });
      }

      const sessionId =
        typeof body?.sessionId === "string"
          ? body.sessionId.trim()
          : "";

      if (
        !/^cs_test_[A-Za-z0-9_]{10,250}$/.test(sessionId)
      ) {
        return jsonResponse(400, {
          error: "Invalid checkout reference."
        });
      }

      const session = await stripeGet(
        "checkout/sessions/" +
          encodeURIComponent(sessionId),
        secretKey
      );

      if (!session) {
        return jsonResponse(404, {
          error: "Checkout could not be found."
        });
      }

      // Verify that this is a completed checkout
      // for the correct Count Me In! payment link.
      if (
        session.livemode !== false ||
        session.mode !== "payment" ||
        session.payment_link !== expectedLink ||
        session.status !== "complete" ||
        session.currency !== "gbp"
      ) {
        context.warn(
          "Checkout eligibility verification failed."
        );

        return jsonResponse(403, {
          error: "This checkout is not eligible for activation."
        });
      }

      // Standard £4.99 paid checkout.
      const paid =
        session.payment_status === "paid" &&
        session.amount_total === 499;

      // Fully discounted £0.00 checkout.
      // Accept either eligible payment status,
      // but require a verified full discount.
      const complimentary =
        (
          session.payment_status === "paid" ||
          session.payment_status === "no_payment_required"
        ) &&
        session.amount_total === 0 &&
        session.amount_subtotal === 499 &&
        session.total_details?.amount_discount === 499;

      if (!paid && !complimentary) {

        // Safe diagnostic information for Azure logs.
        // No customer details or activation codes.
        context.warn(
          "Payment verification rejected:",
          JSON.stringify({
            paymentStatus: session.payment_status,
            checkoutStatus: session.status,
            amountTotal: session.amount_total,
            amountSubtotal: session.amount_subtotal,
            amountDiscount:
              session.total_details?.amount_discount,
            currency: session.currency
          })
        );

        return jsonResponse(403, {
          error: "Payment has not been confirmed."
        });
      }

      // Verify the exact product and quantity.
      const items = await stripeGet(
        "checkout/sessions/" +
          encodeURIComponent(sessionId) +
          "/line_items?limit=10",
        secretKey
      );

      if (
        !items ||
        items.has_more ||
        !Array.isArray(items.data) ||
        items.data.length !== 1 ||
        items.data[0].price?.id !== expectedPrice ||
        items.data[0].quantity !== 1
      ) {
        context.warn(
          "Purchased product verification failed."
        );

        return jsonResponse(403, {
          error: "The purchased product could not be verified."
        });
      }

      const table = TableClient.fromConnectionString(
        connectionString,
        "ActivationCodes"
      );

      const partitionKey = "test";
      const rowKey = hashValue(sessionId);

      let existing = null;

      try {
        existing = await table.getEntity(
          partitionKey,
          rowKey
        );
      } catch (error) {
        if (error.statusCode !== 404) {
          throw error;
        }
      }

      // Return the original code if this checkout
      // has already generated one.
      if (existing) {
        return jsonResponse(200, {
          success: true,
          activationCode: existing.activationCode,
          redeemed: existing.status === "redeemed",
          testMode: true
        });
      }

      const activationCode = generateActivationCode();

      const entity = {
        partitionKey,
        rowKey,
        activationCode,
        activationCodeHash: hashValue(activationCode),
        status: "unused",
        purchaseType: complimentary
          ? "complimentary"
          : "paid",
        amountPaid: session.amount_total,
        currency: "gbp",
        createdAt: new Date().toISOString(),
        testMode: true
      };

      try {
        await table.createEntity(entity);
      } catch (error) {
        if (error.statusCode !== 409) {
          throw error;
        }

        // Prevent duplicate activation codes
        // from simultaneous requests.
        const saved = await table.getEntity(
          partitionKey,
          rowKey
        );

        return jsonResponse(200, {
          success: true,
          activationCode: saved.activationCode,
          redeemed: saved.status === "redeemed",
          testMode: true
        });
      }

      return jsonResponse(201, {
        success: true,
        activationCode,
        redeemed: false,
        testMode: true
      });

    } catch (error) {
      context.error(
        "Count Me In activation verification failed."
      );

      return jsonResponse(500, {
        error:
          "Unable to generate your activation code. Please try again."
      });
    }
  }
});
