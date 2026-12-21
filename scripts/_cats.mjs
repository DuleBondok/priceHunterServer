import prisma from './prismaClient';
const cats = await prisma.$queryRawUnsafe(select \"mainCategory\", count(*)::int as n from \"StandardizedProduct\" where \"mainCategory\" is not null group by 1 order by n desc);
const pcats = await prisma.$queryRawUnsafe(select category, count(*)::int as n from \"Product\" group by 1 order by n desc limit 25);
console.log(JSON.stringify({ sp: cats, product: pcats }, null, 2));
await prisma.$disconnect();
