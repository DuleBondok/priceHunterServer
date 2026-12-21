/**
 * One-shot: push to users who completed ≥1 challenge AND PushDevice.city = Niš.
 *
 *   npx tsx scripts/send-nis-challenge-push.ts --dry-run
 *   npx tsx scripts/send-nis-challenge-push.ts
 */
import "dotenv/config";
import prisma from "../prismaClient";

const TITLE = "Novi izazovi i novi popusti u Nišu! 🛒";
const BODY =
  "Stigla je nova radna nedelja, a sa njom i novi izazovi i popusti. Proveri cene u Nišu! ✨";
const PUSH_TYPE = "monday_nis_challenges_completed";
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
  return prisma.$queryRaw<AudienceRow[]>`
    SELECT DISTINCT ON (d."expoPushToken")
      d.id AS "deviceId",
      d."userId",
      d."userEmail",
      d."expoPushToken",
      d.city
    FROM "PushDevice" d
    WHERE d.city ILIKE 'Niš'
      AND d."expoPushToken" LIKE 'ExponentPushToken[%'
      AND (
        d."userId" IN (
          SELECT a."userId" FROM "UserPointsAccount" a
          JOIN "UserChallenge" uc ON uc."accountId" = a.id
          WHERE uc."completedAt" IS NOT NULL AND a."userId" IS NOT NULL
        )
        OR lower(d."userEmail") IN (
          SELECT lower(a."userEmail") FROM "UserPointsAccount" a
          JOIN "UserChallenge" uc ON uc."accountId" = a.id
          WHERE uc."completedAt" IS NOT NULL AND a."userEmail" IS NOT NULL
        )
      )
    ORDER BY d."expoPushToken", d."updatedAt" DESC
  `;
}

async function sendExpoBatch(
  messages: { to: string; title: string; body: string; data: Record<string, string> }[],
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
  const json = (await res.json()) as { data?: ExpoTicket[]; errors?: unknown };
  if (!res.ok) {
    throw new Error(`Expo HTTP ${res.status}: ${JSON.stringify(json)}`);
  }
  return json.data ?? [];
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const audience = await loadAudience();
  console.log(`Audience: ${audience.length}`);
  for (const a of audience) {
    console.log(`  - ${a.userEmail ?? a.userId} (${a.city})`);
  }

  if (dryRun || audience.length === 0) {
    console.log(dryRun ? "Dry-run — not sent." : "No recipients.");
    return;
  }

  let sent = 0;
  let failed = 0;

  for (let i = 0; i < audience.length; i += 100) {
    const chunk = audience.slice(i, i + 100);
    const messages = chunk.map((a) => ({
      to: a.expoPushToken,
      title: TITLE,
      body: BODY,
      sound: "default" as const,
      data: ACTION,
    }));

    const tickets = await sendExpoBatch(messages);
    const now = new Date();

    for (let j = 0; j < chunk.length; j++) {
      const row = chunk[j];
      const ticket = tickets[j];
      const ok = ticket?.status === "ok";
      if (ok) sent++;
      else failed++;

      const dispatch = await prisma.$queryRaw<{ id: number }[]>`
        INSERT INTO "PushDispatch"
          ("userId", type, "dedupeKey", "sentAt", payload, status, attempts, "lastError", title, body, data, "updatedAt")
        VALUES (
          ${row.userId},
          ${PUSH_TYPE},
          ${`${PUSH_TYPE}:${row.userId ?? row.userEmail}:device:${row.deviceId}:${now.toISOString().slice(0, 10)}`},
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
        RETURNING id
      `;

      const dispatchId = dispatch[0]?.id;
      const tokenSuffix = row.expoPushToken.slice(-6);
      await prisma.$executeRaw`
        INSERT INTO "PushTicket"
          ("userId", "pushDeviceId", "dispatchId", "pushType", "tokenSuffix",
           "expoTicketId", "ticketStatus", "ticketErrorCode", "ticketMessage", "createdAt")
        VALUES (
          ${row.userId},
          ${row.deviceId},
          ${dispatchId},
          ${PUSH_TYPE},
          ${tokenSuffix},
          ${ticket?.id ?? null},
          ${ticket?.status ?? "error"},
          ${ticket?.details?.error ?? null},
          ${ticket?.message ?? null},
          ${now}
        )
      `;

      console.log(
        `${ok ? "✓" : "✗"} ${row.userEmail ?? row.userId} — ${ticket?.status}${
          ticket?.message ? `: ${ticket.message}` : ""
        }`,
      );
    }
  }

  console.log(`\nDone. sent=${sent} failed=${failed}`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
