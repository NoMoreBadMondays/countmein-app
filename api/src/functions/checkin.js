import { app } from "@azure/functions";
import { TableClient } from "@azure/data-tables";
import { randomUUID } from "node:crypto";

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

function isEventOpen(event) {
  if (event.status !== "active") {
    return false;
  }

  // Maintain compatibility with existing events.
  if (event.eventEndsAt === undefined) {
    return true;
  }

  const endTime = Date.parse(event.eventEndsAt);

  return Number.isFinite(endTime) &&
    Date.now() < endTime;
}

app.http("checkin", {
  methods: ["POST"],
  authLevel: "anonymous",
  route: "checkin",

  handler: async (request, context) => {
    try {
      const connectionString =
        process.env.COUNTMEIN_STORAGE_CONNECTION;

      if (!connectionString) {
        throw new Error("Storage connection is missing");
      }

      let body;

      try {
        body = await request.json();
      } catch {
        return jsonResponse(400, {
          error: "Invalid request"
        });
      }

      const eventId = String(
        body?.eventId ?? ""
      ).trim();

      const firstName = String(
        body?.firstName ?? ""
      ).trim();

      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(eventId) ||
        !firstName ||
        firstName.length > 60 ||
        /[\x00-\x1f\x7f]/.test(firstName)
      ) {
        return jsonResponse(400, {
          error: "Invalid event or first name"
        });
      }

      const eventsTable =
        TableClient.fromConnectionString(
          connectionString,
          "Events"
        );

      const checkinsTable =
        TableClient.fromConnectionString(
          connectionString,
          "CheckIns"
        );

      // Confirm the event exists.
      let event;

      try {
        event = await eventsTable.getEntity(
          "event",
          eventId
        );
      } catch (error) {
        if (error.statusCode === 404) {
          return jsonResponse(404, {
            error: "This event is no longer available"
          });
        }

        throw error;
      }

      // Prevent check-ins after the event ends.
      if (!isEventOpen(event)) {
        return jsonResponse(403, {
          error: "This event has ended and check-ins are now closed"
        });
      }

      const checkinId = randomUUID();

      await checkinsTable.createEntity({
        partitionKey: eventId,
        rowKey: checkinId,
        firstName,
        checkedInAt: new Date().toISOString()
      });

      // Recheck the event after saving to protect
      // against an event closing during check-in.
      let stillOpen = false;

      try {
        const currentEvent =
          await eventsTable.getEntity(
            "event",
            eventId
          );

        stillOpen = isEventOpen(currentEvent);

      } catch (error) {
        if (error.statusCode !== 404) {
          throw error;
        }
      }

      if (!stillOpen) {
        try {
          await checkinsTable.deleteEntity(
            eventId,
            checkinId
          );
        } catch (error) {
          if (error.statusCode !== 404) {
            throw error;
          }
        }

        return jsonResponse(403, {
          error: "This event has ended and check-ins are now closed"
        });
      }

      return jsonResponse(201, {
        success: true,
        message: "You're checked in!"
      });

    } catch (error) {
      context.error("Check-in failed");

      return jsonResponse(500, {
        error: "Unable to complete check-in"
      });
    }
  }
});
