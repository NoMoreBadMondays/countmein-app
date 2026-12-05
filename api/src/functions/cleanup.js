import { app } from "@azure/functions";
import { TableClient } from "@azure/data-tables";
import { timingSafeEqual } from "node:crypto";

function validToken(provided, expected) {
  if (!provided || !expected) return false;

  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");

  return a.length === b.length &&
    timingSafeEqual(a, b);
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

async function deleteIfExists(table, partitionKey, rowKey) {
  try {
    await table.deleteEntity(partitionKey, rowKey);
    return true;
  } catch (error) {
    if (error.statusCode === 404) return false;
    throw error;
  }
}

app.http("cleanup", {
  methods: ["POST"],
  authLevel: "anonymous",
  route: "cleanup",

  handler: async (request, context) => {
    try {
      const expectedToken =
        process.env.COUNTMEIN_CLEANUP_TOKEN;

      const providedToken =
        request.headers.get("x-cleanup-token");

      if (!expectedToken) {
        context.error("COUNTMEIN_CLEANUP_TOKEN is missing in Azure production settings");
        return jsonResponse(503, {
          error: "Cleanup is not configured"
        });
      }

      if (!validToken(providedToken, expectedToken)) {
        return jsonResponse(401, {
          error: "Unauthorized"
        });
      }

      const connectionString =
        process.env.COUNTMEIN_STORAGE_CONNECTION;

      if (!connectionString) {
        throw new Error("Storage connection is missing");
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

      const now = Date.now();

      let deletedEvents = 0;
      let deletedCheckins = 0;
      let failedEvents = 0;

      const events = eventsTable.listEntities({
        queryOptions: {
          filter: "PartitionKey eq 'event'"
        }
      });

      for await (const event of events) {

        // Protect existing events without expiry dates.
        if (
          typeof event.deleteAfter !== "string" ||
          typeof event.eventEndsAt !== "string"
        ) {
          continue;
        }

        const deleteAfter =
          Date.parse(event.deleteAfter);

        const eventEndsAt =
          Date.parse(event.eventEndsAt);

        // Never delete early or use invalid dates.
        if (
          !Number.isFinite(deleteAfter) ||
          !Number.isFinite(eventEndsAt) ||
          deleteAfter < eventEndsAt + 86400000 ||
          now < deleteAfter
        ) {
          continue;
        }

        const eventId = event.rowKey;

        if (
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(eventId)
        ) {
          continue;
        }

        try {

          // Close the event before removing guest records.
          await eventsTable.updateEntity({
            partitionKey: "event",
            rowKey: eventId,
            status: "closed"
          }, "Merge");

          const checkins = checkinsTable.listEntities({
            queryOptions: {
              filter: `PartitionKey eq '${eventId}'`
            }
          });

          // Delete every guest belonging to this event.
          for await (const guest of checkins) {
            const deleted = await deleteIfExists(
              checkinsTable,
              eventId,
              guest.rowKey
            );

            if (deleted) deletedCheckins++;
          }

          // Confirm no guest records remain.
          let remaining = false;

          for await (const guest of checkinsTable.listEntities({
            queryOptions: {
              filter: `PartitionKey eq '${eventId}'`
            }
          })) {
            remaining = true;
            break;
          }

          if (remaining) {
            throw new Error("Guest records remain");
          }

          // Delete the event only after its guests.
          const deleted = await deleteIfExists(
            eventsTable,
            "event",
            eventId
          );

          if (deleted) deletedEvents++;

        } catch (error) {
          failedEvents++;
          context.error("An expired event cleanup failed");
        }
      }

      context.log(
        `Cleanup complete: ${deletedEvents} events, ` +
        `${deletedCheckins} check-ins, ` +
        `${failedEvents} failures`
      );

      return jsonResponse(
        failedEvents > 0 ? 500 : 200,
        {
          success: failedEvents === 0,
          deletedEvents,
          deletedCheckins,
          failedEvents,
          completedAt: new Date().toISOString()
        }
      );

    } catch (error) {
      context.error("Automatic cleanup failed");

      return jsonResponse(500, {
        error: "Unable to complete cleanup"
      });
    }
  }
});
