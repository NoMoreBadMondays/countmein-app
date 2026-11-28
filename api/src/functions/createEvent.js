import { app } from "@azure/functions";
import { TableClient } from "@azure/data-tables";
import { randomBytes, randomUUID, createHash } from "node:crypto";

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
          error: "Event name must be between 1 and 100 characters"
        });
      }

      const now = Date.now();

      // Validate the selected event end time.
      // Temporarily allow the existing display to create
      // events until the updated HTML is deployed.
      let eventEndsAt = null;
      let deleteAfter = null;

      if (body?.eventEndsAt !== undefined) {

        const suppliedEnd = body.eventEndsAt;

        if (
          typeof suppliedEnd !== "string" ||
          !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(suppliedEnd)
        ) {
          return jsonResponse(400, {
            error: "Please select a valid event end date and time"
          });
        }

        const endTime = Date.parse(suppliedEnd);

        if (
          !Number.isFinite(endTime) ||
          endTime <= now ||
          endTime > 253402214399999 - RETENTION_MS
        ) {
          return jsonResponse(400, {
            error: "The event end time must be a valid future date"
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
          error: "Welcome delay must be between 0 and 300 seconds"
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

      // Store the retention dates when supplied.
      if (eventEndsAt && deleteAfter) {
        eventEntity.eventEndsAt = eventEndsAt;
        eventEntity.deleteAfter = deleteAfter;
      }

      await eventsTable.createEntity(eventEntity);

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
        welcomeDelaySeconds
      });

    } catch (error) {
      context.error("Event creation failed", error);

      return jsonResponse(500, {
        error: "Unable to create event"
      });
    }
  }
});
