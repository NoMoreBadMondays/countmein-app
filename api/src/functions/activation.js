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

      // Keep this initial implementation in test mode.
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

      if (
        session.livemode !== false ||
        session.mode !== "payment" ||
        session.payment_link !== expectedLink ||
        session.status !== "complete" ||
        session.currency !== "gbp"
      ) {
        return jsonResponse(403, {
          error: "This checkout is not eligible for activation."
        });
      }

      const paid =
        session.payment_status === "paid" &&
        session.amount_total === 499;

      const complimentary =
        session.payment_status === "no_payment_required" &&
        session.amount_total === 0;

      if (!paid && !complimentary) {
        return jsonResponse(403, {
          error: "Payment has not been confirmed."
        });
      }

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

        // A simultaneous request may already
        // have generated the activation code.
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
