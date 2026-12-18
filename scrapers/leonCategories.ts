/**
 * Leon has no category tree in the cenovnik API — only product names.
 * Map name keywords → Product.category (same English labels as other scrapers).
 *
 * Order matters: first matching group wins. Tobacco/non-grocery → null (skip or
 * keep out of grocery shelves). Matching ignores case/diacritics.
 */
import { normalizeName } from "../productService";
import { SCRAPED_CATEGORY_TO_STANDARDIZED_MAIN } from "../matchingUtils";

/** StandardizedProduct.mainCategory → Product.category */
const MAIN_TO_SCRAPED: Record<string, string> = {};
for (const [scraped, mains] of Object.entries(SCRAPED_CATEGORY_TO_STANDARDIZED_MAIN)) {
  for (const main of mains) {
    const key = main.trim();
    if (!MAIN_TO_SCRAPED[key]) MAIN_TO_SCRAPED[key] = scraped;
  }
}

export function productCategoryFromMainCategory(
  mainCategory: string | null | undefined,
): string | null {
  if (!mainCategory) return null;
  return MAIN_TO_SCRAPED[mainCategory.trim()] ?? null;
}

type Rule = { category: string; keywords: string[] };

const RULES: Rule[] = [
  {
    category: "Alcohol",
    keywords: [
      "pivo", "vino", "rakija", "viski", "whisky", "vodka", "dzin", "gin", "tekila",
      "pelinkovac", "liker", "vinjak", "konjak", "sampanjac", "penusav", "radler",
      "cerv", "beer",
    ],
  },
  {
    category: "Baby Care",
    keywords: [
      "pelen", "beb", "bebe", "baby", "nutrino", "hipp", "kasica", "hrana za bebe",
      "vlazne maramice deci", "deciji", "decji",
    ],
  },
  {
    category: "Pet Care",
    keywords: ["pasja", "macja", "hrana za pse", "hrana za macke", "whiskas", "pedigree", "felix"],
  },
  {
    category: "Home Care",
    keywords: [
      "deterdzent", "omeksivac", "wc ", "sredstvo za", "sred.za", "ciscenje", "ciscenj",
      "kese za smec", "sundjer", "sunđer", "toalet papir", "ubrus", "maramic", "osvezivac",
      "varikina", "sarma", "ajax", "fairy", "domestos", "cif ", "vanish", "briljant",
      "kese za pak",
    ],
  },
  {
    category: "Personal Care",
    keywords: [
      "sampon", "sapun", "pasta za zube", "cetkic", "dezodorans", "regenerator", "krema",
      "losion", "brijac", "gel za", "kupka", "tusiranje", "higijen", "ulje za bebu",
      "puder", "lak za", "boja za kosu",
    ],
  },
  {
    category: "Sweets and Snacks",
    keywords: [
      "cokolad", "coko", "keks", "bombon", "chips", "cips", "smoki", "flips", "vafl",
      "kroasan", "bananic", "plazma", "noblice", "grickalic", "kikiriki", "kokice",
      "medenjak", "bombonjer", "zvake", "lizalic", "alva", "ratluk", "krem banan",
      "cake", "muffin", "mafini", "biskvit", "perec", "stapici",
    ],
  },
  {
    category: "Drinks",
    keywords: [
      "sok ", "sok.", "voda ", "voda.", "kafa", "espresso", "energet", "caj ", "cajevi",
      "napitak", "nap.", "gaziran", "negazir", "sirup", "ledeni", "knjaz", "rosa ",
      "tube ", "multivit", "kakao nap", "jogurt nap",
    ],
  },
  {
    category: "Milk and egg products",
    keywords: [
      "mleko", "jogurt", "pavlaka", "kajmak", "sir ", "sirevi", "kackavalj", "maslac",
      "margarin", "jaja", "kefir", "kiselo mleko", "feta", "mozarela", "gorgonzola",
      "kravica", "imlek", "meggle", "president", "zdenka",
    ],
  },
  {
    category: "Meat & Fish",
    keywords: [
      "salama", "virsl", "kobasic", "sunka", "slanina", "pashtet", "pasteta", "tunjevin",
      "sardina", "pileci", "pilece", "goved", "svinj", "kulen", "cajna", "parizer",
      "suvo meso", "prsuta", "cvarci", "file ", "rostilj", "meso",
    ],
  },
  {
    category: "Frozen products",
    keywords: [
      "smrznut", "zamrznut", "sladoled", "pizza", "lisnato", "testo", "pomfrit",
      "smrz.", "impulsni",
    ],
  },
  {
    category: "Bakery",
    keywords: [
      "hleb", "kifle", "zemick", "torta", "kolac", "pecivo", "dvopek", "tost ",
      "somun", "burek", "pite ", "kore za",
    ],
  },
  {
    category: "Fruits & Vegetables",
    keywords: [
      "voce", "povrce", "paradajz", "krastav", "jabuk", "banan", "limun", "krompir",
      "kupus", "paprika", "luk ", "sampinjon", "salata", "ananas", "kompot", "ajvar",
      "masline", "suvo voce",
    ],
  },
  {
    category: "Healthy Food",
    keywords: [
      "integral", "protein", "galete", "musli", "pahuljic", "corn flakes", "fitnes",
      "biljni nap", "ovsen", "chia", "superfood",
    ],
  },
  {
    category: "Groceries",
    keywords: [
      "ulje", "brasno", "pirinac", "testenina", "spaget", "makaron", "secer", "so ",
      "so.", "kvasac", "kecap", "majonez", "senf", "sirce", "vegeta", "zacin", "pasta ",
      "pasulj", "socivo", "palenta", "griz", "puding", "med ", "konzerv", "gulaš",
      "gulas", "gotova", "supa", "bujon", "prezle", "gustin", "soda bikarbona",
    ],
  },
];

/** Tobacco / non-grocery — still scraped but tagged Home Care-adjacent skip list; use Groceries fallback no — return null to skip promote-to-shelf categories later. */
const SKIP_KEYWORDS = [
  "cig.",
  "cigaret",
  "duvan",
  "tobacco",
  "marlboro",
  "pall mall",
  "dunhill",
  "camel",
];

function norm(s: string): string {
  return normalizeName(s);
}

export function leonCategoryFor(name: string): string | null {
  const n = ` ${norm(name)} `;
  for (const kw of SKIP_KEYWORDS) {
    if (n.includes(norm(kw))) return null;
  }
  for (const rule of RULES) {
    for (const kw of rule.keywords) {
      if (n.includes(norm(kw))) return rule.category;
    }
  }
  return "Groceries";
}
