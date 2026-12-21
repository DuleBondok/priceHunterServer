import "dotenv/config";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

type Slot = { open: string; close: string };

function slot(open: string, close: string): Slot {
  return { open, close };
}

/** Pon–Sub / Ned */
function hours(monSat: Slot, sun: Slot) {
  return {
    mon: monSat,
    tue: monSat,
    wed: monSat,
    thu: monSat,
    fri: monSat,
    sat: monSat,
    sun,
  };
}

const LATE = hours(slot("06:00", "00:00"), slot("06:00", "00:00"));
const STD = hours(slot("07:30", "21:00"), slot("08:00", "15:00"));
const NEMANJICA = hours(slot("07:30", "22:00"), slot("08:00", "22:00"));

const UPDATES: { match: string[]; hours: object; label: string }[] = [
  { match: ["zorana", "11"], hours: LATE, label: "Bulevar Zorana Đinđića 11" },
  { match: ["nemanjica", "10"], hours: NEMANJICA, label: "Bulevar Nemanjića 10" },
  { match: ["trg republike"], hours: STD, label: "Trg Republike 12" },
  { match: ["kneginje", "ljubice"], hours: STD, label: "Kneginje Ljubice 13" },
  { match: ["obilicev", "venac", "3"], hours: STD, label: "Obilićev venac 3" },
  { match: ["branka", "radicevica"], hours: STD, label: "Branka Radičevića 26A" },
  { match: ["romanijska"], hours: STD, label: "Romanijska 13" },
  { match: ["knjazevacka", "101"], hours: STD, label: "Knjaževačka 101" },
  { match: ["milana", "blagojevica"], hours: STD, label: "Milana Blagojevića 57" },
  { match: ["vizantijski"], hours: STD, label: "Vizantijski bulevar 76" },
  { match: ["hadzi", "prodanova"], hours: STD, label: "Hadži Prodanova 18A" },
  {
    match: ["12.", "februar", "80"],
    hours: LATE,
    label: "Mega Maxi — Bulevar 12. februara 80",
  },
  {
    match: ["februara", "80"],
    hours: LATE,
    label: "Bulevar 12. Februara 80",
  },
];

function normalize(s: string) {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "dj")
    .replace(/š/g, "s")
    .replace(/č/g, "c")
    .replace(/ć/g, "c")
    .replace(/ž/g, "z");
}

async function main() {
  const stores = await prisma.store.findMany({
    where: {
      name: { contains: "Maxi", mode: "insensitive" },
      city: { contains: "Nis", mode: "insensitive" },
    },
    select: { id: true, name: true, address: true },
  });

  const used = new Set<number>();
  let ok = 0;
  let miss = 0;

  const sorted = [...UPDATES].sort(
    (a, b) => b.match.join(" ").length - a.match.join(" ").length,
  );

  for (const u of sorted) {
    const filtered = stores.filter((s) => {
      if (used.has(s.id)) return false;
      const addr = normalize(s.address);
      return u.match.every((m) => addr.includes(normalize(m)));
    });

    if (filtered.length !== 1) {
      console.log(
        `MISS "${u.label}" → ${filtered.length} matches: ${
          filtered.map((s) => `#${s.id} ${s.address}`).join(", ") || "(none)"
        }`,
      );
      miss++;
      continue;
    }

    const store = filtered[0];
    await prisma.store.update({
      where: { id: store.id },
      data: { openingHours: u.hours },
    });
    used.add(store.id);
    ok++;
    console.log(`OK #${store.id} ${store.address} ← ${u.label}`);
  }

  const leftover = stores.filter((s) => !used.has(s.id));
  console.log(`\nUpdated ${ok}, misses ${miss}`);
  if (leftover.length) {
    console.log("Leftover Maxi (no hours from list):");
    for (const s of leftover) console.log(`  #${s.id} ${s.name} | ${s.address}`);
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
