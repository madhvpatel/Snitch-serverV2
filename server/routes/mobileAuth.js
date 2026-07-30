// Mobile auth router — phone-primary signup/login/setup + session identity
// reads for the mobile app. Extracted from index.js (routes phase). Absolute
// paths, mounted via app.use(router) with no prefix.
import express from 'express';
import { asyncRoute } from '../lib/asyncRoute.js';
import {
    completeAccountSetup,
    loginMobileUser,
    requireMobileAuth,
    signupMobileUser,
    toMobileUserPublic,
} from '../mobileAuth.js';
import { readPilotData } from '../repositories/pilotPgRepository.js';
import { findActiveUserSim as prodFindActiveUserSim } from '../productionStore.js';
import { maskPhone } from '../lib/phoneMask.js';

const router = express.Router();

// Verified-phone status for a session/user payload. Signup binds a phone
// (continuity-of-person, spec addendum 2026-07-15); the app gates on this.
const buildPhoneStatus = (data, mobileUserId) => {
    const sim = prodFindActiveUserSim(data, mobileUserId);
    return {
        phone_verified: Boolean(sim),
        phone_e164_masked: sim ? maskPhone(sim.phone_e164) : null,
    };
};

router.post('/api/mobile/auth/signup', async (req, res) => {
    try {
        const session = await signupMobileUser(req.body);
        // Phone-primary signup: the number is stored on the account but not yet
        // verified — the app routes straight to the verify-phone step.
        res.json({ ...session, phone_verified: false, phone_e164_masked: null });
    } catch (error) {
        const status = ['Email already registered', 'Phone already registered'].includes(error.message) ? 409 : 400;
        res.status(status).json({ error: error.message });
    }
});

// "Finish account setup" (post-signup, optional): attach email / display name.
// Email is contact info, not the identifier — skippable, repeatable.
router.post('/api/mobile/auth/complete-setup', requireMobileAuth, async (req, res) => {
    try {
        const user = await completeAccountSetup(req.mobileUser.id, req.body || {});
        res.json({ user });
    } catch (error) {
        const status = error.message === 'Email already registered' ? 409 : 400;
        res.status(status).json({ error: error.message });
    }
});

router.post('/api/mobile/auth/login', async (req, res) => {
    try {
        const session = await loginMobileUser(req.body);
        const data = await readPilotData({ userId: session.user_id });
        res.json({ ...session, ...buildPhoneStatus(data, session.user_id) });
    } catch (error) {
        if (error?.message === 'Invalid credentials') {
            return res.status(401).json({ error: 'Invalid credentials' });
        }
        // Database/schema/network failures are service failures, not bad
        // passwords. Do not turn them into 401s or leak SQL details to clients.
        console.error('[mobile-auth] login service failure:', error);
        res.status(503).json({
            code: 'auth_service_unavailable',
            error: 'Authentication service is temporarily unavailable. Please retry shortly.',
        });
    }
});

router.get('/api/mobile/auth/me', requireMobileAuth, asyncRoute(async (req, res) => {
    const data = await readPilotData({ userId: req.mobileUser.id });
    res.json({
        user: toMobileUserPublic(req.mobileUser),
        ...buildPhoneStatus(data, req.mobileUser.id),
    });
}));

export default router;
