import { app } from "@azure/functions";
import { TableClient } from "@azure/data-tables";
import {
  randomBytes,
  randomUUID,
  createHash
} from "node:crypto";

const WEBSITE_URL =
  "https://ambitious-bay-07ef57e10.1.azurestaticapps.net";

const RETENTION_MS = 24 * 60 * 60 * 1000;

function hashToken(token) {
  return createHash("sha256")
    .update(token)
    .digest("hex");
}

function jsonResponse(status, body) {
  return {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "application/json"
    },
    jsonBody: body
  };
}

app.http("createEvent", {
  methods: ["POST"],
  authLevel: "anonymous",
  route: "events",

  handler: async (request, context) => {
    try {

      // Read the event details.
      let body;

      try {
        body = await request.json();
      } catch {
        return jsonResponse(400, {
          error: "A valid JSON request is required"
        });
      }

      // Validate the event name.
      const eventName = String(
        body?.name ?? ""
      ).trim();

      if (
        !eventName ||
        eventName.length > 100
      ) {
        return jsonResponse(400, {
          error:
            "Event name must be between 1 and 100 characters"
        });
      }

      const now = Date.now();

      // Activation configuration.
      // Disabled by default to protect the existing app
      // while the payment integration is being prepared.
      const activationRequired =
        process.env.COUNTMEIN_REQUIRE_ACTIVATION === "true";

      const activationMode =
        process.env.COUNTMEIN_ACTIVATION_MODE || "test";

      if (
        activationMode !== "test" &&
        activationMode !== "live"
      ) {
        return jsonResponse(503, {
          error: "Activation is temporarily unavailable."
        });
      }

      // Read and normalise the activation code.
      const activationCode =
        typeof body?.activationCode === "string"
          ? body.activationCode.trim().toUpperCase()
          : "";

      const activationRequested =
        activationRequired || activationCode.length > 0;

      if (activationRequested && !activationCode) {
        return jsonResponse(402, {
          error:
            "An activation code is required to create a new event.",
          code: "ACTIVATION_REQUIRED"
        });
      }

      if (
        activationRequested &&
        !/^CMI-(?:[A-HJ-NP-Z2-9]{4}-){4}[A-HJ-NP-Z2-9]{4}$/.test(
          activationCode
        )
      ) {
        return jsonResponse(400, {
          error: "Please enter a valid activation code.",
          code: "INVALID_ACTIVATION_CODE"
        });
      }

      // Validate the selected event end time.
      let eventEndsAt = null;
      let deleteAfter = null;

      if (
        activationRequested ||
        body?.eventEndsAt !== undefined
      ) {

        const suppliedEnd = body.eventEndsAt;

        if (
          typeof suppliedEnd !== "string" ||
          !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(
            suppliedEnd
          )
        ) {
          return jsonResponse(400, {
            error:
              "Please select a valid event end date and time"
          });
        }

        const endTime = Date.parse(suppliedEnd);

        if (
          !Number.isFinite(endTime) ||
          endTime <= now ||
          endTime > 253402214399999 - RETENTION_MS
        ) {
          return jsonResponse(400, {
            error:
              "The event end time must be a valid future date"
          });
        }

        eventEndsAt =
          new Date(endTime).toISOString();

        deleteAfter =
          new Date(endTime + RETENTION_MS).toISOString();
      }

      // Validate the optional welcome delay.
      const welcomeDelaySeconds =
        body?.welcomeDelaySeconds ?? 0;

      if (
        !Number.isInteger(welcomeDelaySeconds) ||
        welcomeDelaySeconds < 0 ||
        welcomeDelaySeconds > 300
      ) {
        return jsonResponse(400, {
          error:
            "Welcome delay must be between 0 and 300 seconds"
        });
      }

      // Connect to Azure Table Storage.
      const connectionString =
        process.env.COUNTMEIN_STORAGE_CONNECTION;

      if (!connectionString) {
        throw new Error(
          "Missing Azure Storage connection setting"
        );
      }

      const eventsTable =
        TableClient.fromConnectionString(
          connectionString,
          "Events"
        );

      let activationHash = null;
      let activationRecord = null;
      let activationTable = null;
      let redemptionKey = null;

      if (activationRequested) {

        activationHash = hashToken(activationCode);

        activationTable =
          TableClient.fromConnectionString(
            connectionString,
            "ActivationCodes"
          );

        // Find the activation code issued by the
        // verified Stripe checkout.
        const matchingCodes =
          activationTable.listEntities({
            queryOptions: {
              filter:
                `PartitionKey eq '${activationMode}' ` +
                `and activationCodeHash eq '${activationHash}'`
            }
          });

        for await (const entity of matchingCodes) {

          if (activationRecord) {
            throw new Error(
              "Duplicate activation record detected"
            );
          }

          activationRecord = entity;
        }

        if (
          !activationRecord ||
          activationRecord.testMode !==
            (activationMode === "test") ||
          activationRecord.currency !== "gbp" ||
          !(
            (
              activationRecord.purchaseType === "paid" &&
              activationRecord.amountPaid === 499
            ) ||
            (
              activationRecord.purchaseType ===
                "complimentary" &&
              activationRecord.amountPaid === 0
            )
          )
        ) {
          return jsonResponse(403, {
            error:
              "This activation code could not be verified.",
            code: "INVALID_ACTIVATION_CODE"
          });
        }

        if (activationRecord.status === "redeemed") {
          return jsonResponse(409, {
            error:
              "This activation code has already been used.",
            code: "ACTIVATION_ALREADY_USED"
          });
        }

        if (activationRecord.status !== "unused") {
          return jsonResponse(403, {
            error:
              "This activation code is no longer available.",
            code: "INVALID_ACTIVATION_CODE"
          });
        }

        // Permanent redemption marker.
        // This remains even after the event is deleted.
        redemptionKey =
          "activation-" +
          activationMode +
          "-" +
          activationHash;
      }

      // Create a unique event.
      const eventId = randomUUID();

      // Generate a private organiser token.
      const organiserToken = randomBytes(32)
        .toString("hex");

      const eventEntity = {
        partitionKey: "event",
        rowKey: eventId,
        name: eventName,
        ownerId: "anonymous",
        organiserTokenHash: hashToken(organiserToken),
        createdAt: new Date(now).toISOString(),
        status: "active",
        welcomeDelaySeconds
      };

      // Preserve automatic event data deletion.
      if (eventEndsAt && deleteAfter) {
        eventEntity.eventEndsAt = eventEndsAt;
        eventEntity.deleteAfter = deleteAfter;
      }

      if (activationRequested) {

        eventEntity.activationMode = activationMode;

        const redemptionEntity = {
          partitionKey: "event",
          rowKey: redemptionKey,
          entityType: "activationRedemption",
          activationMode,
          redeemedAt: new Date(now).toISOString()
        };

        try {

          // Atomic transaction:
          // Both records are created together or neither is.
          // A duplicate redemption marker prevents a second
          // event from being created using the same code.
          await eventsTable.submitTransaction([
            ["create", redemptionEntity],
            ["create", eventEntity]
          ]);

        } catch (error) {

          // Check whether the code has already been used.
          let existingRedemption = null;

          try {
            existingRedemption =
              await eventsTable.getEntity(
                "event",
                redemptionKey
              );
          } catch (lookupError) {
            if (lookupError.statusCode !== 404) {
              throw lookupError;
            }
          }

          if (existingRedemption) {
            return jsonResponse(409, {
              error:
                "This activation code has already been used. " +
                "If your event did not appear, contact support.",
              code: "ACTIVATION_ALREADY_USED"
            });
          }

          throw error;
        }

        // Update the activation record for reporting.
        // The permanent redemption marker remains the
        // authoritative protection against duplicate use.
        try {

          await activationTable.updateEntity(
            {
              partitionKey:
                activationRecord.partitionKey,
              rowKey:
                activationRecord.rowKey,
              status: "redeemed",
              redeemedAt:
                new Date(now).toISOString()
            },
            "Merge"
          );

        } catch {

          // The event has already been created successfully.
          // Do not report a failed creation simply because
          // the secondary reporting update failed.
          context.warn(
            "Activation reporting update failed."
          );
        }

      } else {

        // Preserve existing event creation until
        // activation enforcement is enabled.
        await eventsTable.createEntity(eventEntity);
      }

      // Generate the event URLs.
      const displayUrl =
        `${WEBSITE_URL}/?event=${encodeURIComponent(eventId)}`;

      const checkinUrl =
        `${WEBSITE_URL}/checkin?event=${encodeURIComponent(eventId)}`;

      return jsonResponse(201, {
        app: "Count Me In!",
        eventId,
        name: eventName,
        displayUrl,
        checkinUrl,
        organiserToken,
        eventEndsAt,
        deleteAfter,
        welcomeDelaySeconds,
        activationRedeemed: activationRequested
      });

    } catch (error) {

      context.error(
        "Event creation failed.",
        error?.name || "UnknownError",
        error?.statusCode || ""
      );

      return jsonResponse(500, {
        error:
          "Unable to create event. Please try again or contact support."
      });
    }
  }
});
