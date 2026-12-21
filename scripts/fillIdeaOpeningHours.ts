import "dotenv/config";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

type Slot = { open: string; close: string };

function h(open: string, close: string): Slot {
  return { open, close };
}

/** Mon–Fri / Sat / Sun */
function hours(wd: Slot, sat: Slot, sun: Slot) {
  return { mon: wd, tue: wd, wed: wd, thu: wd, fri: wd, sat, sun };
}

function everyDay(slot: Slot) {
  return hours(slot, slot, slot);
}

const SUN_0815 = h("08:00", "15:00");
const WD_0721 = h("07:00", "21:00");
const WD_0722 = h("07:00", "22:00");
const WD_0822 = h("08:00", "22:00");
const WD_0730_2130 = h("07:30", "21:30");

/** match: lowercased ascii substring(s) that must all appear in address */
const UPDATES: { match: string[]; hours: object; label: string }[] = [
  {
    match: ["matejevacki"],
    hours: everyDay(WD_0822),
    label: "Matejevački Put BB",
  },
  {
    match: ["zorana", "44"],
    hours: hours(WD_0730_2130, WD_0730_2130, SUN_0815),
    label: "Bulevar Zorana Đinđića 44",
  },
  {
    match: ["jovana", "ristica", "29"],
    hours: hours(WD_0822, WD_0822, SUN_0815),
    label: "Jovana Ristića 29",
  },
  {
    match: ["kosovke"],
    hours: hours(WD_0721, WD_0721, SUN_0815),
    label: "Kosovke devojke 2",
  },
  {
    match: ["vojvode", "misica"],
    hours: hours(WD_0721, WD_0721, SUN_0815),
    label: "Vojvode Mišića 6",
  },
  {
    match: ["marina", "drzica"],
    hours: hours(WD_0721, WD_0721, SUN_0815),
    label: "Marina Držića 6",
  },
  {
    match: ["konstantina"],
    hours: hours(WD_0822, WD_0822, SUN_0815),
    label: "Bulevar cara Konstantina 2",
  },
  {
    match: ["bozidarceva"],
    hours: hours(WD_0822, WD_0822, SUN_0815),
    label: "Božidarčeva 31",
  },
  {
    match: ["borska"],
    hours: hours(WD_0721, WD_0721, SUN_0815),
    label: "Borska 2",
  },
  {
    match: ["nemanjica", "3"],
    hours: hours(WD_0722, WD_0722, SUN_0815),
    label: "Bulevar Nemanjića 3",
  },
  {
    match: ["mokranjceva"],
    hours: hours(WD_0822, WD_0822, SUN_0815),
    label: "Mokranjčeva 31",
  },
  {
    match: ["knjazevacka", "141"],
    hours: hours(WD_0721, WD_0721, SUN_0815),
    label: "Knježevačka 141",
  },
  {
    match: ["hajduk", "veljkova"],
    hours: hours(WD_0822, WD_0822, SUN_0815),
    label: "Hajduk Veljkova 18",
  },
  {
    match: ["branka", "miljkovica"],
    hours: hours(WD_0721, WD_0721, SUN_0815),
    label: "Branka Miljkovića 13",
  },
  {
    match: ["blagoja", "parovica"],
    hours: hours(WD_0722, WD_0722, h("08:00", "22:00")),
    label: "Blagoja Parovića 3",
  },
  {
    match: ["kopernika"],
    hours: hours(WD_0822, WD_0822, SUN_0815),
    label: "Nikole Kopernika 65",
  },
  {
    match: ["krsmanovica"],
    hours: hours(WD_0721, WD_0721, SUN_0815),
    label: "Branka Krsmanovića 43",
  },
  {
    match: ["sabacka"],
    hours: hours(WD_0721, WD_0721, SUN_0815),
    label: "Šabačka 2",
  },
  {
    match: ["prvovencanog"],
    hours: hours(WD_0721, WD_0721, SUN_0815),
    label: "Kralja Stevana Prvovenčanog bb",
  },
  {
    match: ["humska"],
    hours: hours(WD_0721, WD_0721, SUN_0815),
    label: "Humska 6",
  },
  {
    match: ["ratka", "jovica"],
    hours: hours(WD_0721, WD_0721, SUN_0815),
    label: "Ratko Jović bb",
  },
  {
    match: ["12.", "februar"],
    hours: hours(WD_0721, WD_0721, SUN_0815),
    label: "Bulevar 12. februar 116",
  },
  {
    match: ["obilicev"],
    hours: hours(WD_0822, WD_0822, SUN_0815),
    label: "Obilićev venac 52",
  },
  {
    match: ["obrenoviceva", "113"],
    hours: hours(WD_0721, WD_0721, SUN_0815),
    label: "Obrenovićeva 113",
  },
  {
    match: ["ljubomira", "nikolica"],
    hours: hours(WD_0721, WD_0721, SUN_0815),
    label: "Ljubomira Nikolića",
  },
  {
    match: ["vozdova"],
    hours: hours(WD_0721, WD_0721, SUN_0815),
    label: "Voždova 21",
  },
  {
    match: ["pavla", "sofrica"],
    hours: hours(WD_0721, WD_0721, SUN_0815),
    label: "Pavla Sofrića bb",
  },
  {
    match: ["tucovica"],
    hours: hours(WD_0721, WD_0721, SUN_0815),
    label: "Dimitrija Tucovića 51",
  },
  {
    match: ["medijana"],
    hours: everyDay(WD_0822),
    label: "Bulevar Medijana 21",
  },
  {
    match: ["obrenoviceva", "2"],
    hours: everyDay(h("00:00", "24:00")),
    label: "Obrenovićeva 2",
  },
  {
    match: ["nemanjica", "11"],
    hours: everyDay(WD_0822),
    label: "Bulevar Nemanjića 11b",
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
      name: { contains: "Idea", mode: "insensitive" },
      city: { contains: "Nis", mode: "insensitive" },
    },
    select: { id: true, name: true, address: true },
  });

  const used = new Set<number>();
  let ok = 0;
  let miss = 0;

  // Longer/more specific matches first to avoid "nemanjica 3" catching "11b" wrongly —
  // we require ALL fragments; "3" alone could match "113" or "11b" or "35"...
  // Sort: more match fragments first, then longer joined match.
  const sorted = [...UPDATES].sort(
    (a, b) =>
      b.match.join(" ").length - a.match.join(" ").length ||
      b.match.length - a.match.length,
  );

  for (const u of sorted) {
    const candidates = stores.filter((s) => {
      if (used.has(s.id)) return false;
      const addr = normalize(s.address);
      return u.match.every((m) => addr.includes(normalize(m)));
    });

    // Extra guard: Obrenoviceva 2 must not match 113
    let filtered = candidates;
    if (u.label.includes("Obrenovićeva 2")) {
      filtered = candidates.filter((s) => {
        const addr = normalize(s.address);
        return /\b2\b/.test(addr.replace(/obrenoviceva/, " ")) || /obrenoviceva\s+2\b/.test(addr);
      });
      filtered = candidates.filter((s) => !normalize(s.address).includes("113"));
    }
    // Nemanjica 3 must not match 11b
    if (u.label.includes("Nemanjića 3")) {
      filtered = candidates.filter((s) => {
        const addr = normalize(s.address);
        return !addr.includes("11") && (addr.includes(" 3") || addr.endsWith("3"));
      });
    }

    if (filtered.length !== 1) {
      console.log(
        `MISS "${u.label}" → ${filtered.length} matches: ${filtered
          .map((s) => `#${s.id} ${s.address}`)
          .join(", ") || "(none)"}`,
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
  console.log(`\nUpdated ${ok}/${stores.length}, misses ${miss}`);
  if (leftover.length) {
    console.log("Leftover stores:");
    for (const s of leftover) console.log(`  #${s.id} ${s.address}`);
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
