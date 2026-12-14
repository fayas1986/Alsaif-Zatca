
import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();

async function main() {
    console.log('--- STARTING TENANT DATA FIX ---');

    // 1. Identify users
    const superAdmin = await prisma.user.findFirst({ where: { role: 'SUPER_ADMIN' } });
    const itAdmin = await prisma.user.findUnique({ where: { email: 'admin@tech-solutions.sa' } });

    if (!itAdmin) {
        console.error('IT Admin (admin@tech-solutions.sa) not found!');
        return;
    }

    console.log(`SuperAdmin ID: ${superAdmin?.id}`);
    console.log(`IT Admin ID: ${itAdmin.id}`);

    // 2. Identify primary company
    const targetName = process.env.COMPANY_NAME;
    const primaryCompany = targetName
        ? await prisma.company.findFirst({ where: { registered_name: { contains: targetName } } })
        : await prisma.company.findFirst({ where: { is_active: true } });

    // 3. Link primary company to Super Admin (or IT Admin if no Super Admin)
    const owner = superAdmin || itAdmin;
    if (primaryCompany && owner) {
        console.log(`Linking ${primaryCompany.registered_name} to ${owner.email}`);
        await prisma.company.update({
            where: { id: primaryCompany.id },
            data: { user_id: owner.id }
        });
    }

    console.log('--- TENANT DATA FIX COMPLETE ---');
}

main()
  .catch(e => console.error(e))
  .finally(async () => await prisma.$disconnect());
