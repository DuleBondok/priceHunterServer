/**
 * Leon diskont physical objects (`objects` on leon.co.rs/api/cenovnik.php)
 * mapped to Store rows (name = "Leon").
 *
 * Join path (same as Zlatan Trag):
 *   Store.name + Store.storeCode
 *     → StoreLocationPrice.store + StoreLocationPrice.storeCode
 *     → Product.store + Product.normalizedName
 *
 * Start with Niš only; other cities can be added later from the same API.
 */
export const LEON_STORE_NAME = "Leon";

export type LeonLocation = {
  /** Cenovnik object number (API `objects=`). Stored as Store.storeCode without leading zeros. */
  code: number;
  label: string;
  /** DB city (match existing Store.city style, e.g. "Nis"). */
  city: string;
  address: string;
  latitude: number;
  longitude: number;
  /** Include in scrape. Default true. */
  scrape?: boolean;
};

/** Niš + nearby Niš neighborhoods listed as Niš on leon.co.rs. */
export const LEON_NIS_LOCATIONS: LeonLocation[] = [
  {
    code: 12,
    label: "Leon diskont 12",
    city: "Nis",
    address: "Čarnojevića 10b",
    latitude: 43.3116393,
    longitude: 21.8880199,
  },
  {
    code: 19,
    label: "Leon diskont 19",
    city: "Nis",
    address: "29. novembra 4a, Brzi Brod",
    latitude: 43.3080389,
    longitude: 21.9656862,
  },
  {
    code: 20,
    label: "Leon diskont 20",
    city: "Nis",
    address: "Topličkog partizanskog odreda 22a, Novo selo",
    latitude: 43.3171951,
    longitude: 21.824586,
  },
  {
    code: 22,
    label: "Leon diskont 22",
    city: "Nis",
    address: "Vizantijski Bulevar bb",
    latitude: 43.32347,
    longitude: 21.92772,
  },
  {
    code: 27,
    label: "Leon diskont 27",
    city: "Nis",
    address: "Dimitrija Tucovića 63",
    latitude: 43.31498,
    longitude: 21.86622,
  },
  {
    code: 31,
    label: "Leon diskont 31",
    city: "Nis",
    address: "Bulevar Cara Konstantina 130",
    latitude: 43.3020741,
    longitude: 21.9828359,
  },
  {
    code: 32,
    label: "Leon diskont 32",
    city: "Nis",
    address: "Dragiše Cvetković 93",
    latitude: 43.3186944,
    longitude: 21.9187898,
  },
  {
    code: 38,
    label: "Leon diskont 38",
    city: "Nis",
    address: "Njegoševa 21",
    latitude: 43.3101246,
    longitude: 21.8931664,
  },
];

/** All locations we know about (currently Niš only). */
export const LEON_LOCATIONS: LeonLocation[] = [...LEON_NIS_LOCATIONS];

export const LEON_SCRAPE_CODES = LEON_LOCATIONS.filter((l) => l.scrape !== false).map(
  (l) => l.code,
);
