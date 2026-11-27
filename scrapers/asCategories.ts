/**
 * AS Trgovina leaf subcategories (astrgovina.rs) → Pricely English categories.
 *
 * Only entries in AS_COMPLETE_CATEGORIES are scraped (via /api/category-products/{id}).
 * - Remove a row to stop scraping that subcategory.
 * - Change `category` to remap into a different Pricely category.
 * - Add a row with the leaf `id` + `label` from the AS category tree to include it.
 */
export type AsCategoryEntry = {
  id: number;
  label: string;
  category: string;
};

export const AS_COMPLETE_CATEGORIES: AsCategoryEntry[] = [
  // Slatko i slano
  { id: 1167, label: "Slano", category: "Sweets and Snacks" },
  { id: 1163, label: "Strudle i kroasani", category: "Sweets and Snacks" },
  { id: 1166, label: "Bombonjere i praline", category: "Sweets and Snacks" },
  { id: 1165, label: "Cokoladni proizvodi i barovi", category: "Sweets and Snacks" },
  { id: 1164, label: "Cokolada", category: "Sweets and Snacks" },
  { id: 1168, label: "Kikiriki i semenke", category: "Sweets and Snacks" },
  { id: 1162, label: "Keks i biskviti", category: "Sweets and Snacks" },
  { id: 1161, label: "Bombone", category: "Sweets and Snacks" },
  { id: 1160, label: "Zvake i lizalice", category: "Sweets and Snacks" },
  { id: 1267, label: "Torte i kolaci", category: "Bakery" },
  { id: 1268, label: "Kremovi", category: "Sweets and Snacks" },

  // Pica i napici
  { id: 1177, label: "Vino", category: "Alcohol" },
  { id: 1176, label: "Pivo", category: "Alcohol" },
  { id: 1175, label: "Zestoka pica", category: "Alcohol" },
  { id: 1182, label: "Energetski napici", category: "Drinks" },
  { id: 1181, label: "Gazirani sokovi", category: "Drinks" },
  { id: 1180, label: "Negazirani sokovi", category: "Drinks" },
  { id: 1178, label: "Vode", category: "Drinks" },
  { id: 1183, label: "Kafa", category: "Drinks" },
  { id: 1254, label: "Ledeni cajevi", category: "Drinks" },
  { id: 1184, label: "Topli napici,instant napici,caj", category: "Drinks" },
  { id: 1179, label: "Sirupi", category: "Drinks" },

  // Bebi i deciji program
  { id: 1173, label: "Pelene i vlazne maramice", category: "Baby Care" },
  { id: 1172, label: "Bebi i decija kozmetika", category: "Baby Care" },
  { id: 1171, label: "Hrana za bebu i decu", category: "Baby Care" },

  // Zimnica
  { id: 1215, label: "Slatki namazi", category: "Fruits & Vegetables" },
  { id: 1214, label: "Povrce u tegli", category: "Fruits & Vegetables" },
  { id: 1213, label: "Voce u tegli", category: "Fruits & Vegetables" },

  // Sve za kucu
  { id: 1207, label: "Kese,folije,pribor", category: "Home Care" },
  { id: 1256, label: "Pet care", category: "Pet Care" },
  { id: 1261, label: "Sundjeri i krpe", category: "Home Care" },
  // Smrznuto
  { id: 1158, label: "Smrznuta riba", category: "Frozen products" },
  { id: 1157, label: "Smrznuto meso", category: "Frozen products" },
  { id: 1156, label: "Smrznuti sladoledi", category: "Frozen products" },
  { id: 1155, label: "Smrznuto testo i peciva", category: "Frozen products" },
  { id: 1154, label: "Smrznuto voce i povrce", category: "Frozen products" },
  { id: 1469, label: "Smrznute torte i kolaci", category: "Bakery" },

  // Pekara i mesara
  { id: 1119, label: "Pileca ledja i iznutrice", category: "Meat & Fish" },
  { id: 1118, label: "Sveze meso", category: "Meat & Fish" },
  { id: 1356, label: "Piletina", category: "Meat & Fish" },
  { id: 1116, label: "Pekarski proizvodi od specijalnih vrsta brasna i", category: "Bakery" },
  { id: 1115, label: "Pekarski proizvodi od belog brasna", category: "Bakery" },

  // Zdrava hrana
  { id: 1150, label: "Kase", category: "Healthy Food" },
  { id: 1151, label: "Zdravi namazi", category: "Healthy Food" },
  { id: 1149, label: "Organski proizvodi", category: "Healthy Food" },
  { id: 1148, label: "Vitaminski napici", category: "Healthy Food" },
  { id: 1147, label: "Rinfuzna roba", category: "Healthy Food" },
  { id: 1257, label: "Ceralije", category: "Healthy Food" },
  { id: 1295, label: "Zdravi napici", category: "Healthy Food" },
  { id: 1462, label: "Dodaci ishrani", category: "Healthy Food" },

  // Namirnice
  { id: 1220, label: "Specijalne vrste brasna", category: "Groceries" },
  { id: 1417, label: "Proizvodi od meda", category: "Groceries" },
  { id: 1145, label: "Priprema kolaca", category: "Groceries" },
  { id: 1143, label: "Zacini i konzervansi", category: "Groceries" },
  { id: 1142, label: "Supe i corbe", category: "Groceries" },
  { id: 1138, label: "Pasulj i Pirinac", category: "Groceries" },
  { id: 1137, label: "Secer i so", category: "Groceries" },
  { id: 1136, label: "Palenta,prezla,griz.", category: "Groceries" },
  { id: 1140, label: "Testenine", category: "Groceries" },
  { id: 1139, label: "Zitarice", category: "Groceries" },
  { id: 1135, label: "Brasno", category: "Groceries" },
  { id: 1134, label: "Sirce,esencija i sirista", category: "Groceries" },
  { id: 1133, label: "Maslinovo ulje", category: "Groceries" },
  { id: 1132, label: "Ulje", category: "Groceries" },
  { id: 1259, label: "Kvasac", category: "Groceries" },
  { id: 1287, label: "Proizvodi od soje", category: "Groceries" },
  { id: 1471, label: "Sveza jaja", category: "Milk and egg products" },

  // Licna higijena
  { id: 1191, label: "Sredstva za suncanje", category: "Personal Care" },
  { id: 1190, label: "Papirna galanterija", category: "Personal Care" },
  { id: 1189, label: "Toalet papir", category: "Personal Care" },
  { id: 1188, label: "Dezodoransi i toaletne vode", category: "Personal Care" },
  { id: 1187, label: "Nega kose", category: "Personal Care" },
  { id: 1186, label: "Sapuni", category: "Personal Care" },
  { id: 1193, label: "Higijenski ulosci", category: "Personal Care" },
  { id: 1258, label: "Prva pomoc", category: "Personal Care" },
  { id: 1262, label: "Higijena zuba", category: "Personal Care" },
  { id: 1264, label: "Nega tela", category: "Personal Care" },
  { id: 1265, label: "Kozmetika", category: "Personal Care" },
  { id: 1293, label: "Brijanje i depilacija", category: "Personal Care" },
  { id: 1192, label: "Poklon paketi i setovi", category: "Personal Care" },

  // Kucna hemija
  { id: 1202, label: "Insekticidi", category: "Home Care" },
  { id: 1197, label: "Ostala sredstva za ves", category: "Home Care" },
  { id: 1201, label: "Odrzavanje kupatila", category: "Home Care" },
  { id: 1200, label: "Ciscenje stakala i namestaja", category: "Home Care" },
  { id: 1199, label: "Ciscenje podova i tepiha", category: "Home Care" },
  { id: 1198, label: "Odrzavanje kuhinje", category: "Home Care" },
  { id: 1204, label: "Osvezivaci", category: "Home Care" },
  { id: 1196, label: "Omeksivaci za ves", category: "Home Care" },
  { id: 1195, label: "Deterdzenti za ves", category: "Home Care" },
  { id: 1203, label: "Ciscenje obuce", category: "Home Care" },
  { id: 1263, label: "Deterdzenti za sudove", category: "Home Care" },

  // Voce,povrce
  { id: 1113, label: "Suvo i kandirano voce", category: "Fruits & Vegetables" },
  { id: 1111, label: "Sveze voce", category: "Fruits & Vegetables" },
  { id: 1112, label: "Sveze povrce", category: "Fruits & Vegetables" },

  // Mlecno
  { id: 1126, label: "Sirevi,sirni namazi i kajmak", category: "Milk and egg products" },
  { id: 1125, label: "Pavlaka", category: "Milk and egg products" },
  { id: 1124, label: "Jogurt i kiselo mleko", category: "Milk and egg products" },
  { id: 1123, label: "Mlecni dezerti", category: "Milk and egg products" },
  { id: 1122, label: "Mleko", category: "Milk and egg products" },
  { id: 1127, label: "Slatka pavlaka", category: "Milk and egg products" },
  { id: 1130, label: "Margarin i maslac", category: "Milk and egg products" },
  { id: 1431, label: "Biljna mleka", category: "Milk and egg products" },

  // Preradjevine od mesa
  { id: 1375, label: "Dimljeni proizvodi i slanine", category: "Meat & Fish" },
  { id: 1376, label: "Fermentisani proizvodi", category: "Meat & Fish" },
  { id: 1377, label: "Kobasice", category: "Meat & Fish" },
  { id: 1378, label: "Mast i cvarci", category: "Meat & Fish" },
  { id: 1379, label: "Mini program", category: "Meat & Fish" },
  { id: 1380, label: "Rezana i pakovana roba", category: "Meat & Fish" },
  { id: 1381, label: "Salame", category: "Meat & Fish" },
  { id: 1382, label: "Sunke i prsa", category: "Meat & Fish" },
  { id: 1383, label: "Virsle i namazi", category: "Meat & Fish" },

  // Mesne preradjevine u konzervi
  { id: 1389, label: "Gotova jela", category: "Meat & Fish" },
  { id: 1390, label: "Mesni naresci", category: "Meat & Fish" },
  { id: 1391, label: "Pastete jetrene i sa svinjskim mesom", category: "Meat & Fish" },
  { id: 1392, label: "Pastete od zivinskog mesa", category: "Meat & Fish" },

  // Riba u Konzervi
  { id: 1394, label: "Riblje pastete", category: "Meat & Fish" },
  { id: 1395, label: "Sardine", category: "Meat & Fish" },
  { id: 1396, label: "Skusa", category: "Meat & Fish" },
  { id: 1397, label: "Tuna komadi", category: "Meat & Fish" },
  { id: 1398, label: "Tuna komadici", category: "Meat & Fish" },
  { id: 1399, label: "Tuna salate", category: "Meat & Fish" },

  // Prelivi i sosevi
  { id: 1466, label: "Senf", category: "Groceries" },
  { id: 1467, label: "Sosevi i salatni prelivi", category: "Groceries" },
  { id: 1464, label: "Majone", category: "Groceries" },
  { id: 1465, label: "Kecap", category: "Groceries" },
  { id: 1468, label: "Proizvodi od paradajza", category: "Groceries" },

];
