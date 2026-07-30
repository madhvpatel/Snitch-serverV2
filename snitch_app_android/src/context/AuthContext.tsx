import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { api } from '../services/api';
import { getDevicePublicKeySpki, consumeKeyRegeneratedFlag, syncSigningKeyToNative } from '../services/deviceKey';
import { startOutboxRuntime, invalidateUnfinishedForKeyLoss } from '../services/outbox';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';

interface User {
  user_id: string;
  // Phone-primary identity (2026-07-15): phone is the account identifier;
  // email is optional contact info added via the finish-setup flow.
  phone_e164?: string | null;
  email: string | null;
  display_name: string;
  trust_tier: string;
}

type EnrollmentState = 'unknown' | 'enrolled' | 'pending_reenroll';

interface PendingReenroll {
  challengeId: string;
  installId: string;
  expiresAt: string | null;
  // When the account already has a verified number, re-enrollment codes go
  // there — the UI skips phone entry and shows the masked number.
  phoneOnFile: boolean;
  phoneMasked: string | null;
}

interface AuthContextType {
  user: User | null;
  isLoading: boolean;
  isOnboarded: boolean;
  isConsented: boolean;
  // identifier = phone (primary) or email (legacy accounts).
  login: (identifier: string, password: string) => Promise<{ phoneVerified: boolean }>;
  signup: (phoneE164: string, password: string, displayName?: string) => Promise<void>;
  // "Finish account setup": optional email / display name, post-signup.
  completeAccountSetup: (fields: { email?: string; displayName?: string }) => Promise<void>;
  logout: () => Promise<void>;
  setOnboarded: () => Promise<void>;
  setConsented: () => Promise<void>;
  installId: string | null;
  deviceKeyId: string | null;
  // Device Identity & Key Lifecycle v1: reinstall re-enrollment.
  enrollmentState: EnrollmentState;
  pendingReenroll: PendingReenroll | null;
  requestReenrollOtp: (phoneE164?: string | null) => Promise<{ phoneMasked: string }>;
  completeReenrollment: (phoneE164: string | null, code: string) => Promise<void>;
  // Signup phone binding: verified phone on the account (continuity-of-person).
  phoneVerified: boolean;
  requestPhoneOtp: (phoneE164: string) => Promise<void>;
  completePhoneVerification: (phoneE164: string, code: string) => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  isLoading: true,
  isOnboarded: false,
  isConsented: false,
  login: async () => ({ phoneVerified: true }),
  signup: async () => {},
  completeAccountSetup: async () => {},
  logout: async () => {},
  setOnboarded: async () => {},
  setConsented: async () => {},
  installId: null,
  deviceKeyId: null,
  enrollmentState: 'unknown',
  pendingReenroll: null,
  requestReenrollOtp: async () => ({ phoneMasked: '' }),
  completeReenrollment: async () => {},
  phoneVerified: true,
  requestPhoneOtp: async () => {},
  completePhoneVerification: async () => {},
});

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isOnboarded, setIsOnboardedState] = useState(false);
  const [isConsented, setIsConsentedState] = useState(false);
  const [installId, setInstallId] = useState<string | null>(null);
  const [deviceKeyId, setDeviceKeyId] = useState<string | null>(null);
  const [enrollmentState, setEnrollmentState] = useState<EnrollmentState>('unknown');
  const [pendingReenroll, setPendingReenroll] = useState<PendingReenroll | null>(null);
  // Default TRUE while unknown so legacy sessions are never spuriously blocked
  // client-side — the server owns real enforcement (on-file OTP routing).
  const [phoneVerified, setPhoneVerified] = useState(true);
  const enrolledRef = useRef(false);

  useEffect(() => {
    (async () => {
      try {
        await api.init();
        // Resume any captures left in the durable outbox by a previous app
        // run, and keep retrying on an interval / when connectivity returns.
        startOutboxRuntime();
        const onboarded = await AsyncStorage.getItem('snitch_onboarded');
        const consented = await AsyncStorage.getItem('snitch_consented');
        const userData = await AsyncStorage.getItem('snitch_user');
        const iId = await AsyncStorage.getItem('snitch_install_id');
        const dkId = await AsyncStorage.getItem('snitch_device_key_id');

        // __DEV__: always show onboarding on local dev sim, ignore the persisted flag.
        setIsOnboardedState(__DEV__ ? false : onboarded === 'true');
        setIsConsentedState(consented === 'true');
        if (iId) setInstallId(iId);
        if (dkId) setDeviceKeyId(dkId);

        if (api.getToken() && userData) {
          const restoredUser = JSON.parse(userData);
          if (restoredUser?.user_id !== api.getTokenOwnerUserId()) {
            await api.setToken(null);
            throw new Error('Stored account identity does not match the protected session owner.');
          }
          setUser(restoredUser);
          const storedPhoneVerified = await AsyncStorage.getItem('snitch_phone_verified');
          if (storedPhoneVerified != null) setPhoneVerified(storedPhoneVerified === 'true');
          // Refresh the phone status in the background (cheap; authoritative).
          api.getSession().then(async (session: any) => {
            if (typeof session?.phone_verified === 'boolean') {
              setPhoneVerified(session.phone_verified);
              await AsyncStorage.setItem('snitch_phone_verified', String(session.phone_verified));
            }
          }).catch(() => {});
        } else if (api.getToken()) {
          const session = await api.getSession();
          if (session?.user) {
            setUser(session.user);
            await AsyncStorage.setItem('snitch_user', JSON.stringify(session.user));
            if (typeof (session as any).phone_verified === 'boolean') {
              setPhoneVerified((session as any).phone_verified);
              await AsyncStorage.setItem('snitch_phone_verified', String((session as any).phone_verified));
            }
          }
        }
      } catch (e) {
        console.log('Auth init error', e);
      } finally {
        setIsLoading(false);
      }
    })();
  }, []);

  const registerDevice = useCallback(async () => {
    const osVersion = typeof Platform.Version === 'string' ? Platform.Version : String(Platform.Version || 'unknown');
    // Enroll the device signing key so the server can verify capture provenance
    // at finalize. Key material stays in SecureStore; getDevicePublicKeySpki
    // mints a fresh keypair when SecureStore has none (reinstall / keystore wipe).
    const publicKey = await getDevicePublicKeySpki().catch(() => null);
    // If the key was just regenerated, any unfinished captures were signed by
    // the now-missing old key and can never verify — invalidate them (spec D5).
    if (consumeKeyRegeneratedFlag()) {
      await invalidateUnfinishedForKeyLoss().catch(() => {});
    }
    try {
      const res = await api.registerInstall(Platform.OS, `${Platform.OS} ${osVersion}`, '1.0.0', publicKey);
      setInstallId(res.install_id);
      setDeviceKeyId(res.device_key_id);
      enrolledRef.current = true;
      setEnrollmentState('enrolled');
      setPendingReenroll(null);
      await AsyncStorage.setItem('snitch_install_id', res.install_id);
      await AsyncStorage.setItem('snitch_device_key_id', res.device_key_id);
      await syncSigningKeyToNative(res.device_key_id);
      return { outcome: 'enrolled' as const };
    } catch (e: any) {
      // Reinstall path: the server parked the new key pending an OTP-gated
      // re-enrollment (spec §5). The user IS authenticated — DON'T wipe the
      // session; surface a re-enrollment requirement instead. enrolledRef is set
      // so the launch effect doesn't loop.
      if (e?.code === 'device_key_rotation_required' && e?.body?.challenge_id) {
        const resolvedInstallId = e.body.install_id || installId || '';
        if (e.body.install_id) {
          setInstallId(e.body.install_id);
          await AsyncStorage.setItem('snitch_install_id', e.body.install_id);
        }
        setPendingReenroll({
          challengeId: e.body.challenge_id,
          installId: resolvedInstallId,
          expiresAt: e.body.challenge_expires_at || null,
          phoneOnFile: Boolean(e.body.phone_on_file),
          phoneMasked: e.body.phone_e164_masked || null,
        });
        setEnrollmentState('pending_reenroll');
        enrolledRef.current = true;
        return { outcome: 'pending_reenroll' as const };
      }
      console.log('Device register error', e);
      throw e;
    }
  }, [installId]);

  const requestReenrollOtp = useCallback(async (phoneE164?: string | null) => {
    if (!pendingReenroll) throw new Error('No re-enrollment is in progress.');
    const res = await api.requestReenrollOtp(pendingReenroll.challengeId, pendingReenroll.installId, phoneE164 || null);
    return { phoneMasked: res.phone_e164_masked };
  }, [pendingReenroll]);

  const completeReenrollment = useCallback(async (phoneE164: string | null, code: string) => {
    if (!pendingReenroll) throw new Error('No re-enrollment is in progress.');
    const res = await api.verifyReenrollOtp(pendingReenroll.challengeId, pendingReenroll.installId, phoneE164 || null, code);
    if (!res?.enrolled) throw new Error('Re-enrollment did not complete. Try again.');
    setDeviceKeyId(res.device_key_id);
    await AsyncStorage.setItem('snitch_device_key_id', res.device_key_id);
    await syncSigningKeyToNative(res.device_key_id);
    enrolledRef.current = true;
    setEnrollmentState('enrolled');
    setPendingReenroll(null);
    // A re-enrollment OTP also proves the phone — reflect verified state.
    setPhoneVerified(true);
    await AsyncStorage.setItem('snitch_phone_verified', 'true');
  }, [pendingReenroll]);

  const requestPhoneOtp = useCallback(async (phoneE164: string) => {
    await api.requestPhoneOtp(phoneE164);
  }, []);

  const completeAccountSetup = useCallback(async (fields: { email?: string; displayName?: string }) => {
    const res = await api.completeSetup(fields);
    if (res?.user) {
      const u: User = {
        user_id: res.user.user_id,
        phone_e164: res.user.phone_e164,
        email: res.user.email,
        display_name: res.user.display_name,
        trust_tier: res.user.trust_tier,
      };
      setUser(u);
      await AsyncStorage.setItem('snitch_user', JSON.stringify(u));
    }
  }, []);

  const completePhoneVerification = useCallback(async (phoneE164: string, code: string) => {
    const res = await api.verifyPhoneOtp(phoneE164, code);
    if (!res?.phone_verified) throw new Error('Phone verification did not complete. Try again.');
    setPhoneVerified(true);
    await AsyncStorage.setItem('snitch_phone_verified', 'true');
  }, []);

  // Returning users restore their session from storage without going through
  // login()/signup(), so re-enroll the device key once per launch to guarantee
  // the server has a public key to verify capture signatures against.
  useEffect(() => {
    if (user && api.getToken() && !enrolledRef.current) {
      enrolledRef.current = true;
      registerDevice().catch(() => {});
    }
  }, [user, registerDevice]);

  const login = useCallback(async (identifier: string, password: string) => {
    const res = await api.login(identifier, password);
    await api.setToken(res.token, res.user_id);
    const u: User = {
      user_id: res.user_id,
      phone_e164: res.phone_e164 || null,
      email: res.email || null,
      display_name: res.display_name,
      trust_tier: res.trust_tier,
    };
    setUser(u);
    await AsyncStorage.setItem('snitch_user', JSON.stringify(u));
    const verified = res.phone_verified !== false; // fail-open when absent (older server)
    setPhoneVerified(verified);
    await AsyncStorage.setItem('snitch_phone_verified', String(verified));
    try {
      await registerDevice();
    } catch (error) {
      await api.setToken(null);
      setUser(null);
      setInstallId(null);
      setDeviceKeyId(null);
      await AsyncStorage.multiRemove([
        'snitch_auth_token', 'snitch_user', 'snitch_install_id', 'snitch_device_key_id',
      ]);
      throw error;
    }
    return { phoneVerified: verified };
  }, [registerDevice]);

  const signup = useCallback(async (phoneE164: string, password: string, displayName?: string) => {
    const res = await api.signup(phoneE164, password, displayName);
    await api.setToken(res.token, res.user_id);
    const u: User = {
      user_id: res.user_id,
      phone_e164: res.phone_e164 || phoneE164,
      email: res.email || null,
      display_name: res.display_name,
      trust_tier: res.trust_tier,
    };
    setUser(u);
    await AsyncStorage.setItem('snitch_user', JSON.stringify(u));
    // New accounts always verify a phone right after signup.
    setPhoneVerified(false);
    await AsyncStorage.setItem('snitch_phone_verified', 'false');
    try {
      await registerDevice();
    } catch (error) {
      await api.setToken(null);
      setUser(null);
      setInstallId(null);
      setDeviceKeyId(null);
      await AsyncStorage.multiRemove([
        'snitch_auth_token', 'snitch_user', 'snitch_install_id', 'snitch_device_key_id',
      ]);
      throw error;
    }
  }, [registerDevice]);

  const logout = useCallback(async () => {
    await api.setToken(null);
    setUser(null);
    setInstallId(null);
    setDeviceKeyId(null);
    setPhoneVerified(true);
    setEnrollmentState('unknown');
    setPendingReenroll(null);
    enrolledRef.current = false;
    await AsyncStorage.multiRemove([
      'snitch_auth_token', 'snitch_user', 'snitch_install_id', 'snitch_device_key_id', 'snitch_phone_verified',
    ]);
  }, []);

  const setOnboarded = useCallback(async () => {
    setIsOnboardedState(true);
    await AsyncStorage.setItem('snitch_onboarded', 'true');
  }, []);

  const setConsented = useCallback(async () => {
    setIsConsentedState(true);
    await AsyncStorage.setItem('snitch_consented', 'true');
  }, []);

  return (
    <AuthContext.Provider value={{
      user, isLoading, isOnboarded, isConsented,
      login, signup, logout, setOnboarded, setConsented,
      installId, deviceKeyId,
      enrollmentState, pendingReenroll, requestReenrollOtp, completeReenrollment,
      phoneVerified, requestPhoneOtp, completePhoneVerification, completeAccountSetup,
    }}>
      {children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => useContext(AuthContext);
