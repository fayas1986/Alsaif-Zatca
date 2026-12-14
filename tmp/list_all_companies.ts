import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
    const companies = await prisma.company.findMany({
        select: {
            id: true,
            registered_name: true,
            environment: true
        }
    });
    console.log('All Companies:', JSON.stringify(companies, null, 2));
}

main()
    .catch(console.error)
    .finally(() => prisma.$disconnect());
