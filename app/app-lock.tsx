// app/app-lock.tsx — kept only so old navigations to /app-lock still resolve.
// The lock itself is components/auth/AppLockGate (mounted in the root layout,
// above every screen); this route just forwards to the app, where the gate
// covers the screen until the user unlocks.
import { Redirect } from 'expo-router';

export default function AppLock() {
  return <Redirect href={'/(tabs)/chats' as any} />;
}
