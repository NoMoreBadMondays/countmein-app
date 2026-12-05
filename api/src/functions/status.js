import { app } from "@azure/functions";
import { TableClient } from "@azure/data-tables";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

app.http("status", {
  methods: ["GET"],
  authLevel: "anonymous",
  route: "status",

  handler: async (request, context) => {
    try {
      const eventId = request.query.get("event");

      if (
        !eventId ||
        !UUID_PATTERN.test(eventId)
      ) {
        return jsonResponse(400, {
          status: "error",
          message: "A valid event ID is required"
        });
      }

      const connectionString =
        process.env.COUNTMEIN_STORAGE_CONNECTION;

      if (!connectionString) {
        throw new Error(
          "COUNTMEIN_STORAGE_CONNECTION is missing"
        );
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

      let event;

      try {
        event = await eventsTable.getEntity(
          "event",
          eventId
        );
      } catch (error) {
        if (error.statusCode === 404) {
          return jsonResponse(404, {
            status: "error",
            message: "This event is no longer available"
          });
        }

        throw error;
      }

      // Check whether the retention period has expired.
      const deleteAfter =
        typeof event.deleteAfter === "string"
          ? Date.parse(event.deleteAfter)
          : null;

      if (
        deleteAfter !== null &&
        Number.isFinite(deleteAfter) &&
        Date.now() >= deleteAfter
      ) {
        return jsonResponse(410, {
          status: "expired",
          message: "This event has expired"
        });
      }

      // Check whether the event has ended.
      const eventEnd =
        typeof event.eventEndsAt === "string"
          ? Date.parse(event.eventEndsAt)
          : null;

      const eventHasEnded =
        event.status !== "active" ||
        (
          eventEnd !== null &&
          (
            !Number.isFinite(eventEnd) ||
            Date.now() >= eventEnd
          )
        );

      // Guest page needs event metadata only, not the guest list.
      if (request.query.get("view") === "guest") {
        return jsonResponse(200, {
          event: event.name,
          eventHasEnded,
          eventEndsAt: event.eventEndsAt || null,
          deleteAfter: event.deleteAfter || null
        });
      }

      // Retrieve all guest arrivals.
      const checkins = checkinsTable.listEntities({
        queryOptions: {
          filter: `PartitionKey eq '${eventId}'`
        }
      });

      const arrivals = [];

      for await (const item of checkins) {
        arrivals.push({
          id: item.rowKey,
          name: item.firstName || "Guest",
          checkedInAt: String(
            item.checkedInAt || ""
          )
        });
      }

      // Sort guests into arrival order.
      arrivals.sort((a, b) => {
        const timeOrder =
          a.checkedInAt.localeCompare(
            b.checkedInAt
          );

        if (timeOrder !== 0) {
          return timeOrder;
        }

        return a.id.localeCompare(b.id);
      });

      // Assign each guest their arrival number.
      const guests = arrivals.map(
        (guest, index) => ({
          id: guest.id,
          name: guest.name,
          number: index + 1,
          checkedInAt: guest.checkedInAt
        })
      );

      const count = guests.length;

      const latestGuest =
        count > 0
          ? guests[count - 1]
          : null;

      // Existing events default to no welcome delay.
      const welcomeDelaySeconds =
        Number.isInteger(
          event.welcomeDelaySeconds
        ) &&
        event.welcomeDelaySeconds >= 0 &&
        event.welcomeDelaySeconds <= 300
          ? event.welcomeDelaySeconds
          : 0;

      // Recheck expiry before returning guest names.
      if (
        deleteAfter !== null &&
        Number.isFinite(deleteAfter) &&
        Date.now() >= deleteAfter
      ) {
        return jsonResponse(410, {
          status: "expired",
          message: "This event has expired"
        });
      }

      return jsonResponse(200, {
        app: "Count Me In!",
        event: event.name,
        status: event.status,
        eventHasEnded,
        count,
        latestGuest,
        guests,
        welcomeDelaySeconds,
        eventEndsAt: event.eventEndsAt || null,
        deleteAfter: event.deleteAfter || null,
        updatedAt: new Date().toISOString()
      });

    } catch (error) {
      context.error(
        "Unable to retrieve event status"
      );

      return jsonResponse(500, {
        status: "error",
        message: "Unable to retrieve check-ins"
      });
    }
  }
});
