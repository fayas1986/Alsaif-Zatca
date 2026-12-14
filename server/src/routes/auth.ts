
import { Router } from 'express';
import { PrismaClient } from '@prisma/client';

const router = Router();
import prisma from '../lib/prisma.js';
import { decrypt } from '../utils/crypto.js';

// ─── Fallback users (mirrors actual Neon DB accounts — used when DB sleeps) ──
export const FALLBACK_USERS: Record<string, { id: string; email: string; password: string; name: string; role: string; company_name: string; company_id?: number }> = {
    'superadmin@tech-solutions.sa': {
        id: 'u-001', email: 'superadmin@tech-solutions.sa', password: 'Zatca#Secure!2026@Connect',
        name: 'Super Admin', role: 'SUPER_ADMIN', company_name: 'ZatcaConnect Organization', company_id: 1
    },
    'admin@tech-solutions.sa': {
        id: 'u-002', email: 'admin@tech-solutions.sa', password: 'Zatca#Secure!2026@Connect',
        name: 'IT Administrator', role: 'IT_ADMIN', company_name: 'ZatcaConnect Organization', company_id: 1
    },
    'finance@tech-solutions.sa': {
        id: 'u-003', email: 'finance@tech-solutions.sa', password: 'Zatca#Secure!2026@Connect',
        name: 'Finance Manager', role: 'FINANCE_ADMIN', company_name: 'ZatcaConnect Organization', company_id: 1
    },
    'tax@tech-solutions.sa': {
        id: 'u-004', email: 'tax@tech-solutions.sa', password: 'Zatca#Secure!2026@Connect',
        name: 'Tax Officer', role: 'TAX_OFFICER', company_name: 'ZatcaConnect Organization', company_id: 1
    },
};

/**
 * @swagger
 * /api/auth/login:
 *   post:
 *     summary: User Login
 *     description: Authenticate a user with email and password. Supports both real DB and fallback users.
 *     tags: [Authentication]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *               - password
 *             properties:
 *               email:
 *                 type: string
 *                 example: superadmin@tech-solutions.sa
 *               password:
 *                 type: string
 *                 example: Zatca#Secure!2026@Connect
 *     responses:
 *       200:
 *         description: Login successful
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 id:
 *                   type: string
 *                 email:
 *                   type: string
 *                 name:
 *                   type: string
 *                 role:
 *                   type: string
 *                 companyName:
 *                   type: string
 *                 source:
 *                   type: string
 *       401:
 *         description: Invalid credentials
 *       500:
 *         description: Internal server error
 * */
router.post('/login', async (req, res) => {
    const { email, password } = req.body;
    const startTime = Date.now();

    try {
        if (!email || !password) {
            return res.status(400).json({ error: 'Email and password are required' });
        }

        const normalizedEmail = email.toLowerCase().trim();
        console.log(`[Auth] Login attempt: ${normalizedEmail}`);

        // ── Step 1: Database Lookup (Primary Source of Truth) ──────────────────
        let dbUser: any = null;
        try {
            const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('DB_TIMEOUT')), 10000));
            const queryPromise = prisma.user.findFirst({
                where: {
                    email: {
                        equals: normalizedEmail,
                        mode: 'insensitive'
                    }
                }
            });
            
            dbUser = await Promise.race([queryPromise, timeoutPromise]);
        } catch (dbErr: any) {
            console.warn(`[Auth] DB lookup error/timeout for ${normalizedEmail}: ${dbErr.message}`);
        }

        // ── Step 2: Handle DB User Authentication ─────────────────────────────
        if (dbUser) {
            let isMatch = false;
            try {
                isMatch = dbUser.password.includes(':')
                    ? decrypt(dbUser.password) === password
                    : dbUser.password === password;
            } catch (e) {
                isMatch = false;
            }

            if (isMatch) {
                // Fetch the first company associated with the user (Direct Ownership)
                let company = await prisma.company.findFirst({
                    where: { user_id: dbUser.id }
                });

                // Fallback: Check if the user is "assigned" to a company via company_name (Membership)
                if (!company && dbUser.company_name) {
                    company = await prisma.company.findFirst({
                        where: {
                            registered_name: {
                                equals: dbUser.company_name,
                                mode: 'insensitive'
                            }
                        }
                    });
                }

                console.log(`[Auth] Success via Database: ${normalizedEmail} (Time: ${Date.now() - startTime}ms)`);
                return res.json({
                    id: dbUser.id,
                    email: dbUser.email,
                    name: dbUser.name || dbUser.email.split('@')[0],
                    role: dbUser.role,
                    companyName: company?.registered_name || dbUser.company_name || 'ZatcaConnect Organization',
                    companyId: company?.id || 1,
                    source: 'database'
                });
            } else {
                console.warn(`[Auth] Password mismatch for DB user ${normalizedEmail} (Time: ${Date.now() - startTime}ms)`);
                return res.status(401).json({ error: 'Invalid credentials' });
            }
        }

        // ── Step 3: Fallback Check (Only if user is NOT in Database) ─────────
        const fallback = FALLBACK_USERS[normalizedEmail];
        if (fallback) {
            let fallbackMatch = false;
            try {
                fallbackMatch = fallback.password.includes(':')
                    ? decrypt(fallback.password) === password
                    : fallback.password === password;
            } catch (e) {
                fallbackMatch = fallback.password === password;
            }

            if (fallbackMatch) {
                console.log(`[Auth] Success via Fallback: ${normalizedEmail} (Time: ${Date.now() - startTime}ms)`);
                return res.json({
                    id: fallback.id,
                    email: fallback.email,
                    name: fallback.name,
                    role: fallback.role,
                    companyName: fallback.company_name,
                    companyId: (fallback as any).company_id,
                    source: 'fallback'
                });
            }
        }

        // ── Step 4: Final Failure ─────────────────────────────────────────────
        console.warn(`[Auth] Login failed for ${normalizedEmail} (Time: ${Date.now() - startTime}ms)`);
        return res.status(401).json({ error: 'Invalid credentials' });

    } catch (error: any) {
        console.error('[Auth] CRITICAL LOGIN ERROR:', error);
        return res.status(500).json({ 
            error: 'Internal server error', 
            message: error.message,
            stack: process.env.NODE_ENV === 'development' ? error.stack : undefined
        });
    }
});

export default router;
