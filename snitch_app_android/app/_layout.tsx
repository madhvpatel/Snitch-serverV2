import React from 'react';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { AuthProvider } from '../src/context/AuthContext';

export default function RootLayout() {
  return (
    <AuthProvider>
      <StatusBar style="light" />
      <Stack screenOptions={{ headerShown: false, animation: 'fade', contentStyle: { backgroundColor: '#050505' } }}>
        <Stack.Screen name="index" />
        <Stack.Screen name="onboarding" />
        <Stack.Screen name="consent" />
        <Stack.Screen name="auth" />
        <Stack.Screen name="(tabs)" />
        <Stack.Screen name="reenroll" options={{ animation: 'slide_from_right', gestureEnabled: false }} />
        <Stack.Screen name="verify-phone" options={{ animation: 'slide_from_right', gestureEnabled: false }} />
        <Stack.Screen name="finish-setup" options={{ animation: 'slide_from_right' }} />
        <Stack.Screen name="capture-journey" options={{ animation: 'slide_from_right' }} />
        <Stack.Screen name="venue-pre-select" options={{ animation: 'slide_from_right' }} />
        <Stack.Screen name="live-capture" options={{ animation: 'slide_from_bottom', gestureEnabled: false }} />
        <Stack.Screen name="review-submission" options={{ animation: 'slide_from_right' }} />
        <Stack.Screen name="evidence-saved" options={{ animation: 'slide_from_right', gestureEnabled: false }} />
        <Stack.Screen name="submission-detail" options={{ animation: 'slide_from_right' }} />
      </Stack>
    </AuthProvider>
  );
}
