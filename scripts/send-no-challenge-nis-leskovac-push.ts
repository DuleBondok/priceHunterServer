/**
 * Push to Niš + Leskovac users who have completed 0 challenges
 * (or have no UserChallenge completed rows).
 *
 *   npx tsx scripts/send-no-challenge-nis-leskovac-push.ts --dry-run
 *   npx tsx scripts/send-no-challenge-nis-leskovac-push.ts
 */
import "dotenv/config";
import prisma from "../prismaClient";

const TITLE = "Prvi bodovi čekaju da ih preuzmeš! 🎁";
const BODY =
  "Pogledaj nove popuste i izazove ove nedelje i započni sa osvajanjem bodova! ✨🛒";
const PUSH_TYPE = "monday_nis_leskovac_no_challenges";
const ACTION = { action: "OPEN_REWARDS" };

type AudienceRow = {
  deviceId: number;
  userId: string | null;
  userEmail: string | null;
  expoPushToken: string;
  city: string | null;
};

type ExpoTicket = {
  status: "ok" | "error";
  id?: string;
  message?: string;
  details?: { error?: string };
};

async function loadAudience(): Promise<AudienceRow[]> {
  // Devices in Niš/Leskovac whose user has NOT completed any challenge.
  // Includes devices with userId/email not yet linked to UserPointsAccount.
  return prisma.$queryRaw<AudienceRow[]>`
    SELECT DISTINCT ON (d."expoPushToken")
      d.id AS "deviceId",
      d."userId",
      d."userEmail",
      d."expoPushToken",
      d.city
    FROM "PushDevice" d
    WHERE d.city ILIKE ANY (ARRAY['Niš', 'Leskovac'])
      AND d."expoPushToken" LIKE 'ExponentPushToken[%'
      AND NOT EXISTS (
        SELECT 1
        FROM "UserPointsAccount" a
        JOIN "UserChallenge" uc ON uc."accountId" = a.id
        WHERE uc."completedAt" IS NOT NULL
          AND (
            (a."userId" IS NOT NULL AND a."userId" = d."userId")
            OR (
              a."userEmail" IS NOT NULL
              AND d."userEmail" IS NOT NULL
              AND lower(a."userEmail") = lower(d."userEmail")
            )
          )
      )
    ORDER BY d."expoPushToken", d."updatedAt" DESC
  `;
}

async function sendExpoBatch(
  messages: {
    to: string;
    title: string;
    body: string;
    data: Record<string, string>;
    sound: string;
  }[],
): Promise<ExpoTicket[]> {
  const res = await fetch("https://exp.host/--/api/v2/push/send", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Accept-Encoding": "gzip, deflate",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(messages),
  });
  const json = (await res.json()) as { data?: ExpoTicket[] };
  if (!res.ok) {
    throw new Error(`Expo HTTP ${res.status}: ${JSON.stringify(json)}`);
  }
  return json.data ?? [];
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const audience = await loadAudience();
  const byCity = new Map<string, number>();
  for (const a of audience) {
    const c = a.city ?? "?";
    byCity.set(c, (byCity.get(c) ?? 0) + 1);
  }
  console.log(`Audience: ${audience.length}`);
  console.log("By city:", Object.fromEntries(byCity));
  for (const a of audience.slice(0, 20)) {
    console.log(`  - [${a.city}] ${a.userEmail ?? a.userId}`);
  }
  if (audience.length > 20) console.log(`  … +${audience.length - 20} more`);

  if (dryRun || audience.length === 0) {
    console.log(dryRun ? "Dry-run — not sent." : "No recipients.");
    return;
  }

  let sent = 0;
  let failed = 0;
  const now = new Date();
  const day = now.toISOString().slice(0, 10);

  for (let i = 0; i < audience.length; i += 100) {
    const chunk = audience.slice(i, i + 100);
    const tickets = await sendExpoBatch(
      chunk.map((a) => ({
        to: a.expoPushToken,
        title: TITLE,
        body: BODY,
        sound: "default",
        data: ACTION,
      })),
    );

    for (let j = 0; j < chunk.length; j++) {
      const row = chunk[j];
      const ticket = tickets[j];
      const ok = ticket?.status === "ok";
      if (ok) sent++;
      else failed++;

      const dedupe = `${PUSH_TYPE}:${row.userId ?? row.userEmail ?? "anon"}:device:${row.deviceId}:${day}`;
      const dispatch = await prisma.$queryRaw<{ id: number }[]>`
        INSERT INTO "PushDispatch"
          ("userId", type, "dedupeKey", "sentAt", payload, status, attempts, "lastError", title, body, data, "updatedAt")
        VALUES (
          ${row.userId},
          ${PUSH_TYPE},
          ${dedupe},
          ${now},
          ${JSON.stringify({ title: TITLE, body: BODY, data: ACTION })}::jsonb,
          ${ok ? "SENT" : "FAILED"},
          1,
          ${ok ? null : ticket?.message ?? ticket?.details?.error ?? "unknown"},
          ${TITLE},
          ${BODY},
          ${JSON.stringify(ACTION)}::jsonb,
          ${now}
        )
        ON CONFLICT ("userId", type, "dedupeKey") DO UPDATE
          SET status = EXCLUDED.status, "updatedAt" = EXCLUDED."updatedAt"
        RETURNING id
      `;

      await prisma.$executeRaw`
        INSERT INTO "PushTicket"
          ("userId", "pushDeviceId", "dispatchId", "pushType", "tokenSuffix",
           "expoTicketId", "ticketStatus", "ticketErrorCode", "ticketMessage", "createdAt")
        VALUES (
          ${row.userId},
          ${row.deviceId},
          ${dispatch[0].id},
          ${PUSH_TYPE},
          ${row.expoPushToken.slice(-6)},
          ${ticket?.id ?? null},
          ${ticket?.status ?? "error"},
          ${ticket?.details?.error ?? null},
          ${ticket?.message ?? null},
          ${now}
        )
      `;

      if (!ok || j < 5 || j === chunk.length - 1) {
        console.log(
          `${ok ? "✓" : "✗"} [${row.city}] ${row.userEmail ?? row.userId} — ${ticket?.status}`,
        );
      }
    }
    console.log(`Batch ${i + chunk.length}/${audience.length}`);
  }

  console.log(`\nDone. sent=${sent} failed=${failed}`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
