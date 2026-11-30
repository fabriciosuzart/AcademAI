import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { semearCadastros, atualizarEmailDoAdmin, EMAIL_ADMIN } from './seed-cadastros.js';
import { semearReservas } from './seed-reservas.js';

const prisma = new PrismaClient();

async function main() {
    console.log("🌱 Iniciando o Seed do Banco de Dados...");

    const passwordHash = await bcrypt.hash("senha123", 12); // RNF03: custo mínimo 12, como no servidor

    // Banco antigo com admin@academai.com: troca pelo e-mail real antes do upsert
    // (senão o upsert tentaria criar um segundo admin com o mesmo RA).
    await atualizarEmailDoAdmin(prisma);

    const usersToCreate = [
        {
            name: "Administrador Geral",
            email: EMAIL_ADMIN, // e-mail real: é a conta que envia/recebe os e-mails do sistema
            ra: "ADMIN001",
            password: passwordHash,
            role: "ADMIN",
            isActive: true,
            isTempPassword: 0
        },
        {
            name: "Professor Responsável",
            email: "prof@academai.com",
            ra: "PROF001",
            password: passwordHash,
            role: "PROFESSOR",
            isActive: true,
            isTempPassword: 0
        },
        {
            name: "Aluno 1",
            email: "aluno1@academai.com",
            ra: "ALU001",
            password: passwordHash,
            role: "ALUNO",
            isActive: true,
            isTempPassword: 0
        },
        {
            name: "Aluno 2",
            email: "aluno2@academai.com",
            ra: "ALU002",
            password: passwordHash,
            role: "ALUNO",
            isActive: true,
            isTempPassword: 0
        }
    ];

    for (const u of usersToCreate) {
        await prisma.user.upsert({
            where: { email: u.email },
            update: {},
            create: u,
        });
        console.log(`✅ Usuário ${u.role} (${u.email}) verificado/criado.`);
    }

    await semearCadastros();
    // Depois dos cadastros: as reservas apontam para usuarios e equipamentos.
    await semearReservas();

    console.log("🎉 Seed concluído com sucesso!");
}

main()
    .catch((e) => {
        console.error(e);
        process.exit(1);
    })
    .finally(async () => {
        await prisma.$disconnect();
    });
