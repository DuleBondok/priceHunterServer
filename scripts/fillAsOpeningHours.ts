import "dotenv/config";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

const WEEKDAY_0700_2200 = {
  open: "07:00",
  close: "22:00",
} as const;

const SUNDAY_0700_1500 = {
  open: "07:00",
  close: "15:00",
} as const;

const EVERY_DAY_0630_2200 = {
  open: "06:30",
  close: "22:00",
} as const;

function hoursMonSatSun(sun: { open: string; close: string }) {
  return {
    mon: WEEKDAY_0700_2200,
    tue: WEEKDAY_0700_2200,
    wed: WEEKDAY_0700_2200,
    thu: WEEKDAY_0700_2200,
    fri: WEEKDAY_0700_2200,
    sat: WEEKDAY_0700_2200,
    sun,
  };
}

const STANDARD = hoursMonSatSun(SUNDAY_0700_1500);
const DUSNIK = {
  mon: EVERY_DAY_0630_2200,
  tue: EVERY_DAY_0630_2200,
  wed: EVERY_DAY_0630_2200,
  thu: EVERY_DAY_0630_2200,
  fri: EVERY_DAY_0630_2200,
  sat: EVERY_DAY_0630_2200,
  sun: EVERY_DAY_0630_2200,
};
/** Mon–Fri 07–22, Sat 07–15, Sun closed */
const PETRA = {
  mon: WEEKDAY_0700_2200,
  tue: WEEKDAY_0700_2200,
  wed: WEEKDAY_0700_2200,
  thu: WEEKDAY_0700_2200,
  fri: WEEKDAY_0700_2200,
  sat: SUNDAY_0700_1500,
  sun: null,
};

/** Match fragment in address (case-insensitive) → hours */
const UPDATES: { match: string; hours: object; label: string }[] = [
  { match: "Prvomajska", hours: STANDARD, label: "Prvomajska 1" },
  { match: "Hilandarska", hours: STANDARD, label: "Hilandarska 27" },
  { match: "Somborska", hours: STANDARD, label: "Somborska 47A" },
  { match: "Čarnojevića", hours: STANDARD, label: "Čarnojevića 10" },
  { match: "Carnojevica", hours: STANDARD, label: "Carnojevica (ascii)" },
  { match: "Knjaževačka", hours: STANDARD, label: "Knjaževačka 142A" },
  { match: "Knjazevacka", hours: STANDARD, label: "Knjazevacka (ascii)" },
  { match: "Dušanova", hours: STANDARD, label: "Dušanova 69" },
  { match: "Dusanova", hours: STANDARD, label: "Dusanova (ascii)" },
  { match: "Boška Buhe", hours: STANDARD, label: "Boška Buhe 5" },
  { match: "Boska Buhe", hours: STANDARD, label: "Boska Buhe (ascii)" },
  { match: "Boske Buhe", hours: STANDARD, label: "Boske Buhe (db)" },
  {
    match: "Kralja Aleksandra",
    hours: STANDARD,
    label: "Trg Kralja Aleksandra",
  },
  { match: "Sime Dinića", hours: STANDARD, label: "Sime Dinića 3" },
  { match: "Sime Dinica", hours: STANDARD, label: "Sime Dinica (ascii)" },
  { match: "Prvokutinska", hours: STANDARD, label: "Prvokutinska 66" },
  { match: "Dušnik", hours: DUSNIK, label: "Donji Dušnik" },
  { match: "Dusnik", hours: DUSNIK, label: "Donji Dusnik (ascii)" },
  { match: "7. Juli", hours: DUSNIK, label: "7. Juli" },
  { match: "Petra Aranđelovića", hours: PETRA, label: "Petra Aranđelovića 2" },
  { match: "Petra Arandjelovica", hours: PETRA, label: "Petra Arandjelovica (ascii)" },
  { match: "Gornji Matejevac", hours: STANDARD, label: "Gornji Matejevac" },
  { match: "Matejevac", hours: STANDARD, label: "Matejevac" },
];

async function main() {
  const stores = await prisma.store.findMany({
    select: { id: true, name: true, address: true, city: true, openingHours: true },
  });

  console.log("All stores:");
  for (const s of stores) {
    console.log(`  #${s.id} ${s.name} | ${s.address} | ${s.city}`);
  }

  const asStores = stores.filter(
    (s) =>
      /\bAS\b/i.test(s.name) ||
      /as trgovina/i.test(s.name) ||
      /as supermarket/i.test(s.name),
  );

  console.log(`\nAS-like stores: ${asStores.length}`);

  const updatedIds = new Set<number>();
  const results: string[] = [];

  for (const rule of UPDATES) {
    const matches = asStores.filter((s) => {
      const hay = `${s.address} ${s.name} ${s.city}`;
      return hay.toLowerCase().includes(rule.match.toLowerCase());
    });

    for (const s of matches) {
      if (updatedIds.has(s.id)) continue;
      await prisma.store.update({
        where: { id: s.id },
        data: { openingHours: rule.hours },
      });
      updatedIds.add(s.id);
      results.push(`OK #${s.id} ${s.name} @ ${s.address} ← ${rule.label}`);
    }
  }

  console.log("\nUpdated:");
  for (const line of results) console.log(" ", line);

  const stillMissing = asStores.filter((s) => !updatedIds.has(s.id));
  if (stillMissing.length) {
    console.log("\nAS stores NOT matched:");
    for (const s of stillMissing) {
      console.log(`  #${s.id} ${s.name} | ${s.address}`);
    }
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
